/**
 * Schema-conformance probes. They need no cases, only a server:
 *
 *  1. tools/list size budget: the roster every client loads into its context on connect.
 *  2. Empty-args sweep: every tool is called with {}. Calling a tool with no arguments is how
 *     an agent orients itself, so it must not dead-end. A tool passes when it accepts {}, or
 *     rejects with an error that names the missing parameter. It fails when it rejects without
 *     naming a parameter the caller could supply, or when the call crashes (transport failure,
 *     internal error, timeout). A tool that declares required parameters but accepts {} is a
 *     warning: its schema says one thing and its runtime another.
 *  3. Error shape: every error seen in the sweep is a tool result with isError: true and a
 *     readable text block, with no stack trace, and no success-shaped result carries an error payload.
 *
 * Tools annotated destructiveHint: true, and tools named in `skip`, are not called. Every skipped
 * tool is listed with its reason and the sweep reports N probed of M visible, never a silent cap.
 */
import type { CallOutcome, McpSession, ToolInfo } from "./client.js";

export type EmptyArgsVerdict =
	| "accepted"
	| "actionable"
	| "unactionable"
	| "accepted_despite_required"
	| "crash"
	| "skipped";

export const VERDICT_SEVERITY: Record<EmptyArgsVerdict, "pass" | "warn" | "fail"> = {
	accepted: "pass",
	actionable: "pass",
	skipped: "pass",
	accepted_despite_required: "warn",
	unactionable: "fail",
	crash: "fail",
};

export interface EmptyArgsResult {
	tool: string;
	verdict: EmptyArgsVerdict;
	required: string[];
	/** The parameter the rejection named, when it named one. */
	param: string | null;
	detail: string;
}

export interface ToolsListSize {
	tool_count: number;
	bytes: number;
	est_tokens: number;
	largest: Array<{ name: string; bytes: number }>;
	max_bytes: number | null;
	max_tokens: number | null;
	status: "pass" | "fail";
	detail: string;
}

export interface ProbeReport {
	version: 1;
	generator: "witnessbox";
	server: string;
	ran_at: string;
	status: "pass" | "fail";
	failures: string[];
	warnings: string[];
	tools_list: ToolsListSize;
	empty_args: { visible: number; probed: number; results: EmptyArgsResult[] };
	error_shape: Array<{ tool: string; issues: string[] }>;
}

export interface ProbeOptions {
	skip?: string[];
	includeDestructive?: boolean;
	maxBytes?: number;
	maxTokens?: number;
	/** Token counter for the size budget. Default: characters / 4, a rough estimate. */
	countTokens?: (text: string) => number;
	/** Called with each call outcome, e.g. to save it to a transcript. */
	onCall?: (outcome: CallOutcome) => void;
	now?: Date;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export function requiredOf(schema: unknown): string[] {
	const r = isObj(schema) ? schema["required"] : undefined;
	return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
}

export function propertiesOf(schema: unknown): string[] {
	const p = isObj(schema) ? schema["properties"] : undefined;
	return isObj(p) ? Object.keys(p) : [];
}

export function measureToolsList(
	list: { tools: ToolInfo[] },
	opts: Pick<ProbeOptions, "maxBytes" | "maxTokens" | "countTokens"> = {},
): ToolsListSize {
	const text = JSON.stringify(list);
	const bytes = Buffer.byteLength(text, "utf8");
	const tokens = (opts.countTokens ?? estimateTokens)(text);
	const largest = list.tools
		.map((t) => ({ name: t.name, bytes: Buffer.byteLength(JSON.stringify(t), "utf8") }))
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, 5);
	const over: string[] = [];
	if (opts.maxBytes !== undefined && bytes > opts.maxBytes) over.push(`${bytes} bytes > budget ${opts.maxBytes}`);
	if (opts.maxTokens !== undefined && tokens > opts.maxTokens)
		over.push(`~${tokens} tokens > budget ${opts.maxTokens}`);
	const hasBudget = opts.maxBytes !== undefined || opts.maxTokens !== undefined;
	return {
		tool_count: list.tools.length,
		bytes,
		est_tokens: tokens,
		largest,
		max_bytes: opts.maxBytes ?? null,
		max_tokens: opts.maxTokens ?? null,
		status: over.length ? "fail" : "pass",
		detail: over.length ? `over budget: ${over.join("; ")}` : hasBudget ? "within budget" : "measured (no budget set)",
	};
}

const STACK_TRACE = [
	/\n\s+at [^\n]+:\d+:\d+\)?/, // V8
	/Traceback \(most recent call last\)/, // Python
	/\bat [\w$.<>]+\([\w$]+\.java:\d+\)/, // JVM
];

/** Problems with how an error (or a success-shaped error) is reported. Empty when fine. */
export function errorShapeIssues(o: CallOutcome): string[] {
	const issues: string[] = [];
	if (o.protocolError) {
		if (!o.protocolError.message.trim()) issues.push("protocol error carries no message");
	} else if (o.isError) {
		if (!o.content.some((c) => c.type === "text" && typeof c.text === "string" && c.text.trim()))
			issues.push("isError result has no text block explaining the error");
	} else if (
		isObj(o.json) &&
		["error", "error_code", "errors"].some((k) => o.json && (o.json as Record<string, unknown>)[k] != null)
	) {
		issues.push("result carries an error payload but isError is not true");
	}
	if ((o.isError || o.protocolError) && STACK_TRACE.some((re) => re.test(o.text)))
		issues.push("error text leaks a stack trace");
	return issues;
}

const CRASH_CODES = new Set([-32603, -32000, -32001]);

function mentions(text: string, name: string): boolean {
	return new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`).test(text);
}

/** Judge one tool's answer to an empty-args call against what its inputSchema declared. */
export function classifyEmptyArgs(tool: ToolInfo, o: CallOutcome, sessionDied = false): EmptyArgsResult {
	const required = requiredOf(tool.inputSchema);
	const props = propertiesOf(tool.inputSchema);
	const base = { tool: tool.name, required, param: null as string | null };

	if (sessionDied || (o.protocolError && (o.protocolError.code === null || CRASH_CODES.has(o.protocolError.code))))
		return {
			...base,
			verdict: "crash",
			detail: `call crashed: ${o.protocolError?.message ?? "the server connection closed"}`.slice(0, 300),
		};

	if (!o.isError && !o.protocolError) {
		return required.length
			? {
					...base,
					verdict: "accepted_despite_required",
					detail: `accepted {} although inputSchema.required lists ${required.join(", ")}`,
				}
			: { ...base, verdict: "accepted", detail: "accepted empty args" };
	}

	// A rejection. Does it name something the caller can supply?
	const named = isObj(o.json) && typeof o.json["param"] === "string" ? (o.json["param"] as string) : null;
	if (named) {
		return props.includes(named)
			? { ...base, param: named, verdict: "actionable", detail: `rejected and named param "${named}"` }
			: {
					...base,
					param: named,
					verdict: "unactionable",
					detail: `rejected naming "${named}", which is not a property of its inputSchema`,
				};
	}
	const candidates = [...required, ...props.filter((p) => !required.includes(p))];
	const hit = candidates.find((p) => mentions(o.text, p));
	if (hit) return { ...base, param: hit, verdict: "actionable", detail: `rejected and the error mentions "${hit}"` };
	return {
		...base,
		verdict: "unactionable",
		detail: props.length
			? `rejected without naming any parameter (${o.text.replace(/\s+/g, " ").slice(0, 160)})`
			: "declares no parameters but rejected empty args",
	};
}

export async function runProbes(
	open: () => Promise<McpSession>,
	serverLabel: string,
	opts: ProbeOptions = {},
): Promise<ProbeReport> {
	let session = await open();
	const failures: string[] = [];
	const warnings: string[] = [];
	const results: EmptyArgsResult[] = [];
	const shapes: Array<{ tool: string; issues: string[] }> = [];
	let list: { tools: ToolInfo[] };
	try {
		list = await session.listTools();
	} catch (err) {
		await session.close();
		throw err;
	}
	const size = measureToolsList(list, opts);
	if (size.status === "fail") failures.push(`tools/list ${size.detail}`);
	const skip = new Set(opts.skip ?? []);

	try {
		for (const tool of list.tools) {
			if (skip.has(tool.name) || (!opts.includeDestructive && tool.annotations?.["destructiveHint"] === true)) {
				results.push({
					tool: tool.name,
					verdict: "skipped",
					required: requiredOf(tool.inputSchema),
					param: null,
					detail: skip.has(tool.name)
						? "listed in skip"
						: "annotated destructiveHint: true (use --include-destructive)",
				});
				continue;
			}
			const outcome = await session.callTool(tool.name, {});
			opts.onCall?.(outcome);
			const died = session.isClosed;
			const r = classifyEmptyArgs(tool, outcome, died);
			results.push(r);
			const sev = VERDICT_SEVERITY[r.verdict];
			if (sev === "fail") failures.push(`empty-args ${tool.name}: ${r.verdict}: ${r.detail}`);
			if (sev === "warn") warnings.push(`empty-args ${tool.name}: ${r.verdict}: ${r.detail}`);
			if (r.verdict !== "crash") {
				const issues = errorShapeIssues(outcome);
				if (issues.length) {
					shapes.push({ tool: tool.name, issues });
					for (const i of issues) failures.push(`error-shape ${tool.name}: ${i}`);
				}
			}
			if (died) {
				// Keep probing the remaining tools on a fresh connection.
				await session.close();
				session = await open();
			}
		}
	} finally {
		await session.close();
	}

	return {
		version: 1,
		generator: "witnessbox",
		server: serverLabel,
		ran_at: (opts.now ?? new Date()).toISOString(),
		status: failures.length ? "fail" : "pass",
		failures,
		warnings,
		tools_list: size,
		empty_args: {
			visible: list.tools.length,
			probed: results.filter((r) => r.verdict !== "skipped").length,
			results,
		},
		error_shape: shapes,
	};
}

export function renderProbeMarkdown(r: ProbeReport): string {
	const out: string[] = [];
	out.push("# Witnessbox probe report", "");
	out.push(`- Server: \`${r.server}\``, `- Run: ${r.ran_at}`, `- Result: **${r.status.toUpperCase()}**`, "");
	const t = r.tools_list;
	out.push("## tools/list size", "");
	out.push(
		`${t.tool_count} tools, ${t.bytes} bytes, ~${t.est_tokens} tokens. ${t.detail}${t.max_bytes !== null ? ` (max ${t.max_bytes} bytes)` : ""}${t.max_tokens !== null ? ` (max ${t.max_tokens} tokens)` : ""}.`,
	);
	if (t.largest.length) out.push("", `Largest: ${t.largest.map((x) => `${x.name} (${x.bytes} B)`).join(", ")}`);
	out.push("", "## Empty-args sweep", "");
	out.push(`Probed ${r.empty_args.probed} of ${r.empty_args.visible} visible tools.`, "");
	out.push("| Tool | Verdict | Detail |", "|---|---|---|");
	for (const e of r.empty_args.results) {
		const sev = VERDICT_SEVERITY[e.verdict];
		const mark = sev === "pass" ? "✅" : sev === "warn" ? "⚠️" : "❌";
		out.push(`| ${e.tool} | ${mark} ${e.verdict} | ${e.detail.replace(/\|/g, "\\|")} |`);
	}
	out.push("", "## Error shape", "");
	if (r.error_shape.length === 0) out.push("No issues.");
	for (const s of r.error_shape) out.push(`- ${s.tool}: ${s.issues.join("; ")}`);
	if (r.warnings.length) out.push("", "## Warnings", "", ...r.warnings.map((w) => `- ${w}`));
	if (r.failures.length) out.push("", "## Failures", "", ...r.failures.map((f) => `- ${f}`));
	return `${out.join("\n")}\n`;
}

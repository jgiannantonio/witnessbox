/**
 * The target-adapter layer: anything Witnessbox can put on the stand.
 *
 * A target takes a case and returns evidence (zero or more call outcomes, saved to the transcript)
 * plus a Subject the graders read. Four adapters ship: mcp (scripted tool calls), http (any JSON or
 * text endpoint), command (any local CLI or script) and file (recorded answers, e.g. a baseline).
 */
import type { CallOutcome } from "../client.js";
import type { Subject } from "../graders/index.js";
import { parseJsonOrNull } from "../http-request.js";
import { queryJsonPath } from "../jsonpath.js";
import { type Lookup, lookupFrom } from "../template.js";
import type { CaseSpec, TargetKind, TargetSpec } from "../types.js";

export interface TargetContext {
	env: NodeJS.ProcessEnv;
	/** Default per-request timeout; a target's own timeout wins. */
	timeoutMs?: number;
	/** Extra attempts after a transient HTTP failure (http targets only; default 2, 0 turns retries off). */
	retries?: number;
}

export interface TargetCaseResult {
	/** Every request the target made for this case, in order (saved to the transcript). */
	outcomes: Array<{ id: string; outcome: CallOutcome }>;
	/** What the graders read; null when the case could not run or has no recorded answer. */
	subject: Subject | null;
	/** The case could not run against this target (it is then ERROR for this target). */
	error?: string;
	/** A file target has no answer recorded for this case. */
	missing?: boolean;
}

export interface TargetInfo {
	name: string;
	kind: TargetKind;
	/** One line: what was called, e.g. "http: POST http://127.0.0.1:4319/ask". */
	description: string;
	label?: string;
	model?: string;
	recorded_at?: string;
}

export interface Target {
	readonly spec: TargetSpec;
	readonly name: string;
	readonly kind: TargetKind;
	info(): TargetInfo;
	/** Env var names this target reads; their values are redacted from every output. */
	envNames(): string[];
	runCase(c: CaseSpec, ctx: TargetContext): Promise<TargetCaseResult>;
}

/** Template values for a case: {{task}}, {{id}}, {{title}}, {{vars.<name>}}. */
export function caseLookup(c: CaseSpec): Lookup {
	return lookupFrom({ task: c.task, id: c.id, title: c.title, vars: c.vars ?? {} });
}

export const CASE_PLACEHOLDERS = ["task", "id", "title", "vars"] as const;

/** Read the answer out of a raw response: the value at `path`, or the whole response. */
export function extractAnswer(
	rawText: string,
	rawJson: unknown,
	path: string | undefined,
): { text: string; json: unknown } | { failure: string } {
	if (!path) return { text: rawText, json: rawJson };
	if (rawJson === null || rawJson === undefined)
		return { failure: `response is not JSON, so ${path} cannot be read: ${rawText.slice(0, 160)}` };
	const values = queryJsonPath(rawJson, path);
	if (values.length === 0 || values[0] === undefined) return { failure: `${path} matched nothing in the response` };
	const v = values[0];
	if (typeof v === "string") return { text: v, json: parseJsonOrNull(v) };
	return { text: JSON.stringify(v), json: v };
}

/** Build a CallOutcome for one non-MCP request so transcripts and graders treat it like any call. */
export function requestOutcome(o: {
	tool: string;
	args: Record<string, unknown>;
	rawText: string;
	rawJson: unknown;
	elapsedMs: number;
	/** No response at all (connection refused, timeout, spawn failure). */
	transportError?: string;
	/** A response that counts as an error (non-2xx, non-zero exit, nothing to extract). */
	failure?: string;
	view?: { text: string; json: unknown };
	meta?: Record<string, unknown>;
}): CallOutcome {
	const base = {
		tool: o.tool,
		args: o.args,
		content: o.rawText ? [{ type: "text", text: o.rawText }] : [],
		structuredContent: o.rawJson ?? null,
		elapsedMs: o.elapsedMs,
		...(o.meta ? { meta: o.meta } : {}),
	};
	if (o.transportError)
		return {
			...base,
			ok: false,
			isError: false,
			protocolError: { code: null, message: o.transportError },
			text: o.transportError,
			json: null,
		};
	if (o.failure) return { ...base, ok: false, isError: true, protocolError: null, text: o.failure, json: null };
	return {
		...base,
		ok: true,
		isError: false,
		protocolError: null,
		text: o.view?.text ?? "",
		json: o.view?.json ?? null,
	};
}

/** The most requests any one call of a case took: 1 unless an http target had to retry. */
export function attemptsOf(outcomes: ReadonlyArray<{ outcome: CallOutcome }>): number {
	return Math.max(1, ...outcomes.map(({ outcome }) => Number(outcome.meta?.["attempts"]) || 1));
}

/** The Subject for a single-answer target (http, command). */
export function answerSubject(o: CallOutcome): Subject {
	return o.ok
		? { kind: "answer", text: o.text, json: o.json, ok: true }
		: { kind: "answer", text: o.text, json: null, ok: false, failure: o.text };
}

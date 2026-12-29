#!/usr/bin/env node
/**
 * witnessbox CLI.
 *
 *   witnessbox run      score a suite of cases against one or more targets, write a scorecard, gate CI
 *   witnessbox probe    MCP-only schema probes: tools/list size, empty-args sweep, error shape
 *   witnessbox call     MCP-only: one tool call (or tools/list) with a saved transcript
 *   witnessbox record   save one target's answers to a file (a reproducible baseline)
 *   witnessbox gate     re-gate a saved scorecard.json
 *   witnessbox validate parse a suite (config, targets, cases) and report problems
 *   witnessbox init     write a starter suite (witnessbox.yaml and one example case) for one target
 *
 * Exit codes: 0 pass, 1 fail (gate or probe), 2 usage or harness error, 3 blocked (no credential).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { stringify as stringifyYaml } from "yaml";
import {
	assertKnownFailuresMatch,
	findConfig,
	loadCases,
	loadConfig,
	loadKnownFailures,
	SpecError,
	type SuiteConfig,
} from "./case.js";
import { BlockedError, describeServer, McpSession } from "./client.js";
import { evaluateGate, exitCodeFor } from "./gate.js";
import { httpJudgeFromConfig } from "./graders/http-judge.js";
import { judgeFromEnv } from "./graders/llm-judge.js";
import { renderHtml } from "./html.js";
import { requestEnvNames } from "./http-request.js";
import { type Ask, askTargets, configYaml, exampleCaseYaml, type InitTarget, type TargetAnswer } from "./init.js";
import { KeyReport } from "./keys.js";
import { renderProbeMarkdown, runProbes } from "./probes.js";
import { makeRedactor, secretsFromEnv } from "./redact.js";
import { assertNoLeaks, JUDGE_KEY_ENV, preflight, runEnvNames, runSecrets, runSuite } from "./runner.js";
import { renderMarkdown, upgradeScorecard, writeScorecard } from "./scorecard.js";
import { startAll } from "./start.js";
import { attemptsOf, createTarget } from "./targets/index.js";
import { Transcript } from "./transcript.js";
import type { ServerSpec, TargetSpec } from "./types.js";

export const VERSION = "0.3.0";

const HELP = `witnessbox ${VERSION}: put your product on the stand.

Usage:
  witnessbox run [suite-dir | witnessbox.yaml | case files/dirs...] [target] [options]
  witnessbox probe [suite-dir | witnessbox.yaml] [mcp server] [options]          (MCP only)
  witnessbox call [suite-dir] [mcp server] --transcript <dir> [--session <name>] (--list | --schema <tool> | <tool> [json-args])   (MCP only)
  witnessbox record [suite-dir] (--target <name> | [target]) --out <answers.yaml> [--label <text>] [--model <text>]
  witnessbox gate <scorecard.json> [--known-failures <file>] [--min-pass-rate <0..1>]
  witnessbox validate <suite-dir | witnessbox.yaml | case files/dirs...>
  witnessbox init [dir] [--command "<cmd>" | --http <url> | --stdio "<cmd>" | --url <url>] [--name <name>]

Targets come from the suite's witnessbox.yaml (targets: mcp, http, command, file).
A target flag replaces the suite's gated target for this run:
  --stdio "<command args>"   an MCP server over stdio
  --url <url>                an MCP server over Streamable HTTP
  --bearer-env <NAME>        send Authorization: Bearer *** to the MCP server (the value is never printed or saved)
  --header "K: V"            extra HTTP header for the MCP server (repeatable; values may use \${ENV})
  --command "<command args>" any CLI or script: {{task}} in the args, or the task on stdin
  --timeout <ms>             per-request timeout (default 60000)
  --concurrency <n>          cases put to the targets at once (default 1; results and files stay in case order)
  --retries <n>              extra attempts after a transient HTTP failure (default 2; 0 turns retries off)
  --allow-unknown-keys       unknown keys in witnessbox.yaml, case files and the like become warnings (default: an error)

run options:
  --target <a,b>             run only these targets (repeatable)
  --gate-target <name>       the target the gate judges (default: the suite's gate, else the first)
  --baseline <file>          add a recorded answer file as a target named "baseline"
  --known-failures <file>    accepted failures; only new failures fail the gate
  --min-pass-rate <0..1>     gate on pass rate instead of zero failures
  --max-source-age-days <n>  flag checks whose source is older than n days (default 90)
  --out <dir>                run directory (default .witnessbox/runs/<timestamp>)
  --judge                    enable llm_judge checks (needs WITNESSBOX_JUDGE_API_KEY and WITNESSBOX_JUDGE_MODEL)
  --http-judge               enable http_judge checks (needs http_judge in witnessbox.yaml)
  --report-only              always exit 0 unless the harness itself fails
  --json                     print scorecard JSON instead of markdown
  --html                     also write scorecard.html: the grid, sources and links to saved responses

probe options:
  --target <name>            which MCP target of the suite to probe
  --skip <a,b>               tools not to call
  --include-destructive      also call tools annotated destructiveHint: true
  --max-bytes <n>            tools/list byte budget
  --max-tokens <n>           tools/list token budget (estimated as chars / 4)
  --out <dir>                where probe.json, probe.md and the transcript go
  --json                     print the report JSON instead of markdown

init options (writes <dir>/witnessbox.yaml and <dir>/cases/example.yaml; never overwrites;
with no target flag, on a terminal, asks for the target and an optional baseline):
  --http <url>               the product is an HTTP API (POST {"question": "{{task}}"})
  --command, --stdio, --url, --bearer-env, --header   as above
  --name <name>              suite name (default: the directory's name)

Exit codes: 0 pass, 1 fail, 2 usage or harness error, 3 blocked (missing or rejected credential).
`;

class UsageError extends Error {}

/** Split a command line into words, honouring single and double quotes. */
export function splitCommand(line: string): string[] {
	const words: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let has = false;
	for (const ch of line) {
		if (quote) {
			if (ch === quote) quote = null;
			else cur += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			has = true;
		} else if (/\s/.test(ch)) {
			if (has || cur) words.push(cur);
			cur = "";
			has = false;
		} else cur += ch;
	}
	if (quote) throw new UsageError(`unterminated quote in: ${line}`);
	if (has || cur) words.push(cur);
	return words;
}

const COMMON = {
	stdio: { type: "string" },
	url: { type: "string" },
	command: { type: "string" },
	target: { type: "string", multiple: true },
	"bearer-env": { type: "string" },
	header: { type: "string", multiple: true },
	timeout: { type: "string" },
	"allow-unknown-keys": { type: "boolean" },
	help: { type: "boolean", short: "h" },
} as const;

type Values = Record<string, string | boolean | string[] | undefined>;

/** One report per command: every loader adds to it, and `settle` decides before any target is contacted. */
function keyReport(v: Values): KeyReport {
	return new KeyReport(v["allow-unknown-keys"] === true);
}

/** Throw if unknown keys are not allowed; else print each as a warning on stderr and return the lines. */
function settleKeys(keys: KeyReport): string[] {
	const warnings = keys.settle();
	for (const w of warnings) process.stderr.write(`witnessbox: warning: ${w}\n`);
	return warnings;
}

/** A plain decimal such as 3, 0.8, -1 or 1e3. Number() alone reads "" and " " as 0 and "0x10" as 16. */
const DECIMAL = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

function numberFlag(v: Values, name: string): number | undefined {
	const raw = v[name];
	if (raw === undefined) return undefined;
	// A blank value, often an unset shell variable (`--min-pass-rate "$RATE"`), must not become 0.
	const n = typeof raw === "string" && DECIMAL.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
	if (!Number.isFinite(n)) throw new UsageError(`--${name} needs a number, got ${JSON.stringify(raw)}`);
	return n;
}

function minPassRateFlag(v: Values): number | undefined {
	const n = numberFlag(v, "min-pass-rate");
	if (n !== undefined && (n < 0 || n > 1))
		throw new UsageError(`--min-pass-rate must be between 0 and 1 (a fraction: 0.8 for 80%), got ${n}`);
	return n;
}

function retriesFlag(v: Values): number | undefined {
	const n = numberFlag(v, "retries");
	if (n !== undefined && (!Number.isInteger(n) || n < 0))
		throw new UsageError("--retries must be a whole number, 0 or more");
	return n;
}

function concurrencyFlag(v: Values): number | undefined {
	const n = numberFlag(v, "concurrency");
	if (n !== undefined && (!Number.isInteger(n) || n < 1))
		throw new UsageError("--concurrency must be a whole number, 1 or more");
	return n;
}

function mcpFromFlags(v: Values): ServerSpec | null {
	const stdio = v["stdio"] as string | undefined;
	const url = v["url"] as string | undefined;
	if (stdio) {
		const [command, ...args] = splitCommand(stdio);
		if (!command) throw new UsageError("--stdio needs a command");
		return { kind: "stdio", command, args, cwd: process.cwd() };
	}
	if (url) {
		const headers: Record<string, string> = {};
		for (const h of (v["header"] as string[] | undefined) ?? []) {
			const i = h.indexOf(":");
			if (i < 1) throw new UsageError(`--header must look like "Name: value", got ${h}`);
			headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
		}
		const bearerEnv = v["bearer-env"] as string | undefined;
		return {
			kind: "http",
			url,
			...(bearerEnv ? { bearerEnv } : {}),
			...(Object.keys(headers).length ? { headers } : {}),
		};
	}
	return null;
}

/** The target given by --stdio, --url or --command, if any. */
function targetFromFlags(v: Values): TargetSpec | null {
	const given = ["stdio", "url", "command"].filter((k) => v[k] !== undefined);
	if (given.length > 1)
		throw new UsageError(`use one of --stdio, --url, --command (got ${given.map((g) => `--${g}`).join(", ")})`);
	const server = mcpFromFlags(v);
	if (server) return { name: "product", kind: "mcp", server };
	const command = v["command"] as string | undefined;
	if (command === undefined) return null;
	const argv = splitCommand(command);
	if (!argv[0]) throw new UsageError("--command needs a command");
	const usesPlaceholder = argv.some((a) => a.includes("{{"));
	return {
		name: "product",
		kind: "command",
		argv,
		...(usesPlaceholder ? {} : { stdin: "{{task}}" }),
		cwd: process.cwd(),
	};
}

function listFlag(v: Values, name: string): string[] | undefined {
	const raw = v[name] as string[] | undefined;
	if (!raw) return undefined;
	return raw
		.flatMap((x) => x.split(","))
		.map((x) => x.trim())
		.filter(Boolean);
}

function withBearer(server: ServerSpec, v: Values): ServerSpec {
	const bearer = v["bearer-env"] as string | undefined;
	return server.kind === "http" && bearer ? { ...server, bearerEnv: bearer } : server;
}

/** The targets of a run: the suite's, with flag overrides applied. */
function runTargets(v: Values, config: SuiteConfig | null): { specs: TargetSpec[]; gate?: string } {
	let specs = [...(config?.targets ?? [])];
	// A gate asked for by name must be judged or refused. Falling back to another target would report that
	// target's verdict as the answer, so a typo (or a blank, unset variable) could turn a failing gate green.
	const asked = v["gate-target"] as string | undefined;
	let gate = asked ?? config?.gate;
	const flag = targetFromFlags(v);
	if (flag) {
		const name = gate ?? specs[0]?.name;
		const i = specs.findIndex((t) => t.name === name);
		if (i >= 0 && specs[i]?.kind !== "file") specs[i] = { ...flag, name: specs[i]?.name as string };
		else {
			specs.unshift(flag);
			gate = asked ?? flag.name;
		}
	} else if (v["bearer-env"]) {
		const name = gate ?? specs[0]?.name;
		specs = specs.map((t) => (t.name === name && t.kind === "mcp" ? { ...t, server: withBearer(t.server, v) } : t));
	}
	const only = listFlag(v, "target");
	if (only) {
		for (const n of only)
			if (!specs.some((t) => t.name === n))
				throw new UsageError(`unknown target "${n}" (targets: ${specs.map((t) => t.name).join(", ") || "none"})`);
		specs = specs.filter((t) => only.includes(t.name));
		if (asked === undefined && gate && !only.includes(gate)) gate = undefined;
	}
	if (v["baseline"]) {
		const path = resolve(v["baseline"] as string);
		const file: TargetSpec = { name: "baseline", kind: "file", path };
		const i = specs.findIndex((t) => t.name === "baseline");
		if (i >= 0) specs[i] = file;
		else specs.push(file);
	}
	if (asked !== undefined && !specs.some((t) => t.name === asked))
		throw new UsageError(
			`--gate-target "${asked}" is not one of this run's targets (${specs.map((t) => t.name).join(", ") || "none"})`,
		);
	if (specs.length === 0)
		throw new UsageError(
			"no server or other target: pass --stdio, --url or --command, or point at a suite whose witnessbox.yaml has targets",
		);
	return { specs, ...(gate ? { gate } : {}) };
}

/** The MCP server for probe and call: a flag, else the suite's chosen, gated or first MCP target. */
function mcpServerFor(v: Values, config: SuiteConfig | null): ServerSpec {
	const flag = mcpFromFlags(v);
	if (flag) return flag;
	const mcp = (config?.targets ?? []).filter((t): t is Extract<TargetSpec, { kind: "mcp" }> => t.kind === "mcp");
	const wanted = listFlag(v, "target")?.[0];
	const pick = wanted ? mcp.find((t) => t.name === wanted) : (mcp.find((t) => t.name === config?.gate) ?? mcp[0]);
	if (wanted && !pick)
		throw new UsageError(`"${wanted}" is not an MCP target of this suite (probe and call are MCP-only)`);
	if (!pick)
		throw new UsageError(
			"no server: probe and call work on MCP servers only; pass --stdio or --url, or a suite with an mcp target",
		);
	return withBearer(pick.server, v);
}

/** A suite config from the first positional (or the current directory), when there is one. */
function configFrom(positionals: string[], keys: KeyReport): { config: SuiteConfig | null; rest: string[] } {
	const first = positionals[0];
	const found = findConfig(first ?? ".");
	if (found && (first !== undefined || positionals.length === 0))
		return { config: loadConfig(found, keys), rest: first !== undefined ? positionals.slice(1) : [] };
	return { config: null, rest: positionals };
}

function timestampDir(): string {
	return join(".witnessbox", "runs", new Date().toISOString().replace(/[:.]/g, "-"));
}

async function cmdRun(argv: string[]): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			...COMMON,
			retries: { type: "string" },
			concurrency: { type: "string" },
			baseline: { type: "string" },
			"gate-target": { type: "string" },
			"known-failures": { type: "string" },
			"min-pass-rate": { type: "string" },
			"max-source-age-days": { type: "string" },
			out: { type: "string" },
			judge: { type: "boolean" },
			"http-judge": { type: "boolean" },
			"report-only": { type: "boolean" },
			json: { type: "boolean" },
			html: { type: "boolean" },
		},
	});
	if (values.help) return help();
	const keys = keyReport(values);
	const { config, rest } = configFrom(positionals, keys);
	const casePaths = rest.length ? rest.map((p) => resolve(p)) : (config?.cases ?? []);
	if (casePaths.length === 0) throw new UsageError("no cases: pass case files or a suite directory");
	const cases = loadCases(casePaths, keys);
	const { specs, gate } = runTargets(values, config);
	const targets = specs.map((t) => createTarget(t, { keys }));
	const knownPath = values["known-failures"] ? resolve(values["known-failures"]) : config?.knownFailures;
	const knownFailures = knownPath ? loadKnownFailures(knownPath, keys) : undefined;
	const unknownKeys = settleKeys(keys);
	const minPassRate = minPassRateFlag(values);
	const maxAge = numberFlag(values, "max-source-age-days") ?? config?.maxSourceAgeDays;
	const timeoutMs = numberFlag(values, "timeout");
	const retries = retriesFlag(values) ?? config?.retries;
	const concurrency = concurrencyFlag(values) ?? config?.concurrency;
	const judge = judgeFromEnv(values.judge === true);
	const httpJudge = httpJudgeFromConfig(values["http-judge"] === true, config?.httpJudge, process.env, retries);
	const outDir = resolve(values.out ?? timestampDir());
	const redactEnv = [
		...(config?.redactEnv ?? []),
		...(httpJudge && config?.httpJudge ? requestEnvNames(config.httpJudge.request) : []),
	];
	const start = config?.start ?? [];

	const card = await runSuite({
		suite: config?.name ?? "cases",
		cases,
		targets,
		...(gate ? { gate } : {}),
		outDir,
		start,
		judge,
		httpJudge,
		redactEnv,
		...(unknownKeys.length ? { unknownKeys } : {}),
		...(maxAge !== undefined ? { maxSourceAgeDays: maxAge } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		...(retries !== undefined ? { retries } : {}),
		...(concurrency !== undefined ? { concurrency } : {}),
		onCase: (c) => {
			if (values.json) return;
			const others = Object.entries(c.targets)
				.slice(1)
				.map(([n, r]) => `${n}=${r.status}`)
				.join(" ");
			process.stderr.write(`  ${c.status.padEnd(5)} ${c.id}${others && targets.length > 1 ? `  (${others})` : ""}\n`);
		},
	});
	card.gate = evaluateGate(card, {
		...(knownFailures ? { knownFailures } : {}),
		...(minPassRate !== undefined ? { minPassRate } : {}),
	});
	const secrets = secretsFromEnv(runEnvNames(targets, start, [...redactEnv, JUDGE_KEY_ENV]));
	const redact = makeRedactor(secrets);
	const files = writeScorecard(card, outDir, redact);
	const html = join(outDir, "scorecard.html");
	if (values.html) writeFileSync(html, redact(renderHtml(card)));
	assertNoLeaks(outDir, secrets);
	if (values.json) process.stdout.write(`${redact(JSON.stringify(card, null, 2))}\n`);
	else {
		process.stdout.write(redact(renderMarkdown(card)));
		process.stdout.write(
			`\nScorecard: ${files.md}\nJSON: ${files.json}\n${values.html ? `HTML: ${html}\n` : ""}Transcript: ${join(outDir, "transcript.jsonl")}\n`,
		);
	}
	return values["report-only"] ? 0 : exitCodeFor(card.gate.verdict);
}

async function cmdProbe(argv: string[]): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			...COMMON,
			skip: { type: "string" },
			"include-destructive": { type: "boolean" },
			"max-bytes": { type: "string" },
			"max-tokens": { type: "string" },
			out: { type: "string" },
			json: { type: "boolean" },
		},
	});
	if (values.help) return help();
	const keys = keyReport(values);
	const { config } = configFrom(positionals, keys);
	settleKeys(keys);
	const server = mcpServerFor(values, config);
	const secrets = runSecrets(server, config?.redactEnv);
	const redact = makeRedactor(secrets);
	const outDir = resolve(values.out ?? timestampDir());
	const transcript = new Transcript(outDir, redact, "probe");
	const timeoutMs = numberFlag(values, "timeout");
	const skip = values.skip
		? values.skip
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean)
		: config?.probe?.skip;
	const maxBytes = numberFlag(values, "max-bytes") ?? config?.probe?.maxBytes;
	const maxTokens = numberFlag(values, "max-tokens") ?? config?.probe?.maxTokens;
	const report = await runProbes(
		() => McpSession.open(server, timeoutMs ? { timeoutMs } : {}),
		redact(describeServer(server)),
		{
			...(skip ? { skip } : {}),
			...(values["include-destructive"] ? { includeDestructive: true } : {}),
			...(maxBytes !== undefined ? { maxBytes } : {}),
			...(maxTokens !== undefined ? { maxTokens } : {}),
			onCall: (o) => transcript.recordCall(o, { callId: `empty-args-${o.tool}` }),
		},
	);
	writeFileSync(join(outDir, "probe.json"), `${redact(JSON.stringify(report, null, 2))}\n`);
	writeFileSync(join(outDir, "probe.md"), redact(renderProbeMarkdown(report)));
	assertNoLeaks(outDir, secrets);
	if (values.json) process.stdout.write(`${redact(JSON.stringify(report, null, 2))}\n`);
	else process.stdout.write(`${redact(renderProbeMarkdown(report))}\nReport: ${join(outDir, "probe.md")}\n`);
	return report.status === "pass" ? 0 : 1;
}

async function cmdCall(argv: string[]): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			...COMMON,
			transcript: { type: "string" },
			session: { type: "string" },
			list: { type: "boolean" },
			schema: { type: "string" },
			"max-chars": { type: "string" },
		},
	});
	if (values.help) return help();
	const first = positionals[0];
	const cfgPath = first !== undefined ? findConfig(first) : null;
	const keys = keyReport(values);
	const config = cfgPath ? loadConfig(cfgPath, keys) : null;
	settleKeys(keys);
	const rest = cfgPath ? positionals.slice(1) : positionals;
	if (!values.transcript) throw new UsageError("--transcript <dir> is required");
	const modes = [values.list, values.schema !== undefined, rest.length > 0].filter(Boolean).length;
	if (modes !== 1) throw new UsageError("use exactly one of --list, --schema <tool>, or <tool> [json-args]");
	let args: Record<string, unknown> = {};
	if (rest[1] !== undefined) {
		try {
			const parsed = JSON.parse(rest[1]) as unknown;
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
			args = parsed as Record<string, unknown>;
		} catch (err) {
			throw new UsageError(`args must be a JSON object: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	const server = mcpServerFor(values, config);
	const dir = resolve(values.transcript);
	mkdirSync(dir, { recursive: true });
	const sessionName = values.session ?? "default";
	const sessionFile = join(dir, `session-${sessionName.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
	const saved =
		server.kind === "http" && existsSync(sessionFile)
			? ((JSON.parse(readFileSync(sessionFile, "utf8")) as { mcp_session_id?: string }).mcp_session_id ?? undefined)
			: undefined;
	const redact = makeRedactor(runSecrets(server, config?.redactEnv));
	const transcript = new Transcript(dir, redact, sessionName);
	const timeoutMs = numberFlag(values, "timeout");
	const session = await McpSession.open(server, {
		...(saved ? { sessionId: saved } : {}),
		...(timeoutMs ? { timeoutMs } : {}),
	});
	const maxChars = numberFlag(values, "max-chars") ?? 12_000;
	try {
		if (values.list || values.schema !== undefined) {
			const roster = await session.listTools();
			transcript.recordList(roster);
			if (session.sessionId)
				writeFileSync(sessionFile, `${JSON.stringify({ mcp_session_id: session.sessionId }, null, 2)}\n`);
			if (values.list) {
				process.stdout.write(`${redact(JSON.stringify(roster.tools, null, 2))}\n`);
				return 0;
			}
			const found = roster.tools.find((t) => t.name === values.schema);
			if (!found) {
				process.stderr.write(`unknown tool "${values.schema}"; tools: ${roster.tools.map((t) => t.name).join(", ")}\n`);
				return 1;
			}
			if (!found.inputSchema) {
				process.stderr.write(`tool "${values.schema}" publishes no inputSchema\n`);
				return 1;
			}
			process.stdout.write(`${redact(JSON.stringify(found.inputSchema, null, 2))}\n`);
			return 0;
		}
		const tool = rest[0] as string;
		const outcome = await session.callTool(tool, args);
		const file = transcript.recordCall(outcome);
		if (session.sessionId)
			writeFileSync(sessionFile, `${JSON.stringify({ mcp_session_id: session.sessionId }, null, 2)}\n`);
		const status = outcome.protocolError
			? `PROTOCOL ERROR ${outcome.protocolError.code ?? ""}`.trim()
			: outcome.isError
				? "TOOL ERROR"
				: "OK";
		process.stdout.write(`${status} ${tool} ${outcome.elapsedMs}ms\n`);
		const body = redact(
			JSON.stringify(
				outcome.protocolError
					? { error: outcome.protocolError }
					: { content: outcome.content, structuredContent: outcome.structuredContent ?? undefined },
				null,
				2,
			),
		);
		process.stdout.write(
			body.length <= maxChars
				? `${body}\n`
				: `(response is ${body.length} chars, over --max-chars ${maxChars}; full response saved to ${file})\n`,
		);
		return outcome.ok ? 0 : 1;
	} finally {
		await session.close();
	}
}

/** Run one live target over the cases and save its answers as a file target (e.g. a frozen baseline). */
async function cmdRecord(argv: string[]): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			...COMMON,
			retries: { type: "string" },
			out: { type: "string" },
			label: { type: "string" },
			model: { type: "string" },
		},
	});
	if (values.help) return help();
	if (!values.out) throw new UsageError("record needs --out <answers.yaml>");
	const keys = keyReport(values);
	const { config, rest } = configFrom(positionals, keys);
	const casePaths = rest.length ? rest.map((p) => resolve(p)) : (config?.cases ?? []);
	if (casePaths.length === 0) throw new UsageError("no cases: pass case files or a suite directory");
	const cases = loadCases(casePaths, keys);
	const flag = targetFromFlags(values);
	const wanted = listFlag(values, "target");
	if (!flag && wanted?.length !== 1)
		throw new UsageError("record needs exactly one --target <name> (or --stdio/--url/--command)");
	const spec = flag ?? config?.targets.find((t) => t.name === wanted?.[0]);
	if (!spec) throw new UsageError(`unknown target "${wanted?.[0]}"`);
	if (spec.kind === "file") throw new UsageError("a file target is already recorded");
	const target = createTarget(spec, { keys });
	settleKeys(keys);
	const env = process.env;
	preflight([target], env);
	const start = config?.start ?? [];
	const redact = makeRedactor(secretsFromEnv(runEnvNames([target], start, config?.redactEnv ?? []), env));
	const timeoutMs = numberFlag(values, "timeout");
	const retries = retriesFlag(values) ?? config?.retries;
	const answers: Record<string, string> = {};
	const failed: string[] = [];
	const started = await startAll(start, env);
	try {
		for (const c of cases) {
			const r = await target.runCase(c, {
				env,
				...(timeoutMs ? { timeoutMs } : {}),
				...(retries !== undefined ? { retries } : {}),
			});
			const s = r.subject;
			let text: string | null = null;
			if (s?.kind === "product" && r.outcomes.every((o) => o.outcome.ok))
				text = r.outcomes.map((o) => o.outcome.text).join("\n");
			else if (s?.kind === "answer" && s.ok) text = s.text;
			if (text !== null && text.trim() === "") {
				failed.push(`${c.id}: empty answer`);
				continue;
			}
			if (text === null) {
				const why = r.error ?? (s?.kind === "answer" ? s.failure : undefined) ?? "a call failed";
				failed.push(`${c.id}: ${why}`);
				continue;
			}
			answers[c.id] = redact(text);
			const tries = attemptsOf(r.outcomes);
			process.stderr.write(`  recorded ${c.id}${tries > 1 ? ` (after ${tries} attempts)` : ""}\n`);
		}
	} finally {
		await started.stop();
	}
	const today = new Date().toISOString().slice(0, 10);
	const doc = {
		label: values.label ?? spec.label ?? spec.name,
		...(values.model ? { model: values.model } : {}),
		recorded_at: today,
		notes: `Recorded by witnessbox ${VERSION} from target ${spec.name} (${target.info().description}).`,
		answers,
	};
	const out = resolve(values.out);
	writeFileSync(out, redact(stringifyYaml(doc, { lineWidth: 0 })));
	process.stdout.write(`Recorded ${Object.keys(answers).length} of ${cases.length} answer(s) to ${out}\n`);
	for (const f of failed) process.stdout.write(`  not recorded: ${redact(f)}\n`);
	return failed.length ? 1 : 0;
}

function cmdGate(argv: string[]): number {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			"known-failures": { type: "string" },
			"min-pass-rate": { type: "string" },
			"allow-unknown-keys": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) return help();
	const file = positionals[0];
	if (!file) throw new UsageError("gate needs a scorecard.json path");
	let card: ReturnType<typeof upgradeScorecard>;
	try {
		card = upgradeScorecard(JSON.parse(readFileSync(file, "utf8")));
	} catch (err) {
		throw new SpecError(`${file}: ${err instanceof Error ? err.message : String(err)}`);
	}
	const minPassRate = minPassRateFlag(values);
	const keys = keyReport(values);
	const knownFailures = values["known-failures"] ? loadKnownFailures(values["known-failures"], keys) : undefined;
	settleKeys(keys);
	const g = evaluateGate(card, {
		...(knownFailures ? { knownFailures } : {}),
		...(minPassRate !== undefined ? { minPassRate } : {}),
	});
	process.stdout.write(
		`GATE ${g.verdict} pass_rate=${(g.pass_rate * 100).toFixed(1)}% regressions=${g.regressions.length} known=${g.known.length} fixed=${g.fixed.length}${g.reason ? ` (${g.reason})` : ""}\n`,
	);
	for (const r of g.regressions) process.stdout.write(`  new failure: ${r}\n`);
	for (const f of g.fixed) process.stdout.write(`  now passing (remove from known failures): ${f}\n`);
	return exitCodeFor(g.verdict);
}

function cmdValidate(argv: string[]): number {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: { "allow-unknown-keys": { type: "boolean" }, help: { type: "boolean", short: "h" } },
	});
	if (values.help) return help();
	const keys = keyReport(values);
	const { config, rest } = configFrom(positionals, keys);
	const paths = rest.length ? rest : (config?.cases ?? []);
	if (paths.length === 0) throw new UsageError("validate needs case files or a suite directory");
	const cases = loadCases(paths, keys);
	for (const t of config?.targets ?? []) createTarget(t, { keys });
	const known = config?.knownFailures ? loadKnownFailures(config.knownFailures, keys) : [];
	settleKeys(keys);
	// Only against the whole suite: when case files are named, entries for the other cases are fine.
	if (rest.length === 0) assertKnownFailuresMatch(known, cases, config?.knownFailures);
	const checks = cases.reduce((n, c) => n + c.checks.length, 0);
	const targets = config?.targets.length
		? `, ${config.targets.length} target(s): ${config.targets.map((t) => `${t.name} (${t.kind})`).join(", ")}`
		: "";
	process.stdout.write(`OK: ${cases.length} case(s), ${checks} check(s)${targets}\n`);
	return 0;
}

/** An environment variable name as init writes it: capitals, digits and `_`, not starting with a digit. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** The target an init flag names: `--command`, `--http`, `--stdio` or `--url` (with its options). */
function initTarget(values: Values, dir: string): InitTarget {
	const http = values["http"] as string | undefined;
	if (http !== undefined) {
		if (!/^https?:\/\/./.test(http)) throw new UsageError(`--http needs an http(s) URL, got ${http}`);
		return { kind: "http", url: http };
	}
	if (values["url"] !== undefined) {
		const server = mcpFromFlags(values) as Extract<ServerSpec, { kind: "http" }> | null;
		if (!server) throw new UsageError("--url needs a URL");
		// init writes this into witnessbox.yaml, so it must be a variable's name and never the token.
		// The rejected value is not repeated in the message: it may be a secret.
		if (server.bearerEnv !== undefined && !ENV_NAME.test(server.bearerEnv))
			throw new UsageError(
				"--bearer-env takes the name of an environment variable in capitals, such as MY_API_TOKEN, not the token itself",
			);
		return {
			kind: "mcp-http",
			url: server.url,
			...(server.bearerEnv ? { bearerEnv: server.bearerEnv } : {}),
			...(server.headers ? { headers: server.headers } : {}),
		};
	}
	const kind = values["command"] !== undefined ? "command" : "stdio";
	const cmd = splitCommand((values["command"] ?? values["stdio"]) as string);
	if (!cmd[0]) throw new UsageError(`--${kind} needs a command`);
	// The command runs from the directory init was run in, written relative to the suite.
	const cwd = relative(dir, process.cwd());
	return { kind, argv: cmd, ...(cwd ? { cwd } : {}) };
}

/** Questions asked on the terminal: the target type, how to reach it, an optional baseline. */
interface Questions {
	ask: Ask;
	close(): void;
}

function terminalQuestions(): Questions {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const stop = new AbortController();
	rl.on("close", () => stop.abort());
	rl.on("SIGINT", () => rl.close());
	return {
		ask: async (question) => {
			try {
				return await rl.question(question, { signal: stop.signal });
			} catch (err) {
				if (stop.signal.aborted) throw new UsageError("init stopped before the questions were answered");
				throw err;
			}
		},
		close: () => rl.close(),
	};
}

/**
 * Write a starter suite for one target, from a flag or, with no target flag on a terminal, from
 * a few questions. Refuses to overwrite, so it is safe to re-run.
 */
export async function cmdInit(
	argv: string[],
	questions: (() => Questions) | null = process.stdin.isTTY ? terminalQuestions : null,
): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			stdio: COMMON.stdio,
			url: COMMON.url,
			command: COMMON.command,
			"bearer-env": COMMON["bearer-env"],
			header: COMMON.header,
			help: COMMON.help,
			http: { type: "string" },
			name: { type: "string" },
		},
	});
	if (values.help) return help();
	if (positionals.length > 1) throw new UsageError("init takes one directory");
	const dir = resolve(positionals[0] ?? ".");
	const given = (["command", "http", "stdio", "url"] as const).filter((k) => values[k] !== undefined);
	if (given.length > 1 || (given.length === 0 && !questions))
		throw new UsageError(
			`init needs exactly one of --command, --http, --stdio, --url${given.length ? ` (got ${given.map((g) => `--${g}`).join(", ")})` : " (or run it in a terminal to answer a few questions)"}`,
		);
	if ((values["bearer-env"] !== undefined || values.header !== undefined) && values.url === undefined)
		throw new UsageError("--bearer-env and --header go with --url (an MCP server over HTTP)");
	const paths = { config: join(dir, "witnessbox.yaml"), example: join(dir, "cases", "example.yaml") };
	const taken = Object.values(paths).filter((p) => existsSync(p));
	if (taken.length) throw new UsageError(`init will not overwrite ${taken.join(" or ")}`);

	let chosen: { target: InitTarget; baseline?: InitTarget };
	if (given.length) chosen = { target: initTarget(values, dir) };
	else {
		const q = (questions as () => Questions)();
		try {
			const build = (a: TargetAnswer) =>
				initTarget({ [a.flag]: a.value, ...(a.bearerEnv ? { "bearer-env": a.bearerEnv } : {}) }, dir);
			chosen = await askTargets(q.ask, build, (line) => process.stdout.write(`${line}\n`));
		} finally {
			q.close();
		}
	}
	const opts = { name: values.name ?? basename(dir), ...chosen, today: new Date().toISOString().slice(0, 10) };
	const files = [
		{ path: paths.config, text: configYaml(opts) },
		{ path: paths.example, text: exampleCaseYaml(opts) },
	];
	mkdirSync(join(dir, "cases"), { recursive: true });
	for (const f of files) writeFileSync(f.path, f.text);
	const shown = relative(process.cwd(), dir) || ".";
	process.stdout.write(
		`Wrote ${files.map((f) => relative(process.cwd(), f.path)).join(" and ")}.\n` +
			"Next: replace the example case with a real question, one fact and its source, then\n" +
			`  witnessbox validate ${shown}\n  witnessbox run ${shown}\n`,
	);
	return 0;
}

function help(): number {
	process.stdout.write(HELP);
	return 0;
}

export async function main(argv: string[]): Promise<number> {
	const [cmd, ...rest] = argv;
	try {
		switch (cmd) {
			case "run":
				return await cmdRun(rest);
			case "probe":
				return await cmdProbe(rest);
			case "call":
				return await cmdCall(rest);
			case "record":
				return await cmdRecord(rest);
			case "gate":
				return cmdGate(rest);
			case "validate":
				return cmdValidate(rest);
			case "init":
				return await cmdInit(rest);
			case "--version":
			case "-v":
				process.stdout.write(`${VERSION}\n`);
				return 0;
			case undefined:
			case "help":
			case "--help":
			case "-h":
				return help();
			default:
				throw new UsageError(`unknown command "${cmd}"`);
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const redacted = makeRedactor(secretsFromEnv([JUDGE_KEY_ENV]))(message);
		if (err instanceof BlockedError) {
			process.stderr.write(`witnessbox: BLOCKED: ${redacted}\n`);
			return 3;
		}
		if (err instanceof UsageError)
			process.stderr.write(`witnessbox: ${redacted}\n\nRun "witnessbox --help" for usage.\n`);
		else process.stderr.write(`witnessbox: ${redacted}\n`);
		return 2;
	}
}

function invokedDirectly(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return import.meta.url === pathToFileURL(realpathSync(entry)).href;
	} catch {
		return false;
	}
}

if (invokedDirectly()) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(err) => {
			process.stderr.write(`witnessbox: fatal: ${err instanceof Error ? err.message : String(err)}\n`);
			process.exitCode = 2;
		},
	);
}

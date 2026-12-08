#!/usr/bin/env node
/**
 * witnessbox CLI.
 *
 *   witnessbox run      score a suite of cases against a server (and a baseline), write a scorecard, gate CI
 *   witnessbox probe    schema-conformance probes: tools/list size, empty-args sweep, error shape
 *   witnessbox call     one MCP call (or tools/list) with a saved transcript
 *   witnessbox gate     re-gate a saved scorecard.json
 *   witnessbox validate parse case files and report problems
 *
 * Exit codes: 0 pass, 1 fail (gate or probe), 2 usage or harness error, 3 blocked (no credential).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
	findConfig,
	loadBaseline,
	loadCases,
	loadConfig,
	loadKnownFailures,
	SpecError,
	type SuiteConfig,
} from "./case.js";
import { BlockedError, describeServer, McpSession } from "./client.js";
import { evaluateGate, exitCodeFor } from "./gate.js";
import { judgeFromEnv } from "./graders/llm-judge.js";
import { renderProbeMarkdown, runProbes } from "./probes.js";
import { makeRedactor, secretsFromEnv } from "./redact.js";
import { assertNoLeaks, runSecrets, runSuite } from "./runner.js";
import { renderMarkdown, type Scorecard, writeScorecard } from "./scorecard.js";
import { Transcript } from "./transcript.js";
import type { ServerSpec } from "./types.js";

export const VERSION = "0.1.0";

const HELP = `witnessbox ${VERSION}: put your MCP server on the stand.

Usage:
  witnessbox run [suite-dir | witnessbox.yaml | case files/dirs...] [server] [options]
  witnessbox probe [suite-dir | witnessbox.yaml] [server] [options]
  witnessbox call [suite-dir] [server] --transcript <dir> [--session <name>] (--list | --schema <tool> | <tool> [json-args])
  witnessbox gate <scorecard.json> [--known-failures <file>] [--min-pass-rate <0..1>]
  witnessbox validate <case files/dirs... | suite-dir>

Server (overrides the suite config):
  --stdio "<command args>"   spawn a local stdio server
  --url <url>                Streamable HTTP endpoint
  --bearer-env <NAME>        send Authorization: Bearer $NAME (the value is never printed or saved)
  --header "K: V"            extra HTTP header (repeatable)
  --timeout <ms>             per-request timeout (default 60000)

run options:
  --baseline <file>          score a recorded baseline answer file with the same checks
  --known-failures <file>    accepted failures; only new failures fail the gate
  --min-pass-rate <0..1>     gate on pass rate instead of zero failures
  --max-source-age-days <n>  flag checks whose source is older than n days (default 90)
  --out <dir>                run directory (default .witnessbox/runs/<timestamp>)
  --judge                    enable llm_judge checks (needs WITNESSBOX_JUDGE_API_KEY and WITNESSBOX_JUDGE_MODEL)
  --report-only              always exit 0 unless the harness itself fails
  --json                     print scorecard JSON instead of markdown

probe options:
  --skip <a,b>               tools not to call
  --include-destructive      also call tools annotated destructiveHint: true
  --max-bytes <n>            tools/list byte budget
  --max-tokens <n>           tools/list token budget (estimated as chars / 4)
  --out <dir>                where probe.json, probe.md and the transcript go
  --json                     print the report JSON instead of markdown

Exit codes: 0 pass, 1 fail, 2 usage or harness error, 3 blocked (missing credential).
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
	"bearer-env": { type: "string" },
	header: { type: "string", multiple: true },
	timeout: { type: "string" },
	help: { type: "boolean", short: "h" },
} as const;

type Values = Record<string, string | boolean | string[] | undefined>;

function numberFlag(v: Values, name: string): number | undefined {
	const raw = v[name];
	if (raw === undefined) return undefined;
	const n = Number(raw);
	if (typeof raw !== "string" || !Number.isFinite(n)) throw new UsageError(`--${name} needs a number`);
	return n;
}

function serverFromFlags(v: Values, config: SuiteConfig | null): ServerSpec {
	const stdio = v["stdio"] as string | undefined;
	const url = v["url"] as string | undefined;
	if (stdio && url) throw new UsageError("use --stdio or --url, not both");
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
	if (config?.server) {
		const s = config.server;
		if (s.kind === "http" && v["bearer-env"]) return { ...s, bearerEnv: v["bearer-env"] as string };
		return s;
	}
	throw new UsageError("no server: pass --stdio or --url, or point at a suite with a server in witnessbox.yaml");
}

/** A suite config from the first positional (or the current directory), when there is one. */
function configFrom(positionals: string[]): { config: SuiteConfig | null; rest: string[] } {
	const first = positionals[0];
	const found = findConfig(first ?? ".");
	if (found && (first !== undefined || positionals.length === 0))
		return { config: loadConfig(found), rest: first !== undefined ? positionals.slice(1) : [] };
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
			baseline: { type: "string" },
			"known-failures": { type: "string" },
			"min-pass-rate": { type: "string" },
			"max-source-age-days": { type: "string" },
			out: { type: "string" },
			judge: { type: "boolean" },
			"report-only": { type: "boolean" },
			json: { type: "boolean" },
		},
	});
	if (values.help) return help();
	const { config, rest } = configFrom(positionals);
	const casePaths = rest.length ? rest.map((p) => resolve(p)) : (config?.cases ?? []);
	if (casePaths.length === 0) throw new UsageError("no cases: pass case files or a suite directory");
	const cases = loadCases(casePaths);
	const server = serverFromFlags(values, config);
	const baselinePath = values.baseline ? resolve(values.baseline) : config?.baseline;
	const baseline = baselinePath ? loadBaseline(baselinePath) : undefined;
	const knownPath = values["known-failures"] ? resolve(values["known-failures"]) : config?.knownFailures;
	const knownFailures = knownPath ? loadKnownFailures(knownPath) : undefined;
	const minPassRate = numberFlag(values, "min-pass-rate");
	if (minPassRate !== undefined && (minPassRate < 0 || minPassRate > 1))
		throw new UsageError("--min-pass-rate must be between 0 and 1");
	const maxAge = numberFlag(values, "max-source-age-days") ?? config?.maxSourceAgeDays;
	const timeoutMs = numberFlag(values, "timeout");
	const judge = judgeFromEnv(values.judge === true);
	const outDir = resolve(values.out ?? timestampDir());

	const card = await runSuite({
		suite: config?.name ?? "cases",
		cases,
		server,
		outDir,
		...(baseline ? { baseline } : {}),
		judge,
		...(maxAge !== undefined ? { maxSourceAgeDays: maxAge } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		onCase: (c) => {
			if (!values.json) process.stderr.write(`  ${c.status.padEnd(5)} ${c.id}\n`);
		},
	});
	card.gate = evaluateGate(card, {
		...(knownFailures ? { knownFailures } : {}),
		...(minPassRate !== undefined ? { minPassRate } : {}),
	});
	const secrets = runSecrets(server);
	const redact = makeRedactor(secrets);
	const files = writeScorecard(card, outDir, redact);
	assertNoLeaks(outDir, secrets);
	if (values.json) process.stdout.write(`${redact(JSON.stringify(card, null, 2))}\n`);
	else {
		process.stdout.write(redact(renderMarkdown(card)));
		process.stdout.write(
			`\nScorecard: ${files.md}\nJSON: ${files.json}\nTranscript: ${join(outDir, "transcript.jsonl")}\n`,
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
	const { config } = configFrom(positionals);
	const server = serverFromFlags(values, config);
	const secrets = runSecrets(server);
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
	const config = cfgPath ? loadConfig(cfgPath) : null;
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
	const server = serverFromFlags(values, config);
	const dir = resolve(values.transcript);
	mkdirSync(dir, { recursive: true });
	const sessionName = values.session ?? "default";
	const sessionFile = join(dir, `session-${sessionName.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
	const saved =
		server.kind === "http" && existsSync(sessionFile)
			? ((JSON.parse(readFileSync(sessionFile, "utf8")) as { mcp_session_id?: string }).mcp_session_id ?? undefined)
			: undefined;
	const redact = makeRedactor(runSecrets(server));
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

function cmdGate(argv: string[]): number {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			"known-failures": { type: "string" },
			"min-pass-rate": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) return help();
	const file = positionals[0];
	if (!file) throw new UsageError("gate needs a scorecard.json path");
	const card = JSON.parse(readFileSync(file, "utf8")) as Scorecard;
	if (card.generator !== "witnessbox" || card.version !== 1)
		throw new SpecError(`${file}: not a witnessbox v1 scorecard`);
	const minPassRate = numberFlag(values, "min-pass-rate");
	const knownFailures = values["known-failures"] ? loadKnownFailures(values["known-failures"]) : undefined;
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
		options: { help: { type: "boolean", short: "h" } },
	});
	if (values.help) return help();
	const { config, rest } = configFrom(positionals);
	const paths = rest.length ? rest : (config?.cases ?? []);
	if (paths.length === 0) throw new UsageError("validate needs case files or a suite directory");
	const cases = loadCases(paths);
	if (config?.baseline) loadBaseline(config.baseline);
	if (config?.knownFailures) loadKnownFailures(config.knownFailures);
	const checks = cases.reduce((n, c) => n + c.checks.length, 0);
	process.stdout.write(`OK: ${cases.length} case(s), ${checks} check(s)\n`);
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
			case "gate":
				return cmdGate(rest);
			case "validate":
				return cmdValidate(rest);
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
		const redacted = makeRedactor(secretsFromEnv(["WITNESSBOX_JUDGE_API_KEY"]))(message);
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

/**
 * The non-MCP adapters (http, command, file), N-way runs and the http_judge grader.
 * Everything is local: an in-process HTTP server on 127.0.0.1 and a tiny node script.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadCases, loadConfig, parseTarget, SpecError } from "../src/case.js";
import { main } from "../src/cli.js";
import { BlockedError } from "../src/errors.js";
import { evaluateGate } from "../src/gate.js";
import { createHttpJudge, httpJudgeFromConfig } from "../src/graders/http-judge.js";
import { gradeCheck } from "../src/graders/index.js";
import { isTransientTransportError, retryDelayMs } from "../src/http-request.js";
import { runSuite } from "../src/runner.js";
import { renderMarkdown, upgradeScorecard, writeScorecard } from "../src/scorecard.js";
import {
	answerSubject,
	CommandTarget,
	createTarget,
	HttpTarget,
	requestOutcome,
	type Target,
} from "../src/targets/index.js";
import type { CaseSpec, CheckSpec, TargetSpec } from "../src/types.js";
import { json, type PlainServer, startPlainServer } from "./helpers/plain-http.js";

const AGENT = resolve(__dirname, "fixtures/agent.mjs");
const LIBRARY = resolve(__dirname, "../examples/library-hours");
const NOW = new Date("2026-12-07T12:00:00Z");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `wb-${p}-`));
const src = { url: "https://example.org/fees", as_of: "2026-12-01" };
const TOKEN = "sk-test-0123456789abcdef";

function readTree(dir: string): string {
	let all = "";
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		all += e.isDirectory() ? readTree(p) : readFileSync(p, "utf8");
	}
	return all;
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
	let out = "";
	let err = "";
	const o = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
		out += String(s);
		return true;
	});
	const e = vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
		err += String(s);
		return true;
	});
	try {
		return { code: await fn(), out, err };
	} finally {
		o.mockRestore();
		e.mockRestore();
	}
}

const feeCase: CaseSpec = {
	id: "dvd-fee",
	title: "DVD late fee",
	task: "What is the late fee for a DVD returned 4 days late?",
	calls: [],
	vars: { item: "dvd", days: 4 },
	checks: [
		{ id: "says-4", fact: "Four days late is $4.00.", source: src, grader: { type: "contains", value: "$4.00" } },
		{
			id: "no-old-rate",
			fact: "The old $0.50 rate is gone.",
			source: src,
			grader: { type: "not_contains", value: "$0.50" },
		},
	],
};

const check = (grader: CheckSpec["grader"]): CheckSpec => ({ id: "k", fact: "f", source: src, grader });

describe("http target", () => {
	let server: PlainServer;
	beforeAll(async () => {
		server = await startPlainServer((req, res) => {
			if (req.url.startsWith("/secure") && req.headers.authorization !== `Bearer ${TOKEN}`)
				return json(res, 401, { error: "unauthorized" });
			if (req.url.startsWith("/ask") || req.url.startsWith("/secure")) {
				const q = (JSON.parse(req.body || "{}") as { question?: string }).question ?? "";
				return json(res, 200, {
					answer: /late fee/i.test(q) ? "It is $1.00 per day, so $4.00." : "I don't know.",
					echo_auth: req.headers.authorization ?? null,
				});
			}
			if (req.url.startsWith("/fee")) {
				const u = new URL(req.url, "http://x");
				return json(res, 200, { item: u.searchParams.get("item"), fee: Number(u.searchParams.get("days")) * 1 });
			}
			if (req.url.startsWith("/v1/chat/completions")) {
				const b = JSON.parse(req.body) as { model: string; messages: Array<{ content: string }> };
				return json(res, 200, {
					model: b.model,
					choices: [{ message: { role: "assistant", content: `Answer to: ${b.messages[0]?.content}` } }],
				});
			}
			if (req.url.startsWith("/text"))
				return void res.writeHead(200, { "Content-Type": "text/plain" }).end("plain $4.00");
			if (req.url.startsWith("/boom")) return json(res, 500, { error: "internal" });
			res.writeHead(404).end();
		});
	});
	afterAll(async () => {
		await server.close();
	});

	const http = (over: Partial<Extract<TargetSpec, { kind: "http" }>> & { url?: string; body?: unknown }) => {
		const { url, body, ...rest } = over;
		return new HttpTarget({
			name: "bot",
			kind: "http",
			request: {
				url: `${server.url}${url ?? "/ask"}`,
				method: body === undefined ? "GET" : "POST",
				headers: {},
				...(body !== undefined ? { body } : {}),
			},
			...rest,
		});
	};

	it("posts the case task in a JSON body and extracts the answer", async () => {
		const t = http({ body: { question: "{{task}}" }, extract: "$.answer" });
		const r = await t.runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ kind: "answer", ok: true, text: "It is $1.00 per day, so $4.00.", json: null });
		expect(JSON.parse(server.seen.at(-1)?.body ?? "")).toEqual({ question: feeCase.task });
		expect(server.seen.at(-1)?.headers["content-type"]).toBe("application/json");
	});

	it("fills URL vars (encoded) and grades JSON paths on a REST response", async () => {
		const t = http({ url: "/fee?item={{vars.item}}&days={{vars.days}}" });
		const r = await t.runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ kind: "answer", ok: true, json: { item: "dvd", fee: 4 } });
		const g = await gradeCheck(check({ type: "json_path", path: "$.fee", equals: 4 }), r.subject as never, {
			task: "t",
		});
		expect(g.status).toBe("pass");
	});

	it("speaks the OpenAI-compatible chat shape with nothing but a template", async () => {
		const t = http({
			url: "/v1/chat/completions",
			body: { model: "any-model", messages: [{ role: "user", content: "{{task}}" }] },
			extract: "$.choices[0].message.content",
		});
		const r = await t.runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ ok: true, text: `Answer to: ${feeCase.task}` });
	});

	it("reads a text body whole, and fails checks on non-2xx or a missing extract path", async () => {
		expect((await http({ url: "/text" }).runCase(feeCase, { env: {} })).subject).toMatchObject({
			text: "plain $4.00",
			json: null,
		});
		const boom = await http({ url: "/boom", body: { q: "x" } }).runCase(feeCase, { env: {} });
		expect(boom.subject).toMatchObject({ ok: false });
		expect(boom.outcomes[0]?.outcome.meta).toEqual({ http_status: 500 });
		const g = await gradeCheck(check({ type: "not_contains", value: "anything" }), boom.subject as never, {
			task: "t",
		});
		expect(g).toMatchObject({ status: "fail" });
		expect(g.detail).toMatch(/HTTP 500/);
		const nothing = await http({ body: { question: "x" }, extract: "$.nope" }).runCase(feeCase, { env: {} });
		expect(nothing.subject).toMatchObject({ ok: false, failure: "$.nope matched nothing in the response" });
	});

	it("reads header tokens from env, blocks without them, and never writes them", async () => {
		const spec: TargetSpec = {
			name: "secure",
			kind: "http",
			request: {
				url: `${server.url}/secure`,
				method: "POST",
				headers: { Authorization: "Bearer ${WB_API_TOKEN}" },
				body: { question: "{{task}}" },
			},
		};
		const outDir = tmp("http-secret");
		const card = await runSuite({
			suite: "s",
			cases: [feeCase],
			targets: [spec],
			outDir,
			env: { WB_API_TOKEN: TOKEN },
			now: NOW,
		});
		expect(card.cases[0]?.status).toBe("PASS");
		const everything = readTree(outDir) + JSON.stringify(card);
		expect(everything).toContain("Bearer sk-t…");
		expect(everything).not.toContain(TOKEN);
		await expect(
			runSuite({ suite: "s", cases: [feeCase], targets: [spec], outDir: tmp("b"), env: {}, now: NOW }),
		).rejects.toThrow(BlockedError);
		await expect(
			runSuite({
				suite: "s",
				cases: [feeCase],
				targets: [spec],
				outDir: tmp("c"),
				env: { WB_API_TOKEN: "wrong-token" },
			}),
		).rejects.toThrow(/rejected with HTTP 401/);
	});

	it("reports an unreachable endpoint as a failed request, not a pass", async () => {
		const t = new HttpTarget({
			name: "down",
			kind: "http",
			request: { url: "http://127.0.0.1:9/ask", method: "POST", headers: {}, body: { q: "{{task}}" } },
		});
		const r = await t.runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ ok: false });
		expect(r.outcomes[0]?.outcome.protocolError?.message).toMatch(/request failed/);
	});
});

describe("command target", () => {
	const cmd = (argv: string[], over: Partial<Extract<TargetSpec, { kind: "command" }>> = {}) =>
		new CommandTarget({ name: "agent", kind: "command", argv: ["node", AGENT, ...argv], cwd: __dirname, ...over });

	it("passes the task as an argument or on stdin and reads stdout", async () => {
		const viaArg = await cmd(["{{task}}"]).runCase(feeCase, { env: process.env });
		expect(viaArg.subject).toMatchObject({ ok: true, text: "The DVD late fee is $1.00 a day, so $4.00." });
		expect(viaArg.outcomes[0]?.outcome.args).toMatchObject({ argv: ["node", AGENT, feeCase.task] });
		const viaStdin = await cmd([], { stdin: "{{task}}" }).runCase(feeCase, { env: process.env });
		expect(viaStdin.subject).toMatchObject({ ok: true, text: "The DVD late fee is $1.00 a day, so $4.00." });
	});

	it("an empty answer fails a not_contains check", async () => {
		const r = await cmd(["--empty"]).runCase(feeCase, { env: process.env });
		expect(r.subject).toMatchObject({ kind: "answer", text: "" });
		const g = await gradeCheck(check({ type: "not_contains", value: "$0.50" }), r.subject as never, { task: "t" });
		expect(g.status).toBe("fail");
		expect(g.detail).toContain("empty");
	});

	it("extracts from JSON stdout and exposes the JSON to path graders", async () => {
		const r = await cmd(["--json", "{{task}}"], { extract: "$.answer" }).runCase(feeCase, { env: process.env });
		expect(r.subject).toMatchObject({ ok: true, text: "The DVD late fee is $1.00 a day, so $4.00." });
		const whole = await cmd(["--json", "{{task}}"]).runCase(feeCase, { env: process.env });
		const g = await gradeCheck(
			check({ type: "numeric", path: "$.confidence", expected: 0.9, tolerance: 0.01 }),
			whole.subject as never,
			{ task: "t" },
		);
		expect(g.status).toBe("pass");
	});

	it("keeps a multi-byte character intact when stdout splits it across chunks", async () => {
		const r = await cmd(["--split-utf8"]).runCase(feeCase, { env: process.env });
		expect(r.subject).toMatchObject({ ok: true, text: "Late fee: €4.00 — see the desk." });
	});

	it("fails on a non-zero exit and on a timeout; a missing program is a case error", async () => {
		const bad = await cmd(["--fail"]).runCase(feeCase, { env: process.env });
		expect(bad.subject).toMatchObject({ ok: false });
		expect(bad.outcomes[0]?.outcome.text).toMatch(/exit code 3: agent: something broke/);
		const slow = await cmd(["--hang"], { timeoutMs: 300 }).runCase(feeCase, { env: process.env });
		expect(slow.outcomes[0]?.outcome.protocolError?.message).toBe("timed out after 300 ms");
		const missing = await new CommandTarget({
			name: "x",
			kind: "command",
			argv: ["definitely-not-a-real-program-wb"],
			cwd: __dirname,
		}).runCase(feeCase, { env: process.env });
		expect(missing.error).toMatch(/could not start/);
	});

	it("stops at the timeout even when a process the command started still holds stdout", async () => {
		// The inner node keeps the inherited stdout open for 5 s after its parent is killed.
		const inner = "setTimeout(() => {}, 5000)";
		const outer = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(inner)}], { stdio: "inherit" }); setTimeout(() => {}, 5000)`;
		const t = new CommandTarget({
			name: "wrapped",
			kind: "command",
			argv: ["node", "-e", outer],
			cwd: __dirname,
			timeoutMs: 700,
		});
		const started = performance.now();
		const r = await t.runCase(feeCase, { env: process.env });
		expect(r.outcomes[0]?.outcome.protocolError?.message).toBe("timed out after 700 ms");
		expect(performance.now() - started).toBeLessThan(3000);
	});

	it("passes only the env it is given, and redacts it", async () => {
		const outDir = tmp("cmd-env");
		const spec: TargetSpec = {
			name: "agent",
			kind: "command",
			argv: ["node", AGENT, "--print-env", "MODEL_KEY"],
			cwd: __dirname,
			env: { MODEL_KEY: "${WB_MODEL_KEY}" },
		};
		const card = await runSuite({
			suite: "s",
			cases: [feeCase],
			targets: [spec],
			outDir,
			env: { ...process.env, WB_MODEL_KEY: TOKEN, WB_OTHER_SECRET: "not-passed-through" },
			now: NOW,
		});
		const tree = readTree(outDir);
		expect(tree).toContain("env value: sk-t…");
		expect(tree).not.toContain(TOKEN);
		expect(card.cases[0]?.targets["agent"]?.calls).toHaveLength(1);
	});
});

describe("N-way runs", () => {
	it("scores an MCP server, a command and a recorded baseline side by side and gates only the first", async () => {
		const answers = join(tmp("ans"), "baseline.yaml");
		writeFileSync(
			answers,
			"label: Recorded model\nrecorded_at: '2026-12-07'\nanswers:\n  dvd-late-fee: A DVD costs $0.50 a day late, so $2.00.\n",
		);
		const cases = loadCases([join(LIBRARY, "cases")]);
		const card = await runSuite({
			suite: "three-way",
			cases,
			targets: [
				{ name: "mcp", kind: "mcp", server: { kind: "stdio", command: "node", args: ["server.mjs"], cwd: LIBRARY } },
				{ name: "agent", kind: "command", argv: ["node", AGENT], stdin: "{{task}}", cwd: __dirname },
				{ name: "recorded", kind: "file", path: answers },
			],
			outDir: tmp("nway"),
			now: NOW,
		});
		expect(card.targets.map((t) => [t.name, t.kind, t.gated])).toEqual([
			["mcp", "mcp", true],
			["agent", "command", false],
			["recorded", "file", false],
		]);
		expect(card.totals["mcp"]).toMatchObject({ checks_passed: 7, checks_failed: 1 });
		const dvd = card.cases.find((c) => c.id === "dvd-late-fee");
		expect(dvd?.targets["agent"]?.status).toBe("PASS");
		expect(dvd?.targets["recorded"]?.status).toBe("FAIL");
		expect(card.cases.find((c) => c.id === "central-saturday")?.targets["recorded"]?.status).toBe("MISSING");
		// path checks are n/a for a text answer
		expect(dvd?.checks.find((c) => c.id === "fee-structured")?.results["agent"]?.status).toBe("skipped");
		expect(evaluateGate(card).regressions).toEqual(["central-saturday/closes-6pm"]);
		expect(evaluateGate(card).verdict).toBe("FAIL");
		const md = renderMarkdown(card);
		expect(md).toContain("| | mcp | agent | recorded |");
		expect(md).toContain("mcp **FAIL**, agent FAIL, recorded MISSING");
		// gating a different target changes the verdict, not the measurements
		const g2 = { ...card, targets: card.targets.map((t) => ({ ...t, gated: t.name === "agent" })) };
		expect(evaluateGate(g2).regressions.every((k) => !k.startsWith("dvd-late-fee/fee-in-words"))).toBe(true);
	});

	it("an MCP target errors on a case with no scripted calls; other targets still run", async () => {
		const card = await runSuite({
			suite: "s",
			cases: [feeCase],
			targets: [
				{ name: "agent", kind: "command", argv: ["node", AGENT, "{{task}}"], cwd: __dirname },
				{ name: "mcp", kind: "mcp", server: { kind: "stdio", command: "node", args: ["server.mjs"], cwd: LIBRARY } },
			],
			outDir: tmp("nocalls"),
			now: NOW,
		});
		expect(card.cases[0]?.status).toBe("PASS");
		expect(card.cases[0]?.targets["mcp"]).toMatchObject({
			status: "ERROR",
			error: expect.stringMatching(/no MCP calls/),
		});
	});

	it("reads a version-1 scorecard for re-gating", () => {
		const v1 = {
			version: 1,
			generator: "witnessbox",
			suite: "old",
			server: "stdio: node s.mjs",
			ran_at: "2026-12-07T00:00:00.000Z",
			max_source_age_days: 90,
			baseline: { label: "B" },
			cases: [
				{
					id: "c",
					title: "C",
					task: "t",
					status: "FAIL",
					baseline_status: "PASS",
					calls: [],
					checks: [
						{
							id: "k",
							fact: "f",
							source: src,
							grader: "contains",
							source_age_days: 1,
							stale: false,
							product: { status: "fail", detail: "x" },
							baseline: { status: "pass", detail: "y" },
						},
					],
				},
			],
			stale_checks: [],
		};
		const card = upgradeScorecard(v1);
		expect(card.version).toBe(2);
		expect(card.totals["baseline"]).toMatchObject({ checks_passed: 1 });
		expect(evaluateGate(card).regressions).toEqual(["c/k"]);
		expect(() => upgradeScorecard({ version: 9, generator: "witnessbox" })).toThrow(/version 1 or 2/);
	});
});

describe("target config", () => {
	const dir = "/suite";
	it("parses every kind and resolves paths against the config directory", () => {
		expect(parseTarget({ name: "a", mcp: { stdio: { command: "node", args: ["s.mjs"] } } }, "w", dir)).toMatchObject({
			kind: "mcp",
			server: { kind: "stdio", cwd: dir },
		});
		expect(
			parseTarget(
				{ name: "b", http: { url: "https://x.test/ask", body: { q: "{{task}}" }, extract: "$.a" } },
				"w",
				dir,
			),
		).toMatchObject({ kind: "http", request: { method: "POST", headers: {} }, extract: "$.a" });
		expect(parseTarget({ name: "c", command: { argv: ["python3", "a.py"], cwd: "bin" } }, "w", dir)).toMatchObject({
			kind: "command",
			cwd: "/suite/bin",
		});
		expect(parseTarget({ name: "d", file: "answers.yaml" }, "w", dir)).toMatchObject({
			kind: "file",
			path: "/suite/answers.yaml",
		});
	});

	it("rejects ambiguous or unsafe target specs at load", () => {
		const bad = (raw: unknown, re: RegExp) => {
			expect(() => parseTarget(raw, "w", dir)).toThrow(SpecError);
			expect(() => parseTarget(raw, "w", dir)).toThrow(re);
		};
		bad({ name: "x", file: "a.yaml", command: { argv: ["a"] } }, /exactly one of/);
		bad({ name: "x" }, /exactly one of/);
		bad({ name: "x", http: { url: "https://x.test", method: "GET", body: {} } }, /cannot have a body/);
		bad({ name: "x", http: { url: "https://x.test", headers: { A: "{{task}}" } } }, /not allowed in headers/);
		bad({ name: "x", http: { url: "https://x.test", body: "key=${SECRET}" } }, /only allowed in url and headers/);
		bad({ name: "x", http: { url: "https://x.test/{{answer}}" } }, /unknown placeholder/);
		bad({ name: "x", http: { url: "https://x.test", extract: "$..a" } }, /JSONPath/);
		bad({ name: "x", command: { argv: [] } }, /non-empty list/);
		bad({ name: "x", command: { argv: ["{{task}}"] } }, /argv\[0\]/);
	});

	// Every place a header or env mapping can be written: the same values are good or bad in each.
	const places: Array<[string, (values: unknown) => unknown]> = [
		["http headers", (v) => ({ name: "x", http: { url: "https://x.test", headers: v } })],
		["command env", (v) => ({ name: "x", command: { argv: ["a"], env: v } })],
		["MCP stdio env", (v) => ({ name: "x", mcp: { stdio: { command: "a", env: v } } })],
		["MCP http headers", (v) => ({ name: "x", mcp: { http: { url: "https://x.test", headers: v } } })],
	];

	it.each(places)("refuses %s values that would not be sent as written", (_place, target) => {
		const bad = (value: unknown, re: RegExp) => {
			expect(() => parseTarget(target({ KEY: value }), "w", dir)).toThrow(SpecError);
			expect(() => parseTarget(target({ KEY: value }), "w", dir)).toThrow(re);
		};
		bad(null, /KEY is blank/);
		bad(["a", "b"], /KEY must be text/);
		bad({ a: 1 }, /KEY must be text/);
		bad(Number("12345678901234567890"), /KEY is too long/);
		expect(() => parseTarget(target(["a"]), "w", dir)).toThrow(/must be a mapping/);
	});

	it.each(places)("sends %s text, numbers and booleans as text", (_place, target) => {
		const parsed = JSON.stringify(parseTarget(target({ A: "t", B: 5, C: 1.5, D: true, E: "" }), "w", dir));
		expect(parsed).toContain('{"A":"t","B":"5","C":"1.5","D":"true","E":""}');
	});

	it("loads a targets suite, and the server/baseline shorthand as product + baseline", () => {
		const d = tmp("cfg");
		writeFileSync(join(d, "answers.yaml"), "label: L\nanswers: {}\n");
		writeFileSync(
			join(d, "witnessbox.yaml"),
			[
				"name: multi",
				"gate: bot",
				"targets:",
				"  - name: bot",
				"    http: { url: 'http://127.0.0.1:1/ask', body: { q: '{{task}}' } }",
				"  - name: rec",
				"    file: answers.yaml",
				"start:",
				"  - argv: [node, bot.mjs]",
				"    wait_for: http://127.0.0.1:1/health",
			].join("\n"),
		);
		const cfg = loadConfig(join(d, "witnessbox.yaml"));
		expect(cfg.targets.map((t) => t.name)).toEqual(["bot", "rec"]);
		expect(cfg.gate).toBe("bot");
		expect(cfg.start[0]).toMatchObject({ argv: ["node", "bot.mjs"], cwd: d });
		const legacy = loadConfig(join(LIBRARY, "witnessbox.yaml"));
		expect(legacy.targets.map((t) => [t.name, t.kind])).toEqual([
			["product", "mcp"],
			["baseline", "file"],
		]);
		writeFileSync(
			join(d, "witnessbox.yaml"),
			"server: { stdio: { command: node } }\ntargets: [{ name: a, file: x.yaml }]\n",
		);
		expect(() => loadConfig(join(d, "witnessbox.yaml"))).toThrow(/not both/);
		writeFileSync(join(d, "witnessbox.yaml"), "gate: zz\ntargets: [{ name: a, file: x.yaml }]\n");
		expect(() => loadConfig(join(d, "witnessbox.yaml"))).toThrow(/gate "zz"/);
	});

	it("createTarget loads and validates a file target's answers", () => {
		expect(() => createTarget({ name: "f", kind: "file", path: "/nope/answers.yaml" })).toThrow();
	});
});

describe("http_judge grader", () => {
	let server: PlainServer;
	beforeAll(async () => {
		server = await startPlainServer((req, res) => {
			if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, {});
			const b = JSON.parse(req.body) as { state: string; questions: { verdict: { instructions: string } } };
			const yes = /closed/i.test(b.state) && /closed/i.test(b.questions.verdict.instructions);
			json(res, 200, { answers: { verdict: { type: "noul", noul: yes ? 0.97 : 0.04 } } });
		});
	});
	afterAll(async () => {
		await server.close();
	});

	const spec = () => ({
		request: {
			url: `${server.url}/classify`,
			method: "POST",
			headers: { Authorization: "Bearer ${WB_JUDGE_TOKEN}" },
			body: { state: "{{answer}}", questions: { verdict: { type: "noul", instructions: "{{question}}" } } },
		},
		probability: "$.answers.verdict.noul",
	});
	const g = (expected?: boolean) =>
		check({
			type: "http_judge",
			question: "Does the answer say the branch is closed?",
			...(expected === false ? { expected } : {}),
		});

	it("passes above the threshold, honours expected: false, and is skipped when off", async () => {
		const judge = createHttpJudge(spec(), { WB_JUDGE_TOKEN: TOKEN });
		const closed = { kind: "baseline" as const, text: "The branch is closed on Christmas Day." };
		const open = { kind: "baseline" as const, text: "Open 10 to 6." };
		expect(await gradeCheck(g(), closed, { task: "t", httpJudge: judge })).toMatchObject({
			status: "pass",
			detail: "judge P(yes) = 0.97 at threshold 0.5, expected yes",
		});
		expect((await gradeCheck(g(), open, { task: "t", httpJudge: judge })).status).toBe("fail");
		expect((await gradeCheck(g(false), open, { task: "t", httpJudge: judge })).status).toBe("pass");
		expect((await gradeCheck(g(), closed, { task: "t" })).status).toBe("skipped");
		const sent = JSON.parse(server.seen.at(-1)?.body ?? "{}");
		expect(sent.questions.verdict.instructions).toBe("Does the answer say the branch is closed?");
	});

	it("is off unless requested, needs config, and blocks without its token", () => {
		expect(httpJudgeFromConfig(false, spec(), {})).toBeNull();
		expect(() => httpJudgeFromConfig(true, undefined, {})).toThrow(/http_judge section/);
		expect(() => httpJudgeFromConfig(true, spec(), {})).toThrow(BlockedError);
	});

	it("turns an unreadable classifier reply into a grader error, never a pass", async () => {
		const judge = createHttpJudge({ ...spec(), probability: "$.answers.nope" }, { WB_JUDGE_TOKEN: TOKEN });
		const r = await gradeCheck(g(), { kind: "baseline", text: "closed" }, { task: "t", httpJudge: judge });
		expect(r.status).toBe("error");
		expect(r.detail).toMatch(/not a probability/);
	});
});

describe("CLI with non-MCP targets", () => {
	it("--command runs any script as the product, task on stdin", async () => {
		const caseFile = join(tmp("cli-cmd"), "fee.json");
		writeFileSync(caseFile, JSON.stringify({ ...feeCase, vars: undefined }));
		const r = await capture(() => main(["run", caseFile, "--command", `node "${AGENT}"`, "--out", tmp("cli-cmd-out")]));
		expect(r.code).toBe(0);
		expect(r.out).toContain("**product** (command, gated)");
		expect(r.out).toContain("Checks passed | 2/2");
	});

	it("record refuses to save an empty answer and exits 1", async () => {
		const caseFile = join(tmp("rec-empty"), "fee.json");
		writeFileSync(caseFile, JSON.stringify({ ...feeCase, vars: undefined }));
		const answers = join(tmp("rec-empty-out"), "answers.yaml");
		const r = await capture(() => main(["record", caseFile, "--command", `node "${AGENT}" --empty`, "--out", answers]));
		expect(r.code).toBe(1);
		expect(r.out).toContain("not recorded: dvd-fee: empty answer");
		expect(readFileSync(answers, "utf8")).not.toContain("dvd-fee:");
	});

	it("--target filters a suite; probe refuses a suite without an MCP target", async () => {
		const r = await capture(() =>
			main(["run", LIBRARY, "--target", "baseline", "--out", tmp("cli-filter"), "--report-only"]),
		);
		expect(r.code).toBe(0);
		expect(r.out).toContain("- Target: **baseline** (file, gated)");
		const bad = await capture(() => main(["run", LIBRARY, "--target", "nope", "--out", tmp("cli-filter2")]));
		expect(bad.code).toBe(2);
		expect(bad.err).toContain('unknown target "nope"');
		const d = tmp("cli-probe");
		writeFileSync(join(d, "a.yaml"), "label: L\nanswers: {}\n");
		writeFileSync(join(d, "witnessbox.yaml"), "targets: [{ name: rec, file: a.yaml }]\n");
		const probe = await capture(() => main(["probe", d, "--out", tmp("cli-probe-out")]));
		expect(probe.code).toBe(2);
		expect(probe.err).toContain("MCP servers only");
	});
});

describe("http retries", () => {
	let server: PlainServer;
	/** Statuses to answer with, in order; once spent, every request gets the 200 answer. */
	let script: Array<{ status: number; headers?: Record<string, string> }> = [];
	let hang = false;
	beforeAll(async () => {
		server = await startPlainServer((_req, res) => {
			if (hang) return;
			const next = script.shift();
			if (next) return void res.writeHead(next.status, next.headers ?? {}).end("upstream said no");
			json(res, 200, { answer: "It is $1.00 per day, so $4.00." });
		});
	});
	afterAll(async () => {
		await server.close();
	});

	const waits: number[] = [];
	const sleep = async (ms: number) => void waits.push(ms);
	const target = (over: Partial<Extract<TargetSpec, { kind: "http" }>["request"]> = {}, fetchImpl?: typeof fetch) =>
		new HttpTarget(
			{
				name: "bot",
				kind: "http",
				request: { url: `${server.url}/ask`, method: "POST", headers: {}, body: { q: "{{task}}" }, ...over },
				extract: "$.answer",
			},
			fetchImpl,
			sleep,
		);
	const reset = (statuses: Array<{ status: number; headers?: Record<string, string> }> = []) => {
		script = [...statuses];
		hang = false;
		waits.length = 0;
		server.seen.length = 0;
	};

	it("returns the answer when a 503 is followed by a 200, and records the attempts", async () => {
		reset([{ status: 503 }]);
		const r = await target().runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ ok: true, text: "It is $1.00 per day, so $4.00." });
		expect(server.seen).toHaveLength(2);
		expect(waits).toEqual([500]);
		expect(r.outcomes[0]?.outcome.meta).toEqual({ http_status: 200, attempts: 2 });
	});

	it("gives up after the retries and says how many attempts it made", async () => {
		reset([{ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 }]);
		const r = await target().runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ ok: false });
		expect((r.subject as { failure: string }).failure).toMatch(/^HTTP 503: .*\(after 3 attempts\)$/);
		expect(server.seen).toHaveLength(3);
		expect(waits).toEqual([500, 1000]);
	});

	it.each([408, 425, 429, 502, 503, 504])("retries HTTP %i", async (status) => {
		reset([{ status }]);
		const r = await target().runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ ok: true });
		expect(server.seen).toHaveLength(2);
	});

	it.each([400, 404, 500, 501])("never retries HTTP %i", async (status) => {
		reset([{ status }]);
		const r = await target().runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ ok: false });
		expect(server.seen).toHaveLength(1);
		expect(waits).toEqual([]);
		expect((r.subject as { failure: string }).failure).not.toContain("attempts");
	});

	it("blocks on a 401 after exactly one request", async () => {
		reset([{ status: 401 }, { status: 401 }]);
		await expect(target().runCase(feeCase, { env: {} })).rejects.toThrow(BlockedError);
		expect(server.seen).toHaveLength(1);
		reset([{ status: 403 }]);
		await expect(target().runCase(feeCase, { env: {} })).rejects.toThrow(/rejected with HTTP 403/);
		expect(server.seen).toHaveLength(1);
	});

	it("honours Retry-After in seconds and caps it at 10 s", async () => {
		reset([{ status: 429, headers: { "Retry-After": "1" } }]);
		expect((await target().runCase(feeCase, { env: {} })).subject).toMatchObject({ ok: true });
		expect(waits).toEqual([1000]);
		reset([{ status: 429, headers: { "Retry-After": "3600" } }]);
		await target().runCase(feeCase, { env: {} });
		expect(waits).toEqual([10_000]);
	});

	it("computes the wait: backoff doubles, Retry-After seconds or date replaces it, nothing exceeds 10 s", () => {
		expect([0, 1, 2, 3].map((n) => retryDelayMs(n))).toEqual([500, 1000, 2000, 4000]);
		expect(retryDelayMs(10)).toBe(10_000);
		expect(retryDelayMs(0, "2")).toBe(2000);
		expect(retryDelayMs(0, " 0 ")).toBe(0);
		const now = Date.parse("2026-12-09T12:00:00Z");
		expect(retryDelayMs(0, "Wed, 09 Dec 2026 12:00:03 GMT", now)).toBe(3000);
		expect(retryDelayMs(0, "Wed, 09 Dec 2026 11:59:00 GMT", now)).toBe(0);
		expect(retryDelayMs(0, "Wed, 09 Dec 2026 13:00:00 GMT", now)).toBe(10_000);
		expect(retryDelayMs(1, "soon")).toBe(1000);
	});

	it("with retries 0 sends each request once, as before", async () => {
		reset([{ status: 503 }]);
		const r = await target().runCase(feeCase, { env: {}, retries: 0 });
		expect(r.subject).toMatchObject({ ok: false });
		expect((r.subject as { failure: string }).failure).toBe("HTTP 503: upstream said no");
		expect(server.seen).toHaveLength(1);
		expect(r.outcomes[0]?.outcome.meta).toEqual({ http_status: 503 });
		reset([{ status: 503 }, { status: 503 }]);
		await target().runCase(feeCase, { env: {}, retries: 1 });
		expect(server.seen).toHaveLength(2);
	});

	it("does not retry a request that hit its own timeout", async () => {
		reset();
		hang = true;
		const r = await target().runCase(feeCase, { env: {}, timeoutMs: 150 });
		expect(server.seen).toHaveLength(1);
		expect(waits).toEqual([]);
		expect(r.outcomes[0]?.outcome.protocolError?.message).toBe("request failed: request timed out");
		hang = false;
	});

	it("retries a dropped connection but not a request that timed out or a bad URL", async () => {
		let calls = 0;
		const reset_ = vi.fn(async () => {
			calls += 1;
			if (calls < 3)
				throw new TypeError("fetch failed", {
					cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
				});
			return new Response(JSON.stringify({ answer: "It is $1.00 per day, so $4.00." }), { status: 200 });
		});
		reset();
		const r = await target({}, reset_ as unknown as typeof fetch).runCase(feeCase, { env: {} });
		expect(r.subject).toMatchObject({ ok: true });
		expect(calls).toBe(3);
		expect(r.outcomes[0]?.outcome.meta).toMatchObject({ attempts: 3 });

		const net = (code: string) => new TypeError("fetch failed", { cause: { code } });
		for (const code of ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"])
			expect(isTransientTransportError(net(code))).toBe(true);
		expect(isTransientTransportError(new Error("socket hang up"))).toBe(true);
		expect(isTransientTransportError(net("ERR_INVALID_URL"))).toBe(false);
		expect(isTransientTransportError(new DOMException("timed out", "TimeoutError"))).toBe(false);
		expect(isTransientTransportError(new DOMException("aborted", "AbortError"))).toBe(false);
	});

	it("treats a response body that is cut off or stalls like no response, not as a case that could not run", async () => {
		let requests = 0;
		let mode: "cut" | "stall" | "stall-401" = "cut";
		const partial = await startPlainServer((_req, res) => {
			requests += 1;
			if (mode === "cut" && requests === 3) return json(res, 200, { answer: "It is $4.00." });
			res.writeHead(mode === "stall-401" ? 401 : 200, { "Content-Type": "application/json" });
			res.write('{"answer": "It is');
			if (mode === "cut") setTimeout(() => res.destroy(), 20);
		});
		try {
			reset();
			const t = target({ url: `${partial.url}/ask` });
			const cut = await t.runCase(feeCase, { env: {} });
			expect(cut.subject).toMatchObject({ ok: true, text: "It is $4.00." });
			expect(cut.outcomes[0]?.outcome.meta).toEqual({ http_status: 200, attempts: 3 });
			expect(waits).toEqual([500, 1000]);

			reset();
			requests = 0;
			mode = "stall";
			const stalled = await t.runCase(feeCase, { env: {}, timeoutMs: 300 });
			expect(stalled.error).toBeUndefined();
			expect(stalled.outcomes[0]?.outcome.protocolError?.message).toBe("request failed: request timed out");
			expect(stalled.subject).toMatchObject({ ok: false });
			expect(requests).toBe(1);

			// The status alone says the credential was rejected, so the run blocks without waiting for the body.
			requests = 0;
			mode = "stall-401";
			await expect(t.runCase(feeCase, { env: {}, timeoutMs: 2000 })).rejects.toThrow(/rejected with HTTP 401/);
			expect(requests).toBe(1);
		} finally {
			await partial.close();
		}
	});

	it("retries a real refused connection, then reports it with the attempt count", async () => {
		const gone = await startPlainServer((_req, res) => void res.end());
		const url = gone.url;
		await gone.close();
		reset();
		const t = new HttpTarget(
			{ name: "down", kind: "http", request: { url: `${url}/ask`, method: "POST", headers: {}, body: { q: "x" } } },
			undefined,
			sleep,
		);
		const r = await t.runCase(feeCase, { env: {} });
		expect(waits).toEqual([500, 1000]);
		expect(r.outcomes[0]?.outcome.protocolError?.message).toMatch(/^request failed: .*\(after 3 attempts\)$/);
	});

	it("the http_judge request gets the same retries", async () => {
		reset([{ status: 502 }]);
		const judge = createHttpJudge(
			{
				request: { url: `${server.url}/judge`, method: "POST", headers: {}, body: { a: "{{answer}}" } },
				probability: "$.p",
			},
			{},
			(async (url: string | URL | Request, init?: RequestInit) => {
				const res = await fetch(url, init);
				return res.status === 200 ? new Response(JSON.stringify({ p: 0.9 }), { status: 200 }) : res;
			}) as typeof fetch,
			{ sleep },
		);
		expect(await judge.ask({ task: "t", fact: "f", question: "q", answer: "a" })).toBe(0.9);
		expect(server.seen).toHaveLength(2);
		expect(waits).toEqual([500]);
	});

	it("shows a rescued retry in scorecard.json and in the markdown scorecard", async () => {
		reset([{ status: 503 }]);
		const outDir = tmp("retry-card");
		const card = await runSuite({
			suite: "s",
			cases: [feeCase, { ...feeCase, id: "second" }],
			targets: [target()],
			outDir,
			env: {},
			now: NOW,
		});
		expect(card.cases[0]?.status).toBe("PASS");
		expect(card.cases[0]?.targets["bot"]?.attempts).toBe(2);
		expect(card.cases[1]?.targets["bot"]).not.toHaveProperty("attempts");
		writeScorecard(card, outDir, (x) => x);
		const saved = JSON.parse(readFileSync(join(outDir, "scorecard.json"), "utf8")) as typeof card;
		expect(saved.cases[0]?.targets["bot"]?.attempts).toBe(2);
		expect(saved.cases[1]?.targets["bot"]).not.toHaveProperty("attempts");
		expect(renderMarkdown(card)).toContain("- bot: 1 case(s) answered only after a retry");
		reset();
		const clean = await runSuite({
			suite: "s",
			cases: [feeCase],
			targets: [target()],
			outDir: tmp("clean"),
			env: {},
			now: NOW,
		});
		expect(renderMarkdown(clean)).not.toContain("after a retry");
	});

	it("flows through the CLI: on by default, off with --retries 0 or retries: 0", async () => {
		const suite = tmp("retry-suite");
		const write = (retries?: number) => {
			writeFileSync(
				join(suite, "witnessbox.yaml"),
				`name: flaky\n${retries === undefined ? "" : `retries: ${retries}\n`}targets:\n  - name: product\n    http: { url: "${server.url}/ask", body: { q: "{{task}}" }, extract: "$.answer" }\n`,
			);
		};
		mkdirSync(join(suite, "cases"));
		writeFileSync(
			join(suite, "cases", "fee.json"),
			JSON.stringify({ ...feeCase, vars: undefined, checks: [feeCase.checks[0]] }),
		);
		write();
		reset([{ status: 503 }]);
		const ok = await capture(() => main(["run", suite, "--out", tmp("retry-cli-a")]));

		expect(ok.code).toBe(0);
		expect(ok.out).toContain("- product: 1 case(s) answered only after a retry");

		reset([{ status: 503 }]);
		const off = await capture(() => main(["run", suite, "--retries", "0", "--out", tmp("retry-cli-b")]));
		expect(off.code).toBe(1);
		expect(off.out).toContain("HTTP 503");
		expect(off.out).not.toContain("after a retry");

		write(0);
		reset([{ status: 503 }]);
		expect((await capture(() => main(["run", suite, "--out", tmp("retry-cli-c")]))).code).toBe(1);
		expect(loadConfig(join(suite, "witnessbox.yaml")).retries).toBe(0);
		write(-1);
		expect(() => loadConfig(join(suite, "witnessbox.yaml"))).toThrow(/retries/);
		write();
		const bad = await capture(() => main(["run", suite, "--retries", "1.5", "--out", tmp("retry-cli-d")]));
		expect(bad.code).toBe(2);
		expect(bad.err).toContain("--retries");
	});
});

describe("concurrency", () => {
	const DELAY_MS = 100;
	const idsOf = (n: number) => Array.from({ length: n }, (_, i) => `c${i + 1}`);
	const cases = (n: number): CaseSpec[] =>
		idsOf(n).map((id) => ({
			...feeCase,
			id,
			title: id,
			checks: [feeCase.checks[0] as CheckSpec],
		}));

	/** A target that answers after DELAY_MS. `blockOn` throws BlockedError for those case ids. Logs start order. */
	const fake = (
		name: string,
		log: string[] = [],
		blockOn: string[] = [],
		delays: Record<string, number> = {},
	): Target => ({
		spec: { name, kind: "file", path: "unused" },
		name,
		kind: "file",
		info: () => ({ name, kind: "file", description: `fake ${name}` }),
		envNames: () => [],
		async runCase(c) {
			log.push(`${name}:${c.id}`);
			await new Promise((resolve) => setTimeout(resolve, delays[c.id] ?? DELAY_MS));
			if (blockOn.includes(c.id)) throw new BlockedError(`${name} rejected ${c.id}`);
			const outcome = requestOutcome({
				tool: `fake ${name}`,
				args: {},
				rawText: "",
				rawJson: null,
				elapsedMs: 1,
				view: { text: `${name} says $4.00 for ${c.id}`, json: null },
			});
			return { outcomes: [{ id: "answer", outcome }], subject: answerSubject(outcome) };
		},
	});

	const run = async (n: number, concurrency: number, targets: Target[], outDir = tmp("conc")) => {
		const started = Date.now();
		const progress: string[] = [];
		const card = await runSuite({
			suite: "s",
			cases: cases(n),
			targets,
			outDir,
			env: {},
			now: NOW,
			concurrency,
			onCase: (c) => void progress.push(c.id),
		});
		return { card, outDir, progress, ms: Date.now() - started };
	};

	const shape = (outDir: string, card: Awaited<ReturnType<typeof run>>["card"]) => ({
		cases: JSON.stringify(card.cases, (k, v) => (k === "elapsed_ms" ? undefined : v)),
		files: readdirSync(join(outDir, "responses")),
		transcript: readFileSync(join(outDir, "transcript.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => {
				const { ts: _ts, ...row } = JSON.parse(l) as Record<string, unknown>;
				return row;
			}),
	});

	it("runs cases in parallel, with the same scorecard, transcript order and filenames as a serial run", async () => {
		const targets = () => [fake("product"), fake("other")];
		const serial = await run(6, 1, targets());
		const parallel = await run(6, 3, targets());
		// 6 cases x 2 targets x 100 ms: serial takes 1200 ms, three at a time about 400 ms.
		expect(serial.ms).toBeGreaterThanOrEqual(1100);
		expect(parallel.ms).toBeLessThan(serial.ms * 0.6);
		expect(shape(parallel.outDir, parallel.card)).toEqual(shape(serial.outDir, serial.card));
		expect(parallel.card.cases.map((c) => c.id)).toEqual(idsOf(6));
		expect(parallel.progress).toEqual(idsOf(6));
		const files = shape(parallel.outDir, parallel.card).files;
		expect(files.slice(0, 4)).toEqual([
			"0001-product-c1-answer.json",
			"0002-other-c1-answer.json",
			"0003-product-c2-answer.json",
			"0004-other-c2-answer.json",
		]);
	});

	it("with one target, 6 cases of 100 ms take at least 600 ms serially and under 400 ms three at a time", async () => {
		const serial = await run(6, 1, [fake("product")]);
		expect(serial.ms).toBeGreaterThanOrEqual(600);
		const parallel = await run(6, 3, [fake("product")]);
		expect(parallel.ms).toBeLessThan(400);
		expect(shape(parallel.outDir, parallel.card)).toEqual(shape(serial.outDir, serial.card));
	});

	it("keeps the targets of one case in order, and never has more cases in flight than asked", async () => {
		const log: string[] = [];
		await run(6, 2, [fake("a", log), fake("b", log)]);
		for (const id of idsOf(6)) expect(log.indexOf(`a:${id}`)).toBeLessThan(log.indexOf(`b:${id}`));
		// The first two cases start together; the third waits for a slot.
		expect(log.slice(0, 2)).toEqual(["a:c1", "a:c2"]);
		expect(log.indexOf("a:c3")).toBeGreaterThanOrEqual(4);
	});

	it("still ends the run as BLOCKED, with no unhandled rejection, when targets are blocked on several cases", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => void unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const log: string[] = [];
			await expect(run(8, 4, [fake("product", log, ["c3", "c4", "c5"])])).rejects.toThrow(BlockedError);
			// A blocked run starts nothing new: the cases that were still queued never reach the target.
			expect(log).not.toContain("product:c8");
			// c1 is slow and c2 and c3 are rejected while the loop is still waiting on c1: they must not surface as
			// unhandled rejections before it gets to them.
			unhandled.length = 0;
			await expect(run(4, 4, [fake("product", [], ["c2", "c3"], { c1: 300, c2: 20, c3: 20, c4: 20 })])).rejects.toThrow(
				/product rejected c2/,
			);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("exits 3 through the CLI when a credential is rejected at concurrency above 1", async () => {
		const server = await startPlainServer((_req, res) => json(res, 401, { error: "no" }));
		try {
			const suite = tmp("conc-blocked");
			mkdirSync(join(suite, "cases"));
			for (const id of idsOf(4))
				writeFileSync(join(suite, "cases", `${id}.json`), JSON.stringify({ ...feeCase, id, vars: undefined }));
			writeFileSync(
				join(suite, "witnessbox.yaml"),
				`name: blocked\ntargets:\n  - name: product\n    http: { url: "${server.url}/ask", body: { q: "{{task}}" } }\n`,
			);
			const r = await capture(() => main(["run", suite, "--concurrency", "4", "--out", tmp("conc-blocked-out")]));
			expect(r.code).toBe(3);
			expect(r.err).toContain("rejected with HTTP 401");
		} finally {
			await server.close();
		}
	});

	it("takes --concurrency and concurrency: only as a whole number of 1 or more", async () => {
		const suite = tmp("conc-cfg");
		mkdirSync(join(suite, "cases"));
		writeFileSync(join(suite, "cases", "fee.json"), JSON.stringify({ ...feeCase, vars: undefined }));
		const write = (extra: string) =>
			writeFileSync(
				join(suite, "witnessbox.yaml"),
				`name: c\n${extra}targets:\n  - name: product\n    command: { argv: [node, "${AGENT}", "{{task}}"] }\n`,
			);
		write("concurrency: 3\n");
		expect(loadConfig(join(suite, "witnessbox.yaml")).concurrency).toBe(3);
		expect((await capture(() => main(["run", suite, "--out", tmp("conc-cfg-a")]))).code).toBe(0);
		expect((await capture(() => main(["run", suite, "--concurrency", "2", "--out", tmp("conc-cfg-b")]))).code).toBe(0);
		for (const bad of ["0", "-1", "1.5", "many"]) {
			const r = await capture(() => main(["run", suite, "--concurrency", bad, "--out", tmp("conc-cfg-c")]));
			expect(r.code).toBe(2);
			expect(r.err).toContain("--concurrency");
		}
		write("concurrency: 0\n");
		expect(() => loadConfig(join(suite, "witnessbox.yaml"))).toThrow(/concurrency/);
	});
});

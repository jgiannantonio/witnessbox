/**
 * End-to-end: the real example stdio server, a real Streamable HTTP server, and the CLI entry.
 * Everything runs locally; no network beyond 127.0.0.1 and no paid API.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadBaseline, loadCases, loadConfig } from "../src/case.js";
import { main } from "../src/cli.js";
import { BlockedError, McpSession } from "../src/client.js";
import { evaluateGate } from "../src/gate.js";
import { runProbes } from "../src/probes.js";
import { runSuite } from "../src/runner.js";
import { renderMarkdown, type Scorecard } from "../src/scorecard.js";
import type { CaseSpec } from "../src/types.js";
import { startHttpServer, type TestHttpServer } from "./helpers/http-server.js";

const EXAMPLE = resolve(__dirname, "../examples/library-hours");
const NOW = new Date("2026-12-07T12:00:00Z");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `wb-${p}-`));

function readTree(dir: string): string {
	let all = "";
	for (const name of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, name.name);
		all += name.isDirectory() ? readTree(p) : readFileSync(p, "utf8");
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

describe("example suite at concurrency 4", () => {
	it("gives the same verdict, scorecard and response files as concurrency 1, one server per in-flight case", async () => {
		const cfg = loadConfig(join(EXAMPLE, "witnessbox.yaml"));
		const go = async (concurrency: number) => {
			const outDir = tmp(`conc${concurrency}`);
			const card = await runSuite({
				suite: cfg.name,
				cases: loadCases(cfg.cases),
				server: cfg.server as NonNullable<typeof cfg.server>,
				outDir,
				baseline: loadBaseline(cfg.baseline as string),
				now: NOW,
				concurrency,
			});
			const cases = JSON.stringify(card.cases, (k, v) => (k === "elapsed_ms" ? undefined : v));
			return { cases, files: readdirSync(join(outDir, "responses")), totals: card.totals };
		};
		const one = await go(1);
		const four = await go(4);
		expect(four).toEqual(one);
		expect(four.totals.product).toMatchObject({ cases_passed: 2, cases_total: 3 });
	});
});

describe("example suite over stdio", () => {
	let card: Scorecard;
	let outDir: string;

	beforeAll(async () => {
		const cfg = loadConfig(join(EXAMPLE, "witnessbox.yaml"));
		outDir = tmp("run");
		card = await runSuite({
			suite: cfg.name,
			cases: loadCases(cfg.cases),
			server: cfg.server as NonNullable<typeof cfg.server>,
			outDir,
			baseline: loadBaseline(cfg.baseline as string),
			now: NOW,
		});
	});

	it("scores the product and catches the deliberate defect", () => {
		expect(card.totals.product).toMatchObject({
			checks_total: 8,
			checks_passed: 7,
			checks_failed: 1,
			cases_passed: 2,
			cases_total: 3,
		});
		const central = card.cases.find((c) => c.id === "central-saturday");
		expect(central?.status).toBe("FAIL");
		const close = central?.checks.find((c) => c.id === "closes-6pm");
		expect(close?.results["product"]?.status).toBe("fail");
		expect(close?.results["product"]?.detail).toContain("17:00");
	});

	it("scores the baseline with the same checks, path checks n/a", () => {
		expect(card.totals.baseline).toMatchObject({
			checks_total: 8,
			checks_passed: 3,
			checks_failed: 2,
			checks_skipped: 3,
		});
		expect(card.cases.find((c) => c.id === "westside-christmas")?.targets["baseline"]?.status).toBe("FAIL");
	});

	it("saves a transcript row and a response file for every call", () => {
		const rows = readFileSync(join(outDir, "transcript.jsonl"), "utf8").trim().split("\n");
		expect(rows).toHaveLength(3);
		for (const c of card.cases)
			for (const call of c.targets["product"]?.calls ?? [])
				expect(existsSync(join(outDir, call.response_file as string))).toBe(true);
	});

	it("gates FAIL, then PASS with the known-failures list", () => {
		expect(evaluateGate(card).verdict).toBe("FAIL");
		expect(evaluateGate(card, { knownFailures: [{ key: "central-saturday/closes-6pm", reason: "r" }] }).verdict).toBe(
			"PASS",
		);
		expect(renderMarkdown(card)).toContain("| closes-6pm |");
	});

	it("flags stale sources against the run date", async () => {
		const cases = loadCases([join(EXAMPLE, "cases")]);
		const stale = await runSuite({
			suite: "s",
			cases: cases.slice(0, 1),
			server: { kind: "stdio", command: "node", args: ["server.mjs"], cwd: EXAMPLE },
			outDir: tmp("stale"),
			now: new Date("2027-12-07T00:00:00Z"),
			maxSourceAgeDays: 90,
		});
		expect(stale.stale_checks).toHaveLength(3);
		expect(renderMarkdown(stale)).toContain("## Stale sources");
	});

	it("reports a case that cannot connect as ERROR, not as a pass", async () => {
		const cases = loadCases([join(EXAMPLE, "cases")]).slice(0, 1);
		const broken = await runSuite({
			suite: "s",
			cases,
			server: { kind: "stdio", command: "node", args: ["does-not-exist.mjs"], cwd: EXAMPLE },
			outDir: tmp("broken"),
			now: NOW,
			timeoutMs: 5000,
		});
		expect(broken.cases[0]?.status).toBe("ERROR");
		expect(evaluateGate(broken).verdict).toBe("ERROR");
	});
});

describe("probes against the example server", () => {
	it("finds the undeclared requirement and stays within the size budget", async () => {
		const server = { kind: "stdio" as const, command: "node", args: ["server.mjs"], cwd: EXAMPLE };
		const report = await runProbes(() => McpSession.open(server), "example", { maxBytes: 4000 });
		expect(report.tools_list).toMatchObject({ tool_count: 4, status: "pass" });
		const verdicts = Object.fromEntries(report.empty_args.results.map((r) => [r.tool, r.verdict]));
		expect(verdicts).toEqual({
			list_branches: "accepted",
			get_branch_hours: "actionable",
			get_late_fee: "actionable",
			renew_loan: "unactionable",
		});
		expect(report.status).toBe("fail");
		expect(report.failures).toHaveLength(1);
	});

	it("skips tools by name and counts them honestly", async () => {
		const server = { kind: "stdio" as const, command: "node", args: ["server.mjs"], cwd: EXAMPLE };
		const report = await runProbes(() => McpSession.open(server), "example", { skip: ["renew_loan"] });
		expect(report.status).toBe("pass");
		expect(report.empty_args).toMatchObject({ visible: 4, probed: 3 });
	});
});

describe("Streamable HTTP with a bearer token from the environment", () => {
	const TOKEN = "test-token-abcdef123456";
	let http: TestHttpServer;
	const httpCase: CaseSpec = {
		id: "answer",
		title: "Answer",
		task: "What is the answer?",
		calls: [
			{ id: "a", tool: "get_answer", args: {} },
			{ id: "auth", tool: "echo_auth", args: {} },
		],
		checks: [
			{
				id: "is-42",
				fact: "The answer is 42.",
				source: { url: "https://example.org/answer", as_of: "2026-12-01" },
				grader: { type: "json_path", call: "a", path: "$.answer", equals: 42 },
			},
		],
	};

	beforeAll(async () => {
		http = await startHttpServer(TOKEN);
	});
	afterAll(async () => {
		await http.close();
	});

	it("runs a case and never writes the token", async () => {
		const outDir = tmp("http");
		const card = await runSuite({
			suite: "http",
			cases: [httpCase],
			server: { kind: "http", url: http.url, bearerEnv: "WB_TEST_TOKEN" },
			outDir,
			env: { WB_TEST_TOKEN: TOKEN },
			now: NOW,
		});
		expect(card.cases[0]?.status).toBe("PASS");
		const everything = readTree(outDir);
		expect(everything).toContain("you sent Bearer test…");
		expect(everything).not.toContain(TOKEN);
	});

	it("is BLOCKED without the token, and rejected with a wrong one", async () => {
		await expect(
			McpSession.open({ kind: "http", url: http.url, bearerEnv: "WB_MISSING" }, { env: {} }),
		).rejects.toThrow(BlockedError);
		await expect(
			McpSession.open(
				{ kind: "http", url: http.url, bearerEnv: "WB_TEST_TOKEN" },
				{ env: { WB_TEST_TOKEN: "wrong-token" } },
			),
		).rejects.toThrow(BlockedError);
	});

	it("is BLOCKED when the server accepts initialize but rejects the credential on a later request", async () => {
		process.env["WB_TEST_TOKEN"] = TOKEN;
		const suite = tmp("late-401");
		mkdirSync(join(suite, "cases"), { recursive: true });
		writeFileSync(
			join(suite, "witnessbox.yaml"),
			`name: late\ntargets:\n  - name: product\n    mcp: { http: { url: "${http.url}", bearer_env: WB_TEST_TOKEN } }\n`,
		);
		writeFileSync(join(suite, "cases", "answer.json"), JSON.stringify(httpCase));
		const flags = ["--url", http.url, "--bearer-env", "WB_TEST_TOKEN"];
		try {
			for (const status of [401, 403]) {
				// The first call is answered, then the credential stops working.
				http.rejectMethod({ method: "tools/call echo_auth", status });
				const run = await capture(() => main(["run", suite, "--out", tmp("late-run")]));
				expect(run.code).toBe(3);
				expect(run.err).toContain(`BLOCKED: tools/call echo_auth was rejected with HTTP ${status}`);
				expect(run.err).not.toContain(TOKEN);
				const probe = await capture(() => main(["probe", ...flags, "--out", tmp("late-probe")]));
				expect(probe.code).toBe(3);
			}
			http.rejectMethod({ method: "tools/list", status: 401 });
			const list = await capture(() => main(["call", ...flags, "--transcript", tmp("late-list"), "--list"]));
			expect(list.code).toBe(3);
			expect(list.err).toContain("BLOCKED: tools/list was rejected with HTTP 401");

			// Any other status is still the product failing, and is graded.
			http.rejectMethod({ method: "tools/call", status: 500 });
			expect((await capture(() => main(["run", suite, "--out", tmp("late-500")]))).code).toBe(1);
		} finally {
			http.rejectMethod(null);
			delete process.env["WB_TEST_TOKEN"];
		}
	});

	it("reports a thrown handler as a crash in the probe", async () => {
		const report = await runProbes(
			() =>
				McpSession.open({ kind: "http", url: http.url, bearerEnv: "WB_TEST_TOKEN" }, { env: { WB_TEST_TOKEN: TOKEN } }),
			"http",
		);
		const explode = report.empty_args.results.find((r) => r.tool === "explode");
		expect(explode?.verdict).toBe("crash");
	});

	it("CLI call resumes one MCP session across invocations", async () => {
		process.env["WB_TEST_TOKEN"] = TOKEN;
		const dir = tmp("call");
		const before = http.initializeCount();
		const common = ["call", "--url", http.url, "--bearer-env", "WB_TEST_TOKEN", "--transcript", dir, "--session", "s1"];
		const list = await capture(() => main([...common, "--list"]));
		expect(list.code).toBe(0);
		expect(list.out).toContain("get_answer");
		const call = await capture(() => main([...common, "get_answer", "{}"]));
		expect(call.code).toBe(0);
		expect(call.out).toContain("The answer is 42.");
		const auth = await capture(() => main([...common, "echo_auth"]));
		expect(auth.out).not.toContain(TOKEN);
		expect(http.initializeCount() - before).toBe(1);
		expect(readTree(dir)).not.toContain(TOKEN);
		expect(readFileSync(join(dir, "transcript.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
		const blocked = await capture(() =>
			main(["call", "--url", http.url, "--bearer-env", "WB_NOT_SET_ANYWHERE", "--transcript", dir, "--list"]),
		);
		expect(blocked.code).toBe(3);
		delete process.env["WB_TEST_TOKEN"];
	});
});

describe("CLI", () => {
	it("run exits 1 on the example's failing check and writes a scorecard", async () => {
		const out = tmp("cli");
		const r = await capture(() => main(["run", EXAMPLE, "--out", out]));
		expect(r.code).toBe(1);
		expect(r.out).toContain("**Gate: FAIL**");
		expect(existsSync(join(out, "scorecard.json"))).toBe(true);
		expect(existsSync(join(out, "scorecard.md"))).toBe(true);
		const gate = await capture(() =>
			main(["gate", join(out, "scorecard.json"), "--known-failures", join(EXAMPLE, "known-failures.yaml")]),
		);
		expect(gate.code).toBe(0);
		expect(gate.out).toMatch(/^GATE PASS/);
	});

	it("run --html writes scorecard.html whose response links resolve in the run directory", async () => {
		const out = tmp("html");
		const r = await capture(() => main(["run", EXAMPLE, "--out", out, "--html"]));
		expect(r.code).toBe(1);
		expect(r.out).toContain(`HTML: ${join(out, "scorecard.html")}`);
		const html = readFileSync(join(out, "scorecard.html"), "utf8");
		expect(html).toContain("<strong>Gate: FAIL</strong>");
		const links = [...html.matchAll(/href="(responses\/[^"]+)"/g)].map((m) => decodeURIComponent(m[1] as string));
		expect(links.length).toBeGreaterThan(0);
		for (const l of links) expect(existsSync(join(out, l))).toBe(true);
		const plain = tmp("nohtml");
		await capture(() => main(["run", EXAMPLE, "--out", plain]));
		expect(existsSync(join(plain, "scorecard.html"))).toBe(false);
	});

	it("rejects a blank, non-decimal or out-of-range --min-pass-rate instead of gating at 0", async () => {
		const out = tmp("rate");
		expect((await capture(() => main(["run", EXAMPLE, "--out", out]))).code).toBe(1);
		const card = join(out, "scorecard.json");
		// Before: "" and " " read as 0, which passed this failing run; 80 and -1 were accepted by gate.
		for (const [raw, message] of [
			["", /--min-pass-rate needs a number, got ""/],
			[" ", /--min-pass-rate needs a number/],
			["0x1", /--min-pass-rate needs a number/],
			["80", /between 0 and 1 \(a fraction: 0\.8 for 80%\), got 80/],
			["-1", /between 0 and 1/],
		] as const) {
			const gate = await capture(() => main(["gate", card, `--min-pass-rate=${raw}`]));
			expect(gate.code, `gate --min-pass-rate=${JSON.stringify(raw)}`).toBe(2);
			expect(gate.out).toBe("");
			expect(gate.err).toMatch(message);
		}
		const ok = await capture(() => main(["gate", card, "--min-pass-rate", " 0.8 "]));
		expect(ok.code).toBe(0);
		expect(ok.out).toMatch(/^GATE PASS pass_rate=87\.5%/);
		expect((await capture(() => main(["gate", card, "--min-pass-rate", "0.9"]))).code).toBe(1);
		const runOut = join(tmp("rate-run"), "run");
		const run = await capture(() => main(["run", EXAMPLE, "--out", runOut, "--min-pass-rate="]));
		expect(run.code).toBe(2);
		expect(run.err).toMatch(/--min-pass-rate needs a number/);
		expect(existsSync(runOut)).toBe(false);
		const timeout = await capture(() => main(["run", EXAMPLE, "--out", runOut, "--timeout", ""]));
		expect(timeout.code).toBe(2);
		expect(timeout.err).toMatch(/--timeout needs a number/);
	});

	it("run exits 0 with the known-failures list or --report-only", async () => {
		const known = await capture(() =>
			main(["run", EXAMPLE, "--out", tmp("cli2"), "--known-failures", join(EXAMPLE, "known-failures.yaml")]),
		);
		expect(known.code).toBe(0);
		const reportOnly = await capture(() => main(["run", EXAMPLE, "--out", tmp("cli3"), "--report-only", "--json"]));
		expect(reportOnly.code).toBe(0);
		expect(JSON.parse(reportOnly.out).generator).toBe("witnessbox");
	});

	it("run takes case files plus --stdio without a config", async () => {
		const r = await capture(() =>
			main([
				"run",
				join(EXAMPLE, "cases", "dvd-late-fee.yaml"),
				"--stdio",
				`node "${join(EXAMPLE, "server.mjs")}"`,
				"--out",
				tmp("cli4"),
			]),
		);
		expect(r.code).toBe(0);
		expect(r.out).toContain("Checks passed | 2/2");
	});

	it("probe exits 1 on the example's unactionable error", async () => {
		const r = await capture(() => main(["probe", EXAMPLE, "--out", tmp("probe")]));
		expect(r.code).toBe(1);
		expect(r.out).toContain("renew_loan | ❌ unactionable");
	});

	it("validate exits 2 when a known failure names no check in the suite", async () => {
		const dir = tmp("known");
		cpSync(EXAMPLE, dir, { recursive: true });
		const config = join(dir, "witnessbox.yaml");
		const list = join(dir, "known-failures.yaml");
		writeFileSync(config, `${readFileSync(config, "utf8")}\nknown_failures: known-failures.yaml\n`);
		const good = "known_failures:\n  - { key: central-saturday/closes-6pm, reason: accepted }\n";
		writeFileSync(list, good);
		expect((await capture(() => main(["validate", dir]))).code).toBe(0);

		writeFileSync(
			list,
			`${good}  - { key: central-saturday/close-6pm, reason: typo }\n  - { key: closed-branch/hours, reason: case removed }\n`,
		);
		const r = await capture(() => main(["validate", dir]));
		expect(r.code).toBe(2);
		expect(r.out).toBe("");
		expect(r.err).toContain(`${list}: 2 known failure(s) name no check in the suite`);
		expect(r.err).toContain("  central-saturday/close-6pm; did you mean `central-saturday/closes-6pm`?\n");
		expect(r.err).toMatch(/^ {2}closed-branch\/hours$/m);

		// Some of the suite's cases: an entry for a case that was left out is not a mistake.
		writeFileSync(list, good);
		const some = await capture(() => main(["validate", dir, join(dir, "cases", "dvd-late-fee.yaml")]));
		expect(some.code).toBe(0);
	});

	it("validate, help and usage errors", async () => {
		expect((await capture(() => main(["validate", EXAMPLE]))).out).toContain("OK: 3 case(s), 8 check(s)");
		expect((await capture(() => main(["--help"]))).out).toContain("Usage:");
		const bad = await capture(() => main(["nope"]));
		expect(bad.code).toBe(2);
		const noServer = await capture(() => main(["run", join(EXAMPLE, "cases")]));
		expect(noServer.code).toBe(2);
		expect(noServer.err).toContain("no server");
	});
});

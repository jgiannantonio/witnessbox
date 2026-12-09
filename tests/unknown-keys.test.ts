/**
 * Unknown keys in suite files are an error: a misspelled key is silently ignored by a parser, and a
 * run that ignores `gat:` or `timeot_ms:` can pass without checking what the author meant.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	GRADER_OPTION_KEYS,
	GRADER_TYPES,
	loadConfig,
	parseBaseline,
	parseCase,
	parseGrader,
	parseKnownFailures,
	SpecError,
} from "../src/case.js";
import { main } from "../src/cli.js";
import { guard, KeyReport, suggestKey, type UnknownKey, UnknownKeysError } from "../src/keys.js";
import type { Scorecard } from "../src/scorecard.js";
import { json, type PlainServer, startPlainServer } from "./helpers/plain-http.js";

const EXAMPLES = resolve(__dirname, "../examples");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `wb-keys-${p}-`));

/** What a strict parse reports, as `[path, suggestion]` pairs in order. */
function unknownOf(fn: () => unknown): Array<[string, string | undefined]> {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(UnknownKeysError);
		expect(err).toBeInstanceOf(SpecError);
		return (err as UnknownKeysError).unknown.map((u: UnknownKey) => [u.path, u.suggestion]);
	}
	throw new Error("expected the parse to report unknown keys");
}

function first<T>(items: T[]): T {
	const item = items[0];
	if (item === undefined) throw new Error("expected a first item");
	return item;
}

const validChecks = (c: Record<string, unknown>) => c["checks"] as Array<Record<string, unknown>>;

const validCase = () => ({
	id: "c1",
	title: "A case",
	task: "Do the thing",
	calls: [{ id: "a", tool: "t", args: { x: 1 } }],
	checks: [
		{
			id: "k1",
			fact: "the fact",
			source: { url: "https://example.org/x", as_of: "2026-12-01" },
			grader: { type: "contains", value: "x" } as Record<string, unknown>,
		},
	],
});

describe("suggestKey", () => {
	const allowed = ["timeout_ms", "gate", "known_failures"];

	it("suggests the allowed key within edit distance 2, closest first", () => {
		expect(suggestKey("timeot_ms", allowed)).toBe("timeout_ms");
		expect(suggestKey("gat", allowed)).toBe("gate");
		expect(suggestKey("known_failure", allowed)).toBe("known_failures");
		expect(suggestKey("tiemout_ms", allowed)).toBe("timeout_ms"); // a transposition is distance 2
		expect(suggestKey("Gate", allowed)).toBe("gate");
	});

	it("suggests nothing beyond distance 2, or for a key that is a rewrite of a tiny one", () => {
		expect(suggestKey("timeout_secs", allowed)).toBeUndefined();
		expect(suggestKey("x", ["id"])).toBeUndefined();
	});
});

describe("guard", () => {
	it("records keys outside the allowed list and throws if the parser itself reads one", () => {
		const keys = new KeyReport();
		const view = guard({ a: 1, b: 2 }, ["a"], "where", keys);
		expect(keys.found.map((u) => u.path)).toEqual(["where.b"]);
		expect(view["a"]).toBe(1);
		expect(() => view["b"]).toThrow(/witnessbox bug: where reads "b"/);
		expect(() => "b" in view).toThrow(/witnessbox bug/);
	});
});

describe("case files", () => {
	it("reports an unknown key at each level: case, call, check, source", () => {
		const c = validCase() as Record<string, unknown>;
		c["titel"] = "typo";
		const check = first(validChecks(c));
		first(c["calls"] as Array<Record<string, unknown>>)["argz"] = {};
		check["facts"] = "typo";
		(check["source"] as Record<string, unknown>)["as_off"] = "x";
		expect(unknownOf(() => parseCase(c, "f.yaml"))).toEqual([
			["titel", "title"],
			["calls[0].argz", "args"],
			["checks[0].facts", "fact"],
			["checks[0].source.as_off", "as_of"],
		]);
	});

	it("names the file in each message", () => {
		const c = { ...validCase(), titel: "typo" };
		expect(() => parseCase(c, "cases/c1.yaml")).toThrow(/cases\/c1\.yaml: titel: unknown key; did you mean `title`\?/);
	});

	it("reports an unknown key together with the hard error it causes", () => {
		const { title: _t, ...rest } = validCase();
		const err = (() => {
			try {
				parseCase({ ...rest, titel: "typo" }, "f.yaml");
			} catch (e) {
				return e as Error;
			}
		})();
		expect(err).toBeInstanceOf(UnknownKeysError);
		expect(err?.message).toContain("did you mean `title`?");
		expect(err?.message).toContain('"title" is required');
	});
});

/** One spec per grader, using every option the type reads. */
const FULL_GRADERS: Record<string, unknown>[] = [
	{ type: "contains", value: "x", case_sensitive: true, call: "a" },
	{ type: "not_contains", value: "x", case_sensitive: false, call: "a" },
	{ type: "regex", pattern: "a+", flags: "i", call: "a" },
	{ type: "json_path", path: "$.a", equals: 1, match: "all", call: "a" },
	{ type: "json_path", path: "$.a", one_of: [1, 2], call: "a" },
	{ type: "json_path", path: "$.a", matches: "a+", call: "a" },
	{ type: "json_path", path: "$.a", exists: true, call: "a" },
	{ type: "numeric", expected: 1, tolerance: 0.1, tolerance_pct: 1, pattern: "\\d+", call: "a" },
	{ type: "numeric", expected: 1, path: "$.a", call: "a" },
	{ type: "tool_ok", call: "a" },
	{ type: "probability", path: "$.p", expected: true, threshold: 0.5, call: "a" },
	{ type: "llm_judge", rubric: "is it right", call: "a" },
	{ type: "http_judge", question: "is it right", expected: true, threshold: 0.5, call: "a" },
];

describe("graders", () => {
	it("accepts every option each grader type reads, and the table covers them all", () => {
		for (const g of FULL_GRADERS) expect(() => parseGrader(g, "g")).not.toThrow();
		for (const type of GRADER_TYPES) {
			const used = new Set(FULL_GRADERS.filter((g) => g["type"] === type).flatMap((g) => Object.keys(g)));
			expect([...used].sort()).toEqual(["call", "type", ...GRADER_OPTION_KEYS[type]].sort());
		}
	});

	it("rejects a stray key on every grader type, with no suggestion when nothing is close", () => {
		for (const g of FULL_GRADERS)
			expect(
				unknownOf(() => parseGrader({ ...g, zzzzzz: 1 }, "g")),
				String(g["type"]),
			).toEqual([["g.zzzzzz", undefined]]);
	});

	it("suggests the intended option, and treats another type's option as unknown", () => {
		const c = validCase();
		first(c.checks).grader = { type: "contains", value: "x", case_sensitve: true };
		expect(unknownOf(() => parseCase(c, "f.yaml"))).toEqual([["checks[0].grader.case_sensitve", "case_sensitive"]]);
		expect(unknownOf(() => parseGrader({ type: "regex", pattern: "a", value: "a" }, "g"))).toEqual([
			["g.value", undefined],
		]);
		expect(unknownOf(() => parseGrader({ type: "contains", value: "a", threshold: 0.5 }, "g"))).toEqual([
			["g.threshold", undefined],
		]);
	});

	it("still reports an unknown grader type as that error", () => {
		expect(() => parseGrader({ type: "nope", value: "x" }, "g")).toThrow(/unknown grader type "nope"/);
	});
});

const CLEAN_CONFIG = `
name: kitchen-sink
cases: cases
known_failures: known.yaml
max_source_age_days: 30
retries: 1
concurrency: 2
allow_unknown_keys: false
gate: product
probe: { skip: [a], max_bytes: 100, max_tokens: 50 }
redact_env: [SECRET]
http_judge: { url: "http://127.0.0.1:1/j", method: POST, headers: { A: b }, body: { q: "{{question}}" }, timeout_ms: 5, probability: "$.p", threshold: 0.5 }
start:
  - { argv: [node, -v], cwd: ., env: { A: b }, wait_for: "http://127.0.0.1:1/", timeout_ms: 5 }
targets:
  - { name: product, label: P, mcp: { stdio: { command: node, args: [a], env: { A: b }, cwd: . } } }
  - { name: remote, mcp: { http: { url: "http://127.0.0.1:1/mcp", bearer_env: TOKEN, headers: { A: b } } } }
  - { name: api, http: { url: "http://127.0.0.1:1/a", method: POST, headers: { A: b }, body: { q: "{{task}}" }, timeout_ms: 5, extract: "$.answer" } }
  - { name: cli, command: { argv: [node, a], stdin: "{{task}}", env: { A: b }, cwd: ., timeout_ms: 5, extract: "$.a" } }
  - { name: recorded, file: answers.yaml }
`;

const STRAY_CONFIG = `
gat: product
retires: 1
targets:
  - { name: product, lable: P, mcp: { stdio: { command: node, argz: [a], zzz: 1 } } }
  - { name: remote, mcp: { http: { url: "http://127.0.0.1:1/mcp", bearer_envv: TOKEN } } }
  - { name: api, http: { url: "http://127.0.0.1:1/a", timeot_ms: 5, extrat: "$.a" } }
  - { name: cli, command: { argv: [node, a], timeot_ms: 5 } }
  - { name: recorded, file: answers.yaml, flie: x }
start:
  - { argv: [node, -v], wait_fo: "http://127.0.0.1:1/" }
probe: { skpi: [a] }
http_judge: { url: "http://127.0.0.1:1/j", probability: "$.p", thresold: 0.5 }
`;

const writeAt = (path: string, text: string): string => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
};

describe("witnessbox.yaml", () => {
	it("accepts every key the parser reads at every level (including retries and concurrency)", () => {
		const cfg = loadConfig(writeAt(join(tmp("clean"), "witnessbox.yaml"), CLEAN_CONFIG));
		expect(cfg.targets.map((t) => t.name)).toEqual(["product", "remote", "api", "cli", "recorded"]);
		expect(cfg.retries).toBe(1);
		expect(cfg.concurrency).toBe(2);
		expect(cfg.allowUnknownKeys).toBe(false);
	});

	it("accepts the server and baseline shorthand keys", () => {
		const dir = tmp("short");
		const stdio = loadConfig(
			writeAt(join(dir, "a.yaml"), "server: { stdio: { command: node, args: [a] } }\nbaseline: b.yaml\n"),
		);
		expect(stdio.targets.map((t) => t.name)).toEqual(["product", "baseline"]);
		const http = loadConfig(writeAt(join(dir, "b.yaml"), "server: { http: { url: 'http://127.0.0.1:1/m' } }\n"));
		expect(http.targets).toHaveLength(1);
	});

	it("reports every unknown key in one pass: top level, each target adapter, start, probe, http_judge", () => {
		const file = writeAt(join(tmp("stray"), "witnessbox.yaml"), STRAY_CONFIG);
		expect(unknownOf(() => loadConfig(file))).toEqual([
			["gat", "gate"],
			["retires", "retries"],
			["probe.skpi", "skip"],
			["targets[0].lable", "label"],
			["targets[0].mcp.stdio.argz", "args"],
			["targets[0].mcp.stdio.zzz", undefined],
			["targets[1].mcp.http.bearer_envv", "bearer_env"],
			["targets[2].http.timeot_ms", "timeout_ms"],
			["targets[2].http.extrat", "extract"],
			["targets[3].command.timeot_ms", "timeout_ms"],
			["targets[4].flie", "file"],
			["start[0].wait_fo", "wait_for"],
			["http_judge.thresold", "threshold"],
		]);
	});

	it("names the file and the path, and says how to continue", () => {
		const file = writeAt(
			join(tmp("msg"), "witnessbox.yaml"),
			"name: x\ngat: a\ntargets:\n  - { name: a, command: { argv: [x], timeot_ms: 5 } }\n",
		);
		let message = "";
		try {
			loadConfig(file);
		} catch (e) {
			message = (e as Error).message;
		}
		expect(message).toContain(`${file}: gat: unknown key; did you mean \`gate\`?`);
		expect(message).toContain(`${file}: targets[0].command.timeot_ms: unknown key; did you mean \`timeout_ms\`?`);
		expect(message).toContain("--allow-unknown-keys");
	});

	it("an unknown key in a shorthand server is reported too", () => {
		const file = writeAt(
			join(tmp("short2"), "witnessbox.yaml"),
			"server: { stdio: { command: node, zzz: 1 }, htp: {} }\n",
		);
		expect(unknownOf(() => loadConfig(file))).toEqual([
			["server.htp", "http"],
			["server.stdio.zzz", undefined],
		]);
	});
});

describe("baseline and known-failures files", () => {
	it("accepts the keys witnessbox record writes, and rejects strays", () => {
		const ok = { label: "L", model: "m", recorded_at: "2026-12-01", notes: "n", answers: { c1: "x" } };
		expect(() => parseBaseline(ok, "b.yaml")).not.toThrow();
		expect(unknownOf(() => parseBaseline({ ...ok, modle: "m" }, "b.yaml"))).toEqual([["modle", "model"]]);
	});

	it("covers both known-failures forms, the wrapper and each entry", () => {
		const entry = { key: "c1/k1", reason: "accepted" };
		expect(parseKnownFailures([entry], "k.yaml")).toHaveLength(1);
		expect(parseKnownFailures({ known_failures: [entry] }, "k.yaml")).toHaveLength(1);
		expect(unknownOf(() => parseKnownFailures([{ ...entry, resaon: "x" }], "k.yaml"))).toEqual([
			["known_failures[0].resaon", "reason"],
		]);
		expect(unknownOf(() => parseKnownFailures({ known_failures: [entry], note: "x" }, "k.yaml"))).toEqual([
			["note", undefined],
		]);
	});
});

describe("the escape hatch", () => {
	it("allowing unknown keys turns the error into warning lines", () => {
		const keys = new KeyReport(true);
		const c = parseCase({ ...validCase(), titel: "typo" }, "f.yaml", keys);
		expect(c.id).toBe("c1");
		expect(keys.settle()).toEqual(["f.yaml: titel: unknown key; did you mean `title`?"]);
		expect(() => new KeyReport(false).settle()).not.toThrow(); // nothing found, nothing to refuse
	});

	it("allow_unknown_keys: true in the suite file allows them, for the whole load", () => {
		const keys = new KeyReport();
		const cfg = loadConfig(
			writeAt(join(tmp("suitekey"), "witnessbox.yaml"), "allow_unknown_keys: true\ngat: a\n"),
			keys,
		);
		expect(cfg.allowUnknownKeys).toBe(true);
		expect(keys.allow).toBe(true);
		expect(keys.settle()).toHaveLength(1);
	});

	it("a load on its own (no shared report) warns on stderr when the file allows them", () => {
		const file = writeAt(join(tmp("suitekey3"), "witnessbox.yaml"), "allow_unknown_keys: true\ngat: a\n");
		const e = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(loadConfig(file).allowUnknownKeys).toBe(true);
			expect(String(e.mock.calls[0]?.[0])).toContain("gat: unknown key; did you mean `gate`?");
		} finally {
			e.mockRestore();
		}
	});

	it("allow_unknown_keys must be true or false", () => {
		const file = writeAt(join(tmp("suitekey2"), "witnessbox.yaml"), "allow_unknown_keys: yes please\n");
		expect(() => loadConfig(file)).toThrow(/allow_unknown_keys.*true or false/);
	});
});

async function capture(args: string[]): Promise<{ code: number; out: string; err: string }> {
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
		return { code: await main(args), out, err };
	} finally {
		o.mockRestore();
		e.mockRestore();
	}
}

const CASE_FILE = `id: c1
title: Fee
task: What is the fee?
checks:
  - id: fee
    fact: The fee is $1.00 per day.
    source: { url: "https://example.org/fees", as_of: "2026-12-01" }
    grader: { type: contains, value: "$1.00" }
`;

describe("CLI", () => {
	let server: PlainServer | undefined;
	afterEach(async () => {
		await server?.close();
		server = undefined;
	});

	/** A suite against a live local server that counts the requests it receives. */
	async function suite(config: string, caseText = CASE_FILE): Promise<{ dir: string; out: string }> {
		server = await startPlainServer((_req, res) => json(res, 200, { answer: "The fee is $1.00 per day." }));
		const dir = tmp("cli");
		writeAt(join(dir, "witnessbox.yaml"), config.replaceAll("URL", server.url));
		writeAt(join(dir, "cases", "c1.yaml"), caseText);
		return { dir, out: join(dir, "out") };
	}

	const TYPO_SUITE =
		"name: s\ngat: product\ntargets:\n  - { name: product, http: { url: URL, extract: '$.answer', timeot_ms: 100 } }\n";
	const TYPO_CASE = CASE_FILE.replace("value:", "case_sensitve: true, value:");

	it("validate exits 2 and lists every unknown key from the config and the case files", async () => {
		const { dir } = await suite(TYPO_SUITE, TYPO_CASE);
		const r = await capture(["validate", dir]);
		expect(r.code).toBe(2);
		expect(r.out).toBe("");
		expect(r.err).toContain("3 unknown key(s)");
		expect(r.err).toContain("witnessbox.yaml: gat: unknown key; did you mean `gate`?");
		expect(r.err).toContain("witnessbox.yaml: targets[0].http.timeot_ms: unknown key; did you mean `timeout_ms`?");
		expect(r.err).toContain("c1.yaml: checks[0].grader.case_sensitve: unknown key; did you mean `case_sensitive`?");
	});

	it("validate with --allow-unknown-keys, or allow_unknown_keys: true in the suite, exits 0 with warnings", async () => {
		const { dir } = await suite(TYPO_SUITE, TYPO_CASE);
		const flag = await capture(["validate", dir, "--allow-unknown-keys"]);
		expect(flag.code).toBe(0);
		expect(flag.out).toContain("OK: 1 case(s)");
		expect(flag.err.match(/witnessbox: warning: /g)).toHaveLength(3);
		writeAt(
			join(dir, "witnessbox.yaml"),
			`${TYPO_SUITE.replaceAll("URL", "http://127.0.0.1:1")}allow_unknown_keys: true\n`,
		);
		const suiteKey = await capture(["validate", dir]);
		expect(suiteKey.code).toBe(0);
		expect(suiteKey.err).toContain("warning:");
	});

	it("run exits 2 before contacting any target, and writes nothing", async () => {
		const { dir, out } = await suite(TYPO_SUITE, TYPO_CASE);
		const r = await capture(["run", dir, "--out", out]);
		expect(r.code).toBe(2);
		expect(r.err).toContain("3 unknown key(s)");
		expect(server?.seen).toHaveLength(0);
		expect(existsSync(out)).toBe(false);
	});

	it("run --allow-unknown-keys proceeds, warns on stderr, and shows the warnings in both scorecards", async () => {
		const { dir, out } = await suite(TYPO_SUITE, TYPO_CASE);
		const r = await capture(["run", dir, "--allow-unknown-keys", "--out", out]);
		expect(r.code).toBe(0);
		expect(server?.seen).toHaveLength(1);
		expect(r.err.match(/witnessbox: warning: /g)).toHaveLength(3);
		const md = readFileSync(join(out, "scorecard.md"), "utf8");
		expect(md).toContain("Warning: 3 unknown key(s)");
		expect(md).toContain("targets[0].http.timeot_ms: unknown key; did you mean `timeout_ms`?");
		const card = JSON.parse(readFileSync(join(out, "scorecard.json"), "utf8")) as Scorecard;
		expect(card.unknown_keys).toHaveLength(3);
	});

	it("a clean suite has no warnings and no unknown_keys in its scorecard", async () => {
		const { dir, out } = await suite(
			"name: s\nretries: 0\nconcurrency: 1\ntargets:\n  - { name: product, http: { url: URL, extract: '$.answer' } }\n",
		);
		const r = await capture(["run", dir, "--out", out]);
		expect(r.code).toBe(0);
		expect(r.err).not.toContain("unknown key");
		expect(readFileSync(join(out, "scorecard.md"), "utf8")).not.toContain("unknown key");
		expect((JSON.parse(readFileSync(join(out, "scorecard.json"), "utf8")) as Scorecard).unknown_keys).toBeUndefined();
	});

	it("an unknown key in an answers file (file target) stops the run too", async () => {
		const { dir, out } = await suite(
			"name: s\ntargets:\n  - { name: product, http: { url: URL, extract: '$.answer' } }\n  - { name: base, file: base.yaml }\n",
		);
		writeAt(join(dir, "base.yaml"), "label: B\nanswers: { c1: 'The fee is $1.00 per day.' }\nmodle: x\n");
		const r = await capture(["run", dir, "--out", out]);
		expect(r.code).toBe(2);
		expect(r.err).toContain("base.yaml: modle: unknown key; did you mean `model`?");
		expect(server?.seen).toHaveLength(0);
	});

	it("record exits 2 before contacting the target and writes no answers file", async () => {
		const { dir } = await suite(TYPO_SUITE, TYPO_CASE);
		const answers = join(dir, "answers.yaml");
		const r = await capture(["record", dir, "--target", "product", "--out", answers]);
		expect(r.code).toBe(2);
		expect(server?.seen).toHaveLength(0);
		expect(existsSync(answers)).toBe(false);
	});

	it("gate exits 2 on an unknown key in the known-failures file; the flag downgrades it", async () => {
		const { dir, out } = await suite(
			"name: s\ntargets:\n  - { name: product, http: { url: URL, extract: '$.answer' } }\n",
		);
		expect((await capture(["run", dir, "--out", out])).code).toBe(0);
		const known = writeAt(join(dir, "known.yaml"), "known_failures:\n  - { key: c1/fee, reason: r, resaon: typo }\n");
		const strict = await capture(["gate", join(out, "scorecard.json"), "--known-failures", known]);
		expect(strict.code).toBe(2);
		expect(strict.err).toContain("known.yaml: known_failures[0].resaon: unknown key; did you mean `reason`?");
		const allowed = await capture([
			"gate",
			join(out, "scorecard.json"),
			"--known-failures",
			known,
			"--allow-unknown-keys",
		]);
		expect(allowed.code).toBe(0);
		expect(allowed.err).toContain("warning:");
	});

	it("probe stops before starting the server", async () => {
		const dir = tmp("probe");
		const marker = join(dir, "started");
		writeAt(
			join(dir, "witnessbox.yaml"),
			`name: s\ngat: product\ntargets:\n  - name: product\n    mcp: { stdio: { command: node, args: ["-e", "require('fs').writeFileSync(process.argv[1], 'x')", "${marker}"] } }\n`,
		);
		const r = await capture(["probe", dir, "--out", join(dir, "out")]);
		expect(r.code).toBe(2);
		expect(r.err).toContain("gat: unknown key");
		expect(existsSync(marker)).toBe(false);
	});

	it("help documents the flag", async () => {
		expect((await capture(["--help"])).out).toContain("--allow-unknown-keys");
	});

	it("every shipped example validates with zero unknown keys", async () => {
		const names = readdirSync(EXAMPLES, { withFileTypes: true }).filter((d) => d.isDirectory());
		expect(names.length).toBeGreaterThan(0);
		for (const d of names) {
			const r = await capture(["validate", join(EXAMPLES, d.name)]);
			expect(r.err, d.name).toBe("");
			expect(r.code, d.name).toBe(0);
		}
	});
});

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
	findConfig,
	loadCases,
	loadConfig,
	parseBaseline,
	parseCase,
	parseKnownFailures,
	SpecError,
} from "../src/case.js";

const EXAMPLE = resolve(__dirname, "../examples/library-hours");

interface RawCase {
	id: string;
	title: string;
	task: string;
	calls: Array<{ id: string; tool: string; args?: Record<string, unknown> }>;
	checks: Array<Record<string, unknown>>;
}

const valid = (): RawCase => ({
	id: "c1",
	title: "A case",
	task: "Do the thing",
	calls: [{ id: "a", tool: "t", args: { x: 1 } }],
	checks: [
		{
			id: "k1",
			fact: "the fact",
			source: { url: "https://example.org/x", as_of: "2026-12-01" },
			grader: { type: "contains", value: "x" },
		},
	],
});

function expectSpecError(mutate: (c: RawCase) => void, message: RegExp): void {
	const c = valid();
	mutate(c);
	expect(() => parseCase(c, "f.yaml")).toThrow(SpecError);
	expect(() => parseCase(c, "f.yaml")).toThrow(message);
}

describe("parseCase", () => {
	it("accepts a valid case and defaults args to {}", () => {
		const c = valid();
		delete c.calls[0]?.args;
		const parsed = parseCase(c, "f.yaml");
		expect(parsed.calls[0]?.args).toEqual({});
		expect(parsed.checks[0]?.source.as_of).toBe("2026-12-01");
	});

	it("accepts YAML with an unquoted date (YAML parses it as a Date)", () => {
		const doc = parseYaml(`
id: y1
title: T
task: Q
calls: [{ id: a, tool: t }]
checks:
  - id: k
    fact: F
    source: { url: "https://example.org", as_of: 2026-12-01 }
    grader: { type: json_path, path: "$.d", equals: 2026-12-12 }
`);
		const parsed = parseCase(doc, "y.yaml");
		expect(parsed.checks[0]?.source.as_of).toBe("2026-12-01");
		expect(parsed.checks[0]?.grader).toMatchObject({ equals: "2026-12-12" });
	});

	it("requires a source with an http(s) url and a YYYY-MM-DD date", () => {
		expectSpecError((c) => delete (c.checks[0] as { source?: unknown }).source, /source/);
		expectSpecError((c) => ((c.checks[0] as { source: { url: string } }).source.url = "example.org"), /http/);
		expectSpecError((c) => ((c.checks[0] as { source: { as_of: string } }).source.as_of = "12/01/2026"), /YYYY-MM-DD/);
	});

	const dated = (day: string) => () => {
		const c = valid();
		c.checks[0] = { ...c.checks[0], source: { url: "https://example.org/x", as_of: day } };
		return parseCase(c, "f.yaml").checks[0]?.source.as_of;
	};

	it("rejects an as_of day that is not on the calendar", () => {
		for (const day of ["2026-02-30", "2026-02-29", "2026-04-31", "2026-13-01"]) {
			expect(dated(day)).toThrow(SpecError);
			expect(dated(day)).toThrow(/as_of must be a date/);
		}
		expect(dated("2024-02-29")()).toBe("2024-02-29");
	});

	it("rejects an as_of in the future, but allows a time zone that is already on the next day", () => {
		vi.useFakeTimers({ now: new Date("2026-12-24T11:00:00Z") });
		try {
			expect(dated("2026-12-24")()).toBe("2026-12-24");
			expect(dated("2026-12-25")()).toBe("2026-12-25"); // already the 25th at UTC+14
			expect(dated("2026-12-26")).toThrow(/as_of 2026-12-26 is in the future/);
			expect(dated("2027-12-01")).toThrow(SpecError);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects unknown graders and malformed grader options", () => {
		expectSpecError((c) => ((c.checks[0] as { grader: unknown }).grader = { type: "vibes" }), /unknown grader type/);
		expectSpecError(
			(c) =>
				((c.checks[0] as { grader: unknown }).grader = { type: "json_path", path: "$.a", equals: 1, exists: true }),
			/exactly one of/,
		);
		expectSpecError(
			(c) => ((c.checks[0] as { grader: unknown }).grader = { type: "json_path", path: "$..a", equals: 1 }),
			/recursive descent/,
		);
		expectSpecError(
			(c) => ((c.checks[0] as { grader: unknown }).grader = { type: "regex", pattern: "(" }),
			/invalid regex/,
		);
		expectSpecError(
			(c) => ((c.checks[0] as { grader: unknown }).grader = { type: "numeric", expected: 1 }),
			/exactly one of path or pattern/,
		);
	});

	it("checks call references and ids", () => {
		expectSpecError(
			(c) => ((c.checks[0] as { grader: unknown }).grader = { type: "contains", value: "x", call: "nope" }),
			/not one of this case's calls/,
		);
		expectSpecError((c) => c.calls.push({ id: "a", tool: "t2", args: {} }), /duplicate call id/);
		expectSpecError((c) => c.checks.push({ ...c.checks[0] }), /duplicate check id/);
		expectSpecError((c) => (c.id = "bad id!"), /invalid characters/);
		expectSpecError((c) => (c.checks = []), /checks/);
	});

	it("requires a path grader to name its call when a case makes several calls", () => {
		expectSpecError((c) => {
			c.calls.push({ id: "b", tool: "t", args: {} });
			(c.checks[0] as { grader: unknown }).grader = { type: "json_path", path: "$.a", equals: 1 };
		}, /must name its call/);
	});
});

describe("suite files", () => {
	it("loads the example suite config and its cases", () => {
		const cfgPath = findConfig(EXAMPLE);
		expect(cfgPath).toBe(join(EXAMPLE, "witnessbox.yaml"));
		const cfg = loadConfig(cfgPath as string);
		expect(cfg.name).toBe("library-hours");
		expect(cfg.server).toMatchObject({ kind: "stdio", command: "node", args: ["server.mjs"], cwd: EXAMPLE });
		expect(cfg.baseline).toBe(join(EXAMPLE, "baseline.yaml"));
		const cases = loadCases(cfg.cases);
		expect(cases.map((c) => c.id)).toEqual(["central-saturday", "dvd-late-fee", "westside-christmas"]);
	});

	it("rejects duplicate case ids across files", () => {
		const dir = mkdtempSync(join(tmpdir(), "wb-case-"));
		writeFileSync(join(dir, "a.json"), JSON.stringify(valid()));
		writeFileSync(join(dir, "b.json"), JSON.stringify(valid()));
		expect(() => loadCases([dir])).toThrow(/duplicate case id/);
	});

	it("parses baselines and known failures", () => {
		expect(parseBaseline({ label: "L", answers: { c1: "text" } }).answers["c1"]).toBe("text");
		expect(() => parseBaseline({ answers: {} })).toThrow(/label/);
		expect(() => parseBaseline({ label: "L", answers: { c1: 3 } })).toThrow(/must be text/);
		expect(parseKnownFailures({ known_failures: [{ key: "c/k", reason: "r" }] })).toEqual([
			{ key: "c/k", reason: "r" },
		]);
		expect(() => parseKnownFailures({ known_failures: [{ key: "ck", reason: "r" }] })).toThrow(/<case>\/<check>/);
		expect(() => parseKnownFailures({ known_failures: [{ key: "c/k" }] })).toThrow(/reason/);
	});
});

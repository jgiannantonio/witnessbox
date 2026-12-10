import { describe, expect, it } from "vitest";
import { evaluateGate, exitCodeFor } from "../src/gate.js";
import { renderHtml } from "../src/html.js";
import { renderMarkdown, type Scorecard, subjectStatus, tally } from "../src/scorecard.js";
import type { GradeResult } from "../src/types.js";

const src = { url: "https://example.org/a", as_of: "2026-12-01" };
const r = (status: GradeResult["status"], detail: string = status): GradeResult => ({ status, detail });

function card(opts: { withBaseline?: boolean; failing?: boolean; error?: boolean } = {}): Scorecard {
	const cases: Scorecard["cases"] = [
		{
			id: "one",
			title: "Case one",
			task: "Question | with a pipe?",
			status: opts.failing ? "FAIL" : "PASS",
			targets: {
				product: { status: opts.failing ? "FAIL" : "PASS", calls: [] },
				...(opts.withBaseline ? { baseline: { status: "FAIL" as const, calls: [] } } : {}),
			},
			checks: [
				{
					id: "a",
					fact: "Fact A",
					source: src,
					grader: "contains",
					source_age_days: 3,
					stale: false,
					results: { product: r("pass"), ...(opts.withBaseline ? { baseline: r("fail", "baseline missed it") } : {}) },
				},
				{
					id: "b",
					fact: "Fact B",
					source: src,
					grader: "json_path",
					source_age_days: 400,
					stale: true,
					results: {
						product: opts.failing ? r("fail", "$.x = 1, want 2") : r("pass"),
						...(opts.withBaseline ? { baseline: r("skipped", "n/a") } : {}),
					},
				},
			],
		},
	];
	if (opts.error)
		cases.push({
			id: "two",
			title: "Two",
			task: "t",
			status: "ERROR",
			error: "could not connect",
			targets: { product: { status: "ERROR", error: "could not connect", calls: [] } },
			checks: [],
		});
	return {
		version: 2,
		generator: "witnessbox",
		suite: "demo",
		ran_at: "2026-12-07T00:00:00.000Z",
		max_source_age_days: 90,
		targets: [
			{ name: "product", kind: "mcp", description: "stdio: node s.mjs", gated: true },
			...(opts.withBaseline
				? [{ name: "baseline", kind: "file" as const, description: "file: b.yaml", label: "Plain model", gated: false }]
				: []),
		],
		totals: {
			product: tally(cases, "product"),
			...(opts.withBaseline ? { baseline: tally(cases, "baseline") } : {}),
		},
		cases,
		stale_checks: ["one/b"],
	};
}

describe("scorecard", () => {
	it("subjectStatus needs every graded check to pass and at least one graded", () => {
		expect(subjectStatus([r("pass"), r("skipped")])).toBe("PASS");
		expect(subjectStatus([r("pass"), r("error")])).toBe("FAIL");
		expect(subjectStatus([r("skipped")])).toBe("ERROR");
	});

	it("tallies product and baseline separately, keeping n/a out of the denominator", () => {
		const c = card({ withBaseline: true, failing: true });
		expect(c.totals.product).toMatchObject({ checks_total: 2, checks_passed: 1, checks_failed: 1, cases_passed: 0 });
		expect(c.totals.baseline).toMatchObject({ checks_total: 2, checks_failed: 1, checks_skipped: 1 });
	});

	it("renders a side-by-side table with failure reasons and stale sources", () => {
		const md = renderMarkdown(card({ withBaseline: true, failing: true }));
		expect(md).toContain("| | product | baseline |");
		expect(md).toContain("| Checks passed | 1/2 | 0/1 |");
		expect(md).toContain("  - **baseline** (file): `file: b.yaml`, Plain model");
		expect(md).toContain("> Question | with a pipe?");
		expect(md).toContain(
			"| b | Fact B | [example.org](https://example.org/a) (2026-12-01, stale) | ❌ fail | ➖ n/a |",
		);
		expect(md).toContain("- b product: $.x = 1, want 2");
		expect(md).toContain("- a baseline: baseline missed it");
		expect(md).toContain("## Stale sources");
	});

	it("renders a product-only table when there is no baseline", () => {
		const md = renderMarkdown(card());
		expect(md).toContain("| | product |\n|---|---|");
		expect(md).not.toContain("baseline");
	});
});

describe("html scorecard", () => {
	it("renders the grid, each source with its age, and why a check failed", () => {
		const html = renderHtml(card({ withBaseline: true, failing: true }));
		expect(html).toMatch(/^<!doctype html>/);
		expect(html).not.toMatch(/<script|<link|src=/);
		expect(html).toContain("<tr><th></th><th>product</th><th>baseline</th></tr>");
		expect(html).toContain("<tr><td>Checks passed</td><td>1/2</td><td>0/1</td></tr>");
		expect(html).toContain('<a href="https://example.org/a">example.org</a> (as of 2026-12-01)');
		expect(html).toContain('<td>400 d <span class="stale">stale</span></td>');
		expect(html).toContain('<span class="detail">$.x = 1, want 2</span>');
		expect(html).toContain("<h2>Stale sources</h2>");
	});

	it("escapes every value from a case file and links only to http(s) sources and saved responses", () => {
		const c = card();
		const one = c.cases[0] as Scorecard["cases"][number];
		one.title = '<img src=x onerror="alert(1)">';
		(one.checks[0] as Scorecard["cases"][number]["checks"][number]).source = {
			url: "javascript:alert(1)",
			as_of: "2026-12-01",
		};
		one.targets["product"] = {
			status: "PASS",
			calls: [
				{
					id: "ask",
					tool: "t",
					ok: true,
					is_error: false,
					elapsed_ms: 1,
					response_file: "responses/0001-product one.json",
				},
				{ id: "up", tool: "t", ok: true, is_error: false, elapsed_ms: 1, response_file: "../secret.json" },
			],
		};
		const html = renderHtml(c);
		expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
		expect(html).not.toContain("<img");
		expect(html).not.toContain('href="javascript');
		expect(html).toContain('<a href="responses/0001-product%20one.json">ask</a>');
		expect(html).not.toContain("secret.json");
	});
});

describe("gate", () => {
	it("passes a clean run and fails on any unlisted failure", () => {
		expect(evaluateGate(card()).verdict).toBe("PASS");
		const g = evaluateGate(card({ failing: true }));
		expect(g.verdict).toBe("FAIL");
		expect(g.regressions).toEqual(["one/b"]);
		expect(exitCodeFor(g.verdict)).toBe(1);
	});

	it("accepts known failures and reports ones that now pass", () => {
		const g = evaluateGate(card({ failing: true }), { knownFailures: [{ key: "one/b", reason: "r" }] });
		expect(g.verdict).toBe("PASS");
		expect(g.known).toEqual(["one/b"]);
		const fixed = evaluateGate(card(), { knownFailures: [{ key: "one/b", reason: "r" }] });
		expect(fixed.fixed).toEqual(["one/b"]);
	});

	it("can gate on pass rate instead", () => {
		expect(evaluateGate(card({ failing: true }), { minPassRate: 0.5 }).verdict).toBe("PASS");
		const g = evaluateGate(card({ failing: true }), { minPassRate: 0.75 });
		expect(g.verdict).toBe("FAIL");
		expect(g.reason).toMatch(/50.0% is below 75.0%/);
	});

	it("is ERROR when a case could not run (never a silent pass)", () => {
		const g = evaluateGate(card({ error: true }));
		expect(g.verdict).toBe("ERROR");
		expect(g.reason).toMatch(/could not connect/);
		expect(exitCodeFor("ERROR")).toBe(2);
	});
});

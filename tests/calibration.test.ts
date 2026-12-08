import { describe, expect, it } from "vitest";
import { brierScore, calibrate, expectedCalibrationError, reliability } from "../src/calibration.js";
import { gradeCheck, gradeProbability } from "../src/graders/index.js";
import type { CheckSpec, GradeResult, GraderSpec } from "../src/types.js";

const pts = [
	{ p: 0.9, outcome: 1 as const },
	{ p: 0.8, outcome: 1 as const },
	{ p: 0.3, outcome: 0 as const },
	{ p: 0.6, outcome: 0 as const },
];

describe("calibration maths", () => {
	it("Brier score is the mean squared error", () => {
		// (0.01 + 0.04 + 0.09 + 0.36) / 4
		expect(brierScore(pts)).toBeCloseTo(0.125, 10);
		expect(brierScore([{ p: 0.5, outcome: 1 }])).toBeCloseTo(0.25, 10);
		expect(
			brierScore([
				{ p: 1, outcome: 1 },
				{ p: 0, outcome: 0 },
			]),
		).toBe(0);
		expect(brierScore([])).toBe(0);
	});

	it("buckets points into 5 equal-width bins, p = 1 in the top bin", () => {
		const b = reliability([...pts, { p: 1, outcome: 1 }, { p: 0, outcome: 0 }]);
		expect(b.map((x) => x.n)).toEqual([1, 1, 0, 1, 3]);
		expect(b[4]?.mean_p).toBeCloseTo(0.9, 10);
		expect(b[4]?.observed).toBe(1);
		expect(b[2]).toMatchObject({ from: 0.4, to: 0.6, n: 0, mean_p: null, observed: null });
	});

	it("ECE weights each bin's gap by its share of points", () => {
		// bins: [0.3 -> 0] gap .3, [0.6 -> 0] gap .6, [0.9, 0.8 -> 1, 1] gap .15
		// ECE = 1/4 * .3 + 1/4 * .6 + 2/4 * .15 = 0.3
		expect(expectedCalibrationError(reliability(pts))).toBeCloseTo(0.3, 10);
		expect(expectedCalibrationError(reliability([]))).toBe(0);
	});

	it("calibrate summarises probability-check results only", () => {
		const results: GradeResult[] = [
			{ status: "pass", detail: "", points: [pts[0] as never] },
			{ status: "pass", detail: "", points: [pts[1] as never] },
			{ status: "pass", detail: "", points: [pts[2] as never] },
			{ status: "fail", detail: "", points: [pts[3] as never] },
			{ status: "pass", detail: "text check, no points" },
			{ status: "skipped", detail: "n/a", points: [] },
		];
		const c = calibrate(results);
		expect(c).toMatchObject({ checks: 4, checks_passed: 3, accuracy: 0.75, points: 4 });
		expect(c?.brier).toBeCloseTo(0.125, 10);
		expect(c?.ece).toBeCloseTo(0.3, 10);
		expect(calibrate([{ status: "pass", detail: "" }])).toBeNull();
	});
});

const jev = {
	model: "jev-1.14.0",
	answers: {
		department: {
			type: "choice",
			choice: "technical",
			confidence: 1.0,
			probabilities: { billing: 0.0, technical: 1.0, sales: 0.0 },
		},
		frustration: { type: "score", score: 0.59, confidence: 0.38, probabilities: { "0": 0.41, "1": 0.59, "2": 0.0 } },
		is_urgent: { type: "noul", noul: 0.99 },
	},
};

const prob = (g: Partial<Extract<GraderSpec, { type: "probability" }>>) =>
	({ type: "probability", path: "$.answers.is_urgent.noul", expected: true, ...g }) as Extract<
		GraderSpec,
		{ type: "probability" }
	>;

describe("probability grader", () => {
	it("grades a yes/no probability at a threshold and records one point", () => {
		const yes = gradeProbability(prob({}), jev);
		expect(yes).toMatchObject({ status: "pass", points: [{ p: 0.99, outcome: 1 }] });
		const no = gradeProbability(prob({ expected: false }), jev);
		expect(no).toMatchObject({ status: "fail", points: [{ p: 0.99, outcome: 0 }] });
		expect(gradeProbability(prob({ threshold: 0.995 }), jev).status).toBe("fail");
	});

	it("grades the expected label of a probability map, one point per label", () => {
		const r = gradeProbability(prob({ path: "$.answers.department.probabilities", expected: "technical" }), jev);
		expect(r.status).toBe("pass");
		expect(r.points).toEqual([
			{ p: 0, outcome: 0 },
			{ p: 1, outcome: 1 },
			{ p: 0, outcome: 0 },
		]);
		const wrong = gradeProbability(prob({ path: "$.answers.department.probabilities", expected: "billing" }), jev);
		expect(wrong.status).toBe("fail");
		expect(wrong.detail).toMatch(/most likely: technical/);
		const score = gradeProbability(prob({ path: "$.answers.frustration.probabilities", expected: "1" }), jev);
		expect(score).toMatchObject({ status: "pass" });
		const absent = gradeProbability(prob({ path: "$.answers.department.probabilities", expected: "legal" }), jev);
		expect(absent.status).toBe("fail");
		expect(absent.points).toContainEqual({ p: 0, outcome: 1 });
	});

	it("fails on values that are not probabilities", () => {
		expect(gradeProbability(prob({ path: "$.model" }), jev).detail).toMatch(/not a probability/);
		expect(gradeProbability(prob({ path: "$.answers.nope" }), jev).detail).toMatch(/matched nothing/);
		expect(
			gradeProbability(prob({ path: "$.answers.is_urgent", expected: "x" }), { answers: { is_urgent: [1] } }).status,
		).toBe("fail");
	});

	it("is n/a for a recorded text answer and graded on an http/command JSON answer", async () => {
		const check: CheckSpec = {
			id: "k",
			fact: "urgent",
			source: { url: "https://example.org", as_of: "2026-12-01" },
			grader: prob({}),
		};
		expect((await gradeCheck(check, { kind: "baseline", text: "urgent" }, { task: "t" })).status).toBe("skipped");
		expect(
			(await gradeCheck(check, { kind: "answer", text: JSON.stringify(jev), json: jev, ok: true }, { task: "t" }))
				.status,
		).toBe("pass");
		expect(
			(await gradeCheck(check, { kind: "answer", text: "plain", json: null, ok: true }, { task: "t" })).status,
		).toBe("skipped");
	});
});

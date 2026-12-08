/**
 * The CI gate: turns a scorecard (a measurement) into PASS, FAIL or ERROR.
 *
 *   PASS   no product check fails outside the accepted known-failures list
 *          (and the pass rate meets --min-pass-rate when one is set)
 *   FAIL   a product check fails that is not a known failure: a regression
 *   ERROR  the run cannot be judged (a case could not run, or nothing was graded)
 *
 * Only the gated target (the suite's `gate`, default the first target) is judged. Other targets
 * are there for comparison, not as requirements.
 * Failures are keyed `<case id>/<check id>`.
 */
import type { KnownFailure } from "./case.js";
import { gatedTarget, type Scorecard } from "./scorecard.js";

export type Verdict = "PASS" | "FAIL" | "ERROR";

export interface GateOptions {
	knownFailures?: KnownFailure[];
	/** 0..1 over the gated target's graded checks. When set without a known-failures list, it replaces the zero-failure rule. */
	minPassRate?: number;
}

export interface GateResult {
	verdict: Verdict;
	pass_rate: number;
	/** Failing checks that are not known failures. */
	regressions: string[];
	/** Failing checks the known-failures list accepts. */
	known: string[];
	/** Known failures that now pass: take them off the list. */
	fixed: string[];
	reason: string | null;
}

export function failingKeys(card: Scorecard): { failing: string[]; passing: string[]; graded: number } {
	const failing: string[] = [];
	const passing: string[] = [];
	const target = gatedTarget(card);
	for (const c of card.cases)
		for (const ch of c.checks) {
			const key = `${c.id}/${ch.id}`;
			const r = ch.results[target];
			if (r?.status === "pass") passing.push(key);
			else if (r?.status === "fail" || r?.status === "error") failing.push(key);
		}
	return { failing, passing, graded: failing.length + passing.length };
}

export function evaluateGate(card: Scorecard, opts: GateOptions = {}): GateResult {
	const { failing, passing, graded } = failingKeys(card);
	const passRate = graded === 0 ? 0 : passing.length / graded;
	const base: GateResult = {
		verdict: "PASS",
		pass_rate: passRate,
		regressions: [],
		known: [],
		fixed: [],
		reason: null,
	};
	const errored = card.cases.filter((c) => c.status === "ERROR");
	if (errored.length > 0)
		return {
			...base,
			verdict: "ERROR",
			reason: `${errored.length} case(s) could not be judged: ${errored.map((c) => `${c.id}${c.error ? ` (${c.error})` : ""}`).join("; ")}`,
		};
	if (graded === 0) return { ...base, verdict: "ERROR", reason: `no check was graded for ${gatedTarget(card)}` };

	const accepted = new Set((opts.knownFailures ?? []).map((k) => k.key));
	const passingSet = new Set(passing);
	const known = failing.filter((k) => accepted.has(k));
	const fixed = [...accepted].filter((k) => passingSet.has(k)).sort();
	const rateOnly = opts.minPassRate !== undefined && opts.knownFailures === undefined;
	const regressions = rateOnly ? [] : failing.filter((k) => !accepted.has(k));
	const belowRate = opts.minPassRate !== undefined && passRate < opts.minPassRate;
	const reasons: string[] = [];
	if (regressions.length) reasons.push(`${regressions.length} failing check(s) not in the known-failures list`);
	if (belowRate)
		reasons.push(`pass rate ${(passRate * 100).toFixed(1)}% is below ${((opts.minPassRate ?? 0) * 100).toFixed(1)}%`);
	return {
		...base,
		verdict: reasons.length ? "FAIL" : "PASS",
		regressions,
		known,
		fixed,
		reason: reasons.length ? reasons.join("; ") : null,
	};
}

/** Exit code for a gate verdict: 0 PASS, 1 FAIL, 2 ERROR. */
export function exitCodeFor(verdict: Verdict): number {
	return verdict === "PASS" ? 0 : verdict === "FAIL" ? 1 : 2;
}

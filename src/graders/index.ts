/**
 * Graders: one function that decides a single check against one subject.
 *
 * A subject is either the product (the tool responses a case's calls produced) or a baseline
 * (a plain text answer recorded from any model). Text graders apply to both; path graders read
 * structured JSON, so they apply to the product only and are reported as skipped (n/a) for a
 * baseline. The LLM judge runs only when a judge is supplied; otherwise it is skipped.
 */
import type { CallOutcome } from "../client.js";
import { queryJsonPath } from "../jsonpath.js";
import type { CheckSpec, GradeResult, GraderSpec } from "../types.js";

export type Subject =
	| { kind: "product"; calls: Record<string, CallOutcome | undefined>; order: string[] }
	| { kind: "baseline"; text: string };

export interface JudgeInput {
	task: string;
	fact: string;
	rubric: string;
	answer: string;
}

export interface JudgeVerdict {
	pass: boolean;
	reason: string;
}

export type Judge = (input: JudgeInput) => Promise<JudgeVerdict>;

export interface GradeContext {
	task: string;
	judge?: Judge | null;
}

const pass = (detail: string): GradeResult => ({ status: "pass", detail });
const fail = (detail: string): GradeResult => ({ status: "fail", detail });
const skip = (detail: string): GradeResult => ({ status: "skipped", detail });
const error = (detail: string): GradeResult => ({ status: "error", detail });

export function short(value: unknown, max = 120): string {
	const s = typeof value === "string" ? value : JSON.stringify(value);
	if (s === undefined) return "undefined";
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const norm = (s: string, caseSensitive: boolean): string => {
	const collapsed = s.replace(/\s+/g, " ");
	return caseSensitive ? collapsed : collapsed.toLowerCase();
};

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const ka = Object.keys(a as object);
	const kb = Object.keys(b as object);
	if (ka.length !== kb.length) return false;
	return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Parse "1,234.50", "$4.00" or a number into a number. */
export function toNumber(v: unknown): number | null {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v !== "string") return null;
	const cleaned = v.replace(/[,\s$€£]/g, "");
	if (!/^[-+]?\d*\.?\d+(e[-+]?\d+)?$/i.test(cleaned)) return null;
	const n = Number(cleaned);
	return Number.isFinite(n) ? n : null;
}

function allowedDelta(g: Extract<GraderSpec, { type: "numeric" }>): number {
	return Math.max(g.tolerance ?? 0, ((g.tolerance_pct ?? 0) / 100) * Math.abs(g.expected));
}

function gradeText(g: GraderSpec, text: string): GradeResult | null {
	switch (g.type) {
		case "contains": {
			const hit = norm(text, g.case_sensitive ?? false).includes(norm(g.value, g.case_sensitive ?? false));
			return hit
				? pass(`contains "${g.value}"`)
				: fail(`does not contain "${g.value}": ${short(text.replace(/\s+/g, " "), 140)}`);
		}
		case "not_contains": {
			const hay = norm(text, g.case_sensitive ?? false);
			const needle = norm(g.value, g.case_sensitive ?? false);
			const at = hay.indexOf(needle);
			return at === -1
				? pass(`does not contain "${g.value}"`)
				: fail(
						`contains "${g.value}": …${text.replace(/\s+/g, " ").slice(Math.max(0, at - 40), at + needle.length + 40)}…`,
					);
		}
		case "regex": {
			const m = new RegExp(g.pattern, g.flags).exec(text);
			return m
				? pass(`/${g.pattern}/ matched "${short(m[0], 60)}"`)
				: fail(`/${g.pattern}/ not found in: ${short(text.replace(/\s+/g, " "), 140)}`);
		}
		case "numeric": {
			if (!g.pattern) return null;
			const re = new RegExp(g.pattern, "g");
			const found: number[] = [];
			for (const m of text.matchAll(re)) {
				const n = toNumber(m[1] ?? m[0]);
				if (n !== null) found.push(n);
			}
			if (found.length === 0) return fail(`no number matched /${g.pattern}/`);
			const delta = allowedDelta(g);
			const hit = found.find((n) => Math.abs(n - g.expected) <= delta);
			return hit !== undefined
				? pass(`found ${hit}, expected ${g.expected} ±${delta}`)
				: fail(`found ${found.join(", ")}, expected ${g.expected} ±${delta}`);
		}
		default:
			return null;
	}
}

function gradeJsonPath(g: Extract<GraderSpec, { type: "json_path" }>, doc: unknown): GradeResult {
	if (doc === null || doc === undefined)
		return fail("response has no JSON (no structuredContent and no JSON text block)");
	const values = queryJsonPath(doc, g.path);
	if (g.exists !== undefined) {
		const present = values.some((v) => v !== undefined && v !== null);
		return present === g.exists
			? pass(`${g.path} ${present ? "exists" : "is absent"}`)
			: fail(
					`${g.path} ${present ? `exists (${short(values[0])})` : "is absent"}, want ${g.exists ? "present" : "absent"}`,
				);
	}
	if (values.length === 0) return fail(`${g.path} matched nothing`);
	let test: (v: unknown) => boolean;
	let want: string;
	if (g.one_of !== undefined) {
		const options = g.one_of;
		test = (v) => options.some((o) => deepEqual(v, o));
		want = `one of ${short(options)}`;
	} else if (g.matches !== undefined) {
		const re = new RegExp(g.matches);
		test = (v) => re.test(typeof v === "string" ? v : JSON.stringify(v));
		want = `matching /${g.matches}/`;
	} else {
		test = (v) => deepEqual(v, g.equals);
		want = short(g.equals);
	}
	const ok = g.match === "all" ? values.every(test) : values.some(test);
	const got = values.length === 1 ? short(values[0]) : `[${values.map((v) => short(v, 40)).join(", ")}]`;
	return ok ? pass(`${g.path} = ${got}`) : fail(`${g.path} = ${got}, want ${g.match === "all" ? "all " : ""}${want}`);
}

function gradeNumericPath(g: Extract<GraderSpec, { type: "numeric" }>, doc: unknown): GradeResult {
	if (doc === null || doc === undefined) return fail("response has no JSON");
	const values = queryJsonPath(doc, g.path as string);
	if (values.length === 0) return fail(`${g.path} matched nothing`);
	const n = toNumber(values[0]);
	if (n === null) return fail(`${g.path} = ${short(values[0])}, not a number`);
	const delta = allowedDelta(g);
	return Math.abs(n - g.expected) <= delta
		? pass(`${g.path} = ${n}, expected ${g.expected} ±${delta}`)
		: fail(`${g.path} = ${n}, expected ${g.expected} ±${delta}`);
}

function callsRead(g: GraderSpec, subject: Extract<Subject, { kind: "product" }>): string[] {
	return "call" in g && g.call ? [g.call] : subject.order;
}

function describeFailure(id: string, o: CallOutcome): string {
	return o.protocolError
		? `call ${id} failed: ${short(o.protocolError.message, 160)}`
		: `call ${id} returned a tool error: ${short(o.text, 160)}`;
}

/** Grade one check against one subject. Never throws: a broken check is an `error` result. */
export async function gradeCheck(check: CheckSpec, subject: Subject, ctx: GradeContext): Promise<GradeResult> {
	const g = check.grader;
	try {
		if (subject.kind === "baseline") {
			if (g.type === "json_path" || (g.type === "numeric" && g.path))
				return skip("n/a: path graders read tool JSON, not a text answer");
			if (g.type === "tool_ok") return skip("n/a: a text answer has no tool call");
			if (g.type === "llm_judge") return judge(ctx, check, g.rubric, subject.text);
			return gradeText(g, subject.text) ?? error(`grader ${g.type} has no text mode`);
		}

		const ids = callsRead(g, subject);
		for (const id of ids) {
			if (!subject.calls[id]) return error(`call ${id} did not run`);
		}
		const outcomes = ids.map((id) => subject.calls[id] as CallOutcome);
		if (g.type === "tool_ok") {
			const bad = ids.find((id) => !(subject.calls[id] as CallOutcome).ok);
			return bad ? fail(describeFailure(bad, subject.calls[bad] as CallOutcome)) : pass(`${ids.join(", ")} ok`);
		}
		// A must-not-contain over an error message would pass vacuously: any failed call fails the check.
		const failed = ids.find((id) => !(subject.calls[id] as CallOutcome).ok);
		if (failed) return fail(describeFailure(failed, subject.calls[failed] as CallOutcome));

		if (g.type === "json_path") return gradeJsonPath(g, (outcomes[0] as CallOutcome).json);
		if (g.type === "numeric" && g.path) return gradeNumericPath(g, (outcomes[0] as CallOutcome).json);
		const text = outcomes.map((o) => o.text).join("\n");
		if (g.type === "llm_judge") return judge(ctx, check, g.rubric, text);
		return gradeText(g, text) ?? error(`grader ${g.type} has no text mode`);
	} catch (err) {
		return error(`grader error: ${err instanceof Error ? err.message : String(err)}`);
	}
}

async function judge(ctx: GradeContext, check: CheckSpec, rubric: string, answer: string): Promise<GradeResult> {
	if (!ctx.judge) return skip("LLM judge is off (run with --judge and WITNESSBOX_JUDGE_API_KEY set)");
	const v = await ctx.judge({ task: ctx.task, fact: check.fact, rubric, answer });
	return v.pass ? pass(`judge: ${v.reason}`) : fail(`judge: ${v.reason}`);
}

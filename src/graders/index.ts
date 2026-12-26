/**
 * Graders: one function that decides a single check against one subject.
 *
 * A subject is what one target produced for a case:
 *   product   the tool responses of an MCP target's scripted calls
 *   answer    one answer from an http or command target: text, plus JSON when the answer is JSON
 *   baseline  a recorded text answer (file targets)
 * Text graders apply to every subject. Path graders (json_path, numeric with a path, probability)
 * read JSON: they are n/a for a plain-text answer. The judges run only when supplied; otherwise
 * their checks are skipped.
 */
import type { CallOutcome } from "../client.js";
import { queryJsonPath } from "../jsonpath.js";
import type { CheckSpec, GradeResult, GraderSpec, ProbabilityPoint } from "../types.js";
import type { HttpJudge } from "./http-judge.js";

export type Subject =
	| { kind: "product"; calls: Record<string, CallOutcome | undefined>; order: string[] }
	| { kind: "baseline"; text: string }
	| { kind: "answer"; text: string; json: unknown; ok: boolean; failure?: string };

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
	httpJudge?: HttpJudge | null;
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

/** Parse "1,234.50", "$4.00", "4.00." (the end of a sentence) or a number into a number. */
export function toNumber(v: unknown): number | null {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v !== "string") return null;
	const cleaned = v.replace(/[,\s$€£]/g, "").replace(/\.+$/, "");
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
			// An empty answer contains nothing, so it would pass every must-not-say check vacuously.
			if (text.trim() === "") return fail("the answer is empty, so this must-not-say check has nothing to judge");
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
			const unread: string[] = [];
			for (const m of text.matchAll(re)) {
				const captured = m[1] ?? m[0];
				const n = toNumber(captured);
				if (n !== null) found.push(n);
				else unread.push(`"${short(captured, 40)}"`);
			}
			if (found.length === 0)
				return fail(
					unread.length === 0
						? `no number matched /${g.pattern}/`
						: `/${g.pattern}/ captured no number: ${short(unread.join(", "))}`,
				);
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
	const got = values.length === 1 ? short(values[0]) : `[${values.map((v) => short(v, 40)).join(", ")}]`;
	const numbers = values.map(toNumber).filter((n) => n !== null);
	if (numbers.length === 0) return fail(`${g.path} = ${got}, not a number`);
	const delta = allowedDelta(g);
	// Any selected value may satisfy the check, as with json_path and the pattern form: reading only the
	// first would make the verdict depend on the order the product lists its results in.
	const hit = numbers.find((n) => Math.abs(n - g.expected) <= delta);
	const want = `expected ${g.expected} ±${delta}`;
	if (hit === undefined) return fail(`${g.path} = ${values.length === 1 ? numbers[0] : got}, ${want}`);
	return pass(`${g.path} = ${hit}${values.length === 1 ? "" : ` (one of ${values.length} values)`}, ${want}`);
}

function asProbability(v: unknown): number | null {
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
	return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

const fmtP = (p: number): string => String(Number(p.toFixed(3)));

/** A yes/no probability, or the probability a label map gives the expected label. Adds calibration points. */
export function gradeProbability(g: Extract<GraderSpec, { type: "probability" }>, doc: unknown): GradeResult {
	if (doc === null || doc === undefined) return fail("response has no JSON");
	const values = queryJsonPath(doc, g.path);
	if (values.length === 0 || values[0] === undefined) return fail(`${g.path} matched nothing`);
	const v = values[0];
	const t = g.threshold ?? 0.5;
	if (typeof g.expected === "boolean") {
		const p = asProbability(v);
		if (p === null) return fail(`${g.path} = ${short(v)}, not a probability between 0 and 1`);
		const points: ProbabilityPoint[] = [{ p, outcome: g.expected ? 1 : 0 }];
		const right = p >= t === g.expected;
		const detail = `P = ${fmtP(p)} at threshold ${t}, expected ${g.expected}`;
		return { status: right ? "pass" : "fail", detail, points };
	}
	if (typeof v !== "object" || v === null || Array.isArray(v))
		return fail(`${g.path} = ${short(v)}, expected a map of label -> probability`);
	const points: ProbabilityPoint[] = [];
	for (const [label, raw] of Object.entries(v as Record<string, unknown>)) {
		const p = asProbability(raw);
		if (p === null) return fail(`${g.path}.${label} = ${short(raw)}, not a probability between 0 and 1`);
		points.push({ p, outcome: label === g.expected ? 1 : 0 });
	}
	const own = (v as Record<string, unknown>)[g.expected];
	if (own === undefined) {
		points.push({ p: 0, outcome: 1 });
		return {
			status: "fail",
			detail: `no probability for "${g.expected}" (labels: ${Object.keys(v).join(", ")})`,
			points,
		};
	}
	const p = asProbability(own) as number;
	const top = Object.entries(v as Record<string, number>).sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0];
	return {
		status: p >= t ? "pass" : "fail",
		detail: `P(${g.expected}) = ${fmtP(p)} at threshold ${t}${top !== g.expected ? `; most likely: ${top}` : ""}`,
		points,
	};
}

const isPathGrader = (g: GraderSpec): boolean =>
	g.type === "json_path" || g.type === "probability" || (g.type === "numeric" && g.path !== undefined);

function gradeJson(g: GraderSpec, doc: unknown): GradeResult {
	if (g.type === "json_path") return gradeJsonPath(g, doc);
	if (g.type === "probability") return gradeProbability(g, doc);
	return gradeNumericPath(g as Extract<GraderSpec, { type: "numeric" }>, doc);
}

async function gradeAnswer(
	check: CheckSpec,
	s: { text: string; json: unknown; ok: boolean; failure?: string; recorded: boolean },
	ctx: GradeContext,
): Promise<GradeResult> {
	const g = check.grader;
	if (!s.ok) return fail(s.failure ?? "the request failed");
	if (g.type === "tool_ok") return s.recorded ? skip("n/a: a text answer has no tool call") : pass("request ok");
	if (isPathGrader(g)) {
		if (s.recorded) return skip("n/a: path graders read tool JSON, not a text answer");
		if ("call" in g && g.call) return skip(`n/a: reads MCP call "${g.call}"; this target makes no tool calls`);
		if (s.json === null || s.json === undefined) return skip("n/a: path graders read JSON; this answer is text");
		return gradeJson(g, s.json);
	}
	if (g.type === "llm_judge") return judge(ctx, check, g.rubric, s.text);
	if (g.type === "http_judge") return askHttpJudge(ctx, check, g, s.text);
	return gradeText(g, s.text) ?? error(`grader ${g.type} has no text mode`);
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
		if (subject.kind === "baseline")
			return await gradeAnswer(check, { text: subject.text, json: null, ok: true, recorded: true }, ctx);
		if (subject.kind === "answer") return await gradeAnswer(check, { ...subject, recorded: false }, ctx);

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

		if (isPathGrader(g)) return gradeJson(g, (outcomes[0] as CallOutcome).json);
		const text = outcomes.map((o) => o.text).join("\n");
		if (g.type === "llm_judge") return await judge(ctx, check, g.rubric, text);
		if (g.type === "http_judge") return await askHttpJudge(ctx, check, g, text);
		return gradeText(g, text) ?? error(`grader ${g.type} has no text mode`);
	} catch (err) {
		return error(`grader error: ${err instanceof Error ? err.message : String(err)}`);
	}
}

async function askHttpJudge(
	ctx: GradeContext,
	check: CheckSpec,
	g: Extract<GraderSpec, { type: "http_judge" }>,
	answer: string,
): Promise<GradeResult> {
	if (!ctx.httpJudge) return skip("HTTP judge is off (run with --http-judge and an http_judge section in the config)");
	const p = await ctx.httpJudge.ask({ task: ctx.task, fact: check.fact, question: g.question, answer });
	const t = g.threshold ?? ctx.httpJudge.threshold;
	const expected = g.expected ?? true;
	const detail = `judge P(yes) = ${fmtP(p)} at threshold ${t}, expected ${expected ? "yes" : "no"}`;
	return p >= t === expected ? pass(detail) : fail(detail);
}

async function judge(ctx: GradeContext, check: CheckSpec, rubric: string, answer: string): Promise<GradeResult> {
	if (!ctx.judge) return skip("LLM judge is off (run with --judge and WITNESSBOX_JUDGE_API_KEY set)");
	const v = await ctx.judge({ task: ctx.task, fact: check.fact, rubric, answer });
	return v.pass ? pass(`judge: ${v.reason}`) : fail(`judge: ${v.reason}`);
}

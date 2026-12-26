import { describe, expect, it, vi } from "vitest";
import type { CallOutcome } from "../src/client.js";
import { viewsOf } from "../src/client.js";
import { gradeCheck, type Judge, type Subject } from "../src/graders/index.js";
import { createJudge, judgeFromEnv, judgePrompt, parseVerdict } from "../src/graders/llm-judge.js";
import type { CheckSpec, GraderSpec } from "../src/types.js";

const source = { url: "https://example.org/source", as_of: "2026-12-01" };
const check = (grader: GraderSpec, id = "c1"): CheckSpec => ({ id, fact: "a fact", source, grader });

function outcome(text: string, structured: unknown = null, extra: Partial<CallOutcome> = {}): CallOutcome {
	const content = [{ type: "text", text }];
	return {
		tool: "t",
		args: {},
		ok: true,
		isError: false,
		protocolError: null,
		content,
		structuredContent: structured,
		elapsedMs: 1,
		...viewsOf(content, structured),
		...extra,
	};
}

const product = (calls: Record<string, CallOutcome>): Subject => ({
	kind: "product",
	calls,
	order: Object.keys(calls),
});
const baseline = (text: string): Subject => ({ kind: "baseline", text });
const ctx = { task: "a task" };

const hours = outcome("Central is open 10:00 to 17:00 on Saturday.", {
	open: "10:00",
	close: "17:00",
	closed: false,
	days: [
		{ d: "Sat", n: 1 },
		{ d: "Sun", n: 2 },
	],
	fee: "4.00",
});

describe("text graders", () => {
	it("contains is case-insensitive and whitespace-tolerant by default", async () => {
		expect(
			(await gradeCheck(check({ type: "contains", value: "OPEN  10:00" }), product({ h: hours }), ctx)).status,
		).toBe("pass");
		expect(
			(await gradeCheck(check({ type: "contains", value: "OPEN", case_sensitive: true }), product({ h: hours }), ctx))
				.status,
		).toBe("fail");
	});

	it("not_contains fails on an empty answer instead of passing vacuously", async () => {
		const g = check({ type: "not_contains", value: "$0.50" });
		for (const text of ["", "  \n"]) {
			for (const subject of [baseline(text), product({ h: outcome(text) })]) {
				const r = await gradeCheck(g, subject, ctx);
				expect(r.status).toBe("fail");
				expect(r.detail).toContain("empty");
			}
		}
		expect((await gradeCheck(g, baseline("The fee is $1.00."), ctx)).status).toBe("pass");
	});

	it("not_contains fails with a snippet of the offending text", async () => {
		const r = await gradeCheck(check({ type: "not_contains", value: "17:00" }), product({ h: hours }), ctx);
		expect(r.status).toBe("fail");
		expect(r.detail).toContain("17:00");
		expect(
			(await gradeCheck(check({ type: "not_contains", value: "closed" }), baseline("open all day"), ctx)).status,
		).toBe("pass");
	});

	it("regex honours flags", async () => {
		expect(
			(await gradeCheck(check({ type: "regex", pattern: "6\\s?pm", flags: "i" }), baseline("Closes at 6 PM"), ctx))
				.status,
		).toBe("pass");
		const r = await gradeCheck(check({ type: "regex", pattern: "18:00" }), product({ h: hours }), ctx);
		expect(r.status).toBe("fail");
		expect(r.detail).toContain("not found in");
	});

	it("numeric with a pattern accepts any captured number within tolerance", async () => {
		const g: GraderSpec = { type: "numeric", pattern: "\\$(\\d+(?:\\.\\d+)?)", expected: 4, tolerance: 0.01 };
		expect((await gradeCheck(check(g), baseline("Late fee is $2.50 per... total $4.00"), ctx)).status).toBe("pass");
		expect((await gradeCheck(check(g), baseline("total $4.50"), ctx)).status).toBe("fail");
		expect((await gradeCheck(check(g), baseline("no amount"), ctx)).detail).toMatch(/no number/);
		const pct: GraderSpec = { type: "numeric", pattern: "(\\d[\\d,]*)", expected: 1000, tolerance_pct: 5 };
		expect((await gradeCheck(check(pct), baseline("about 1,040 visitors"), ctx)).status).toBe("pass");
	});

	it("numeric reads a number that ends a sentence, when the pattern captures the full stop too", async () => {
		const g: GraderSpec = { type: "numeric", pattern: "\\$([\\d.,]+)", expected: 4, tolerance: 0 };
		for (const text of ["You owe $4.", "You owe $4.00.", "It is $4.00, not more.", "You owe $4..."])
			expect((await gradeCheck(check(g), baseline(text), ctx)).status, text).toBe("pass");
		const wrong = await gradeCheck(check(g), baseline("You owe $4.50."), ctx);
		expect(wrong.status).toBe("fail");
		expect(wrong.detail).toContain("found 4.5, expected 4");
	});

	it("numeric shows what the pattern captured when none of it is a number", async () => {
		const g: GraderSpec = { type: "numeric", pattern: "version (\\S+)", expected: 4, tolerance: 0 };
		const r = await gradeCheck(check(g), baseline("Use version 4.1.2 or version four"), ctx);
		expect(r.status).toBe("fail");
		expect(r.detail).toContain('captured no number: "4.1.2", "four"');
	});
});

describe("path graders", () => {
	it("json_path equals / one_of / matches / exists", async () => {
		const s = product({ h: hours });
		expect((await gradeCheck(check({ type: "json_path", path: "$.close", equals: "18:00" }), s, ctx)).status).toBe(
			"fail",
		);
		expect((await gradeCheck(check({ type: "json_path", path: "$.open", equals: "10:00" }), s, ctx)).status).toBe(
			"pass",
		);
		expect(
			(await gradeCheck(check({ type: "json_path", path: "$.closed", one_of: [false, null] }), s, ctx)).status,
		).toBe("pass");
		expect(
			(await gradeCheck(check({ type: "json_path", path: "$.close", matches: "^1[78]:00$" }), s, ctx)).status,
		).toBe("pass");
		expect((await gradeCheck(check({ type: "json_path", path: "$.note", exists: false }), s, ctx)).status).toBe("pass");
		expect((await gradeCheck(check({ type: "json_path", path: "$.open", exists: false }), s, ctx)).status).toBe("fail");
	});

	it("json_path match any vs all over several values", async () => {
		const s = product({ h: hours });
		const any: GraderSpec = { type: "json_path", path: "$.days[*].n", equals: 1 };
		expect((await gradeCheck(check(any), s, ctx)).status).toBe("pass");
		expect((await gradeCheck(check({ ...any, match: "all" } as GraderSpec), s, ctx)).status).toBe("fail");
	});

	it("json_path fails clearly when nothing matches or there is no JSON", async () => {
		expect(
			(await gradeCheck(check({ type: "json_path", path: "$.nope", equals: 1 }), product({ h: hours }), ctx)).detail,
		).toMatch(/matched nothing/);
		const plain = outcome("not json");
		expect(
			(await gradeCheck(check({ type: "json_path", path: "$.a", equals: 1 }), product({ p: plain }), ctx)).detail,
		).toMatch(/no JSON/);
	});

	it("json_path reads a JSON text block when there is no structuredContent", async () => {
		const textJson = outcome(JSON.stringify({ a: { b: 3 } }));
		expect(
			(await gradeCheck(check({ type: "json_path", path: "$.a.b", equals: 3 }), product({ x: textJson }), ctx)).status,
		).toBe("pass");
	});

	it("numeric with a path parses string numbers", async () => {
		const g: GraderSpec = { type: "numeric", path: "$.fee", expected: 4, tolerance: 0 };
		expect((await gradeCheck(check(g), product({ h: hours }), ctx)).status).toBe("pass");
	});

	it("numeric with a path that selects several values passes when any is within tolerance, in any order", async () => {
		const g: GraderSpec = { type: "numeric", path: "$.fees[*].amount", expected: 4, tolerance: 0.01 };
		const fees = (...amounts: unknown[]) =>
			product({ f: outcome("", { fees: amounts.map((amount) => ({ amount })) }) });
		for (const s of [fees(4, 1), fees(1, 4), fees("n/a", null, "$4.00")])
			expect((await gradeCheck(check(g), s, ctx)).status).toBe("pass");
		expect((await gradeCheck(check(g), fees(1, 4), ctx)).detail).toContain("= 4 (one of 2 values), expected 4");
		// A failure names every value it looked at, not only the first.
		const none = await gradeCheck(check(g), fees(1, 2.5), ctx);
		expect(none.status).toBe("fail");
		expect(none.detail).toContain("= [1, 2.5], expected 4");
		const words = await gradeCheck(check(g), fees("free", null), ctx);
		expect(words.status).toBe("fail");
		expect(words.detail).toContain("not a number");
	});

	it("path graders are n/a for a baseline text answer", async () => {
		const r = await gradeCheck(check({ type: "json_path", path: "$.a", equals: 1 }), baseline("text"), ctx);
		expect(r.status).toBe("skipped");
		expect((await gradeCheck(check({ type: "tool_ok" }), baseline("text"), ctx)).status).toBe("skipped");
	});
});

describe("failed calls", () => {
	const toolError = outcome("Request failed.", null, { ok: false, isError: true });
	const protocolError = outcome("", null, {
		ok: false,
		protocolError: { code: -32603, message: "internal error" },
		text: "internal error",
	});

	it("tool_ok passes only when every read call succeeded", async () => {
		expect((await gradeCheck(check({ type: "tool_ok" }), product({ a: hours }), ctx)).status).toBe("pass");
		expect((await gradeCheck(check({ type: "tool_ok" }), product({ a: hours, b: toolError }), ctx)).status).toBe(
			"fail",
		);
		expect(
			(await gradeCheck(check({ type: "tool_ok", call: "a" }), product({ a: hours, b: toolError }), ctx)).status,
		).toBe("pass");
	});

	it("a must-not-contain check over an error does not pass vacuously", async () => {
		const r = await gradeCheck(check({ type: "not_contains", value: "17:00" }), product({ e: toolError }), ctx);
		expect(r.status).toBe("fail");
		expect(r.detail).toMatch(/tool error/);
		const p = await gradeCheck(check({ type: "contains", value: "x" }), product({ e: protocolError }), ctx);
		expect(p.detail).toMatch(/failed: internal error/);
	});

	it("a check that reads a call that never ran is an error", async () => {
		const s: Subject = { kind: "product", calls: {}, order: ["missing"] };
		expect((await gradeCheck(check({ type: "contains", value: "x" }), s, ctx)).status).toBe("error");
	});

	it("a broken regex becomes an error result, not a throw", async () => {
		const r = await gradeCheck(check({ type: "regex", pattern: "(" }), baseline("x"), ctx);
		expect(r.status).toBe("error");
	});
});

describe("llm_judge", () => {
	const g: GraderSpec = { type: "llm_judge", rubric: "Says the branch is closed." };

	it("is skipped when no judge is configured", async () => {
		const r = await gradeCheck(check(g), baseline("closed"), ctx);
		expect(r.status).toBe("skipped");
		expect(r.detail).toMatch(/--judge/);
	});

	it("uses the supplied judge", async () => {
		const judge: Judge = vi.fn(async (input) => ({ pass: input.answer.includes("closed"), reason: "checked" }));
		expect((await gradeCheck(check(g), baseline("It is closed."), { task: "t", judge })).status).toBe("pass");
		expect((await gradeCheck(check(g), baseline("Open 10-6."), { task: "t", judge })).status).toBe("fail");
	});

	it("createJudge speaks the chat completions shape (fake fetch, no network)", async () => {
		const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> };
			expect(body.model).toBe("judge-model");
			expect(body.messages[0]?.content).toContain("Expected fact: F");
			return new Response(JSON.stringify({ choices: [{ message: { content: '{"pass": true, "reason": "ok"}' } }] }));
		});
		const judge = createJudge({
			apiKey: "k-123456",
			model: "judge-model",
			baseUrl: "http://judge.invalid/v1",
			fetchImpl,
		});
		expect(await judge({ task: "T", fact: "F", rubric: "R", answer: "A" })).toEqual({ pass: true, reason: "ok" });
		expect(String(fetchImpl.mock.calls[0]?.[0])).toBe("http://judge.invalid/v1/chat/completions");
	});

	it("parseVerdict treats anything unparseable as a fail", () => {
		expect(parseVerdict('Sure! {"pass": false, "reason": "wrong time"}')).toEqual({
			pass: false,
			reason: "wrong time",
		});
		expect(parseVerdict("PASS").pass).toBe(false);
		expect(judgePrompt({ task: "t", fact: "f", rubric: "r", answer: "a" })).toContain("Reply with JSON only");
	});

	it("judgeFromEnv is off unless requested, and demands a key and model when requested", () => {
		expect(judgeFromEnv(false, { WITNESSBOX_JUDGE_API_KEY: "x" })).toBeNull();
		expect(() => judgeFromEnv(true, {})).toThrow(/WITNESSBOX_JUDGE_API_KEY/);
		expect(() => judgeFromEnv(true, { WITNESSBOX_JUDGE_API_KEY: "key-1234" })).toThrow(/WITNESSBOX_JUDGE_MODEL/);
		expect(typeof judgeFromEnv(true, { WITNESSBOX_JUDGE_API_KEY: "key-1234", WITNESSBOX_JUDGE_MODEL: "m" })).toBe(
			"function",
		);
	});
});

import { describe, expect, it } from "vitest";
import { BlockedError } from "../src/errors.js";
import { checkPlaceholders, envRefs, expandEnv, fillString, fillValue, lookupFrom } from "../src/template.js";

const lookup = lookupFrom({ task: 'Say "hi" & bye', id: "c1", vars: { days: 4, branch: "central" } });

describe("templates", () => {
	it("fills placeholders in strings, with optional encoding", () => {
		expect(fillString("Q: {{task}} ({{ id }})", lookup)).toBe('Q: Say "hi" & bye (c1)');
		expect(fillString("/hours?b={{vars.branch}}&q={{task}}", lookup, encodeURIComponent)).toBe(
			"/hours?b=central&q=Say%20%22hi%22%20%26%20bye",
		);
		expect(() => fillString("{{vars.nope}}", lookup)).toThrow(/no value for \{\{vars.nope\}\}/);
	});

	it("fills JSON values and keeps a whole-placeholder value's type", () => {
		expect(
			fillValue({ q: "{{task}}", days: "{{vars.days}}", list: ["x {{vars.days}}"], n: 1, ok: true }, lookup),
		).toEqual({ q: 'Say "hi" & bye', days: 4, list: ["x 4"], n: 1, ok: true });
	});

	it("validates placeholder names", () => {
		expect(() => checkPlaceholders({ a: "{{task}} {{vars.x}}" }, ["task", "vars"], "w")).not.toThrow();
		expect(() => checkPlaceholders(["{{answer}}"], ["task", "vars"], "w")).toThrow(
			/unknown placeholder \{\{answer\}\}/,
		);
	});

	it("expands env references and blocks on unset ones", () => {
		expect(envRefs("Bearer ${API_TOKEN} ${OTHER}")).toEqual(["API_TOKEN", "OTHER"]);
		expect(expandEnv("Bearer ${API_TOKEN}", { API_TOKEN: "abc123" }, "w")).toBe("Bearer abc123");
		expect(() => expandEnv("Bearer ${API_TOKEN}", {}, "target x")).toThrow(BlockedError);
		expect(() => expandEnv("Bearer ${API_TOKEN}", {}, "target x")).toThrow(
			/API_TOKEN is not set \(needed by target x\)/,
		);
	});
});

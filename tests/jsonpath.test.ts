import { describe, expect, it } from "vitest";
import { JsonPathError, parseJsonPath, queryJsonPath } from "../src/jsonpath.js";

const doc = {
	branch: "central",
	hours: [
		{ day: "Sat", open: "10:00", close: "18:00", closed: false },
		{ day: "Sun", open: null, close: null, closed: true },
	],
	"odd key": 1,
	nested: { a: { b: 2 } },
};

describe("queryJsonPath", () => {
	it("reads names, indexes and quoted names", () => {
		expect(queryJsonPath(doc, "$.branch")).toEqual(["central"]);
		expect(queryJsonPath(doc, "$.hours[0].close")).toEqual(["18:00"]);
		expect(queryJsonPath(doc, "$.hours[-1].day")).toEqual(["Sun"]);
		expect(queryJsonPath(doc, "$['odd key']")).toEqual([1]);
		expect(queryJsonPath(doc, "$.nested.a.b")).toEqual([2]);
		expect(queryJsonPath(doc, "$")).toEqual([doc]);
	});

	it("expands wildcards", () => {
		expect(queryJsonPath(doc, "$.hours[*].day")).toEqual(["Sat", "Sun"]);
		expect(queryJsonPath(doc, "$.hours.*.closed")).toEqual([false, true]);
	});

	it("filters by comparison and existence", () => {
		expect(queryJsonPath(doc, "$.hours[?(@.day == 'Sat')].close")).toEqual(["18:00"]);
		expect(queryJsonPath(doc, "$.hours[?(@.closed == true)].day")).toEqual(["Sun"]);
		expect(queryJsonPath(doc, "$.hours[?(@.open)].day")).toEqual(["Sat"]);
		expect(queryJsonPath({ xs: [{ n: 1 }, { n: 5 }, { n: 9 }] }, "$.xs[?(@.n > 4)].n")).toEqual([5, 9]);
	});

	it("returns nothing for a missing member instead of throwing", () => {
		expect(queryJsonPath(doc, "$.nope.deeper")).toEqual([]);
		expect(queryJsonPath(doc, "$.hours[7]")).toEqual([]);
		expect(queryJsonPath(null, "$.a")).toEqual([]);
	});

	it("rejects syntax it does not support", () => {
		expect(() => parseJsonPath("branch")).toThrow(JsonPathError);
		expect(() => parseJsonPath("$..close")).toThrow(/recursive descent/);
		expect(() => parseJsonPath("$.hours[0:2]")).toThrow(JsonPathError);
		expect(() => parseJsonPath("$.hours[?(@.a == 1 && @.b == 2)]")).toThrow(/&&/);
	});
});

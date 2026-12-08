import { describe, expect, it } from "vitest";
import { type CallOutcome, type ToolInfo, viewsOf } from "../src/client.js";
import { classifyEmptyArgs, errorShapeIssues, measureToolsList } from "../src/probes.js";
import { makeRedactor, maskSecret } from "../src/redact.js";

const tool = (name: string, required: string[] = [], props: string[] = required): ToolInfo => ({
	name,
	inputSchema: { type: "object", properties: Object.fromEntries(props.map((p) => [p, { type: "string" }])), required },
});

function out(text: string, extra: Partial<CallOutcome> = {}): CallOutcome {
	const content = [{ type: "text", text }];
	return {
		tool: "t",
		args: {},
		ok: true,
		isError: false,
		protocolError: null,
		content,
		structuredContent: null,
		elapsedMs: 1,
		...viewsOf(content, null),
		...extra,
	};
}
const err = (text: string): CallOutcome => out(text, { ok: false, isError: true });

describe("classifyEmptyArgs", () => {
	it("passes a tool that accepts {} and warns when it declared required params", () => {
		expect(classifyEmptyArgs(tool("a"), out("fine")).verdict).toBe("accepted");
		expect(classifyEmptyArgs(tool("a", ["x"]), out("fine")).verdict).toBe("accepted_despite_required");
	});

	it("passes a rejection that names a param, via a param field or the message", () => {
		const viaField = classifyEmptyArgs(
			tool("a", ["branch"]),
			err(JSON.stringify({ param: "branch", message: "missing" })),
		);
		expect(viaField).toMatchObject({ verdict: "actionable", param: "branch" });
		const viaText = classifyEmptyArgs(tool("a", ["item_type"]), err("Invalid arguments: item_type is required"));
		expect(viaText).toMatchObject({ verdict: "actionable", param: "item_type" });
		const viaProtocol = classifyEmptyArgs(
			tool("a", ["q"]),
			out("", {
				ok: false,
				protocolError: { code: -32602, message: "Invalid params: q: Required" },
				text: "Invalid params: q: Required",
			}),
		);
		expect(viaProtocol.verdict).toBe("actionable");
	});

	it("fails a rejection that names nothing usable", () => {
		expect(classifyEmptyArgs(tool("renew", [], ["loan_id"]), err("Request failed.")).verdict).toBe("unactionable");
		expect(classifyEmptyArgs(tool("a", ["x"]), err(JSON.stringify({ param: "y" }))).detail).toMatch(/not a property/);
		expect(classifyEmptyArgs(tool("a"), err("nope")).detail).toMatch(/declares no parameters/);
		// "x" inside a longer word is not a mention
		expect(classifyEmptyArgs(tool("a", ["x"]), err("unexpected input")).verdict).toBe("unactionable");
	});

	it("calls a transport failure, internal error or dead session a crash", () => {
		const transport = out("", {
			ok: false,
			protocolError: { code: null, message: "socket hang up" },
			text: "socket hang up",
		});
		expect(classifyEmptyArgs(tool("a"), transport).verdict).toBe("crash");
		const internal = out("", { ok: false, protocolError: { code: -32603, message: "boom" }, text: "boom" });
		expect(classifyEmptyArgs(tool("a"), internal).verdict).toBe("crash");
		expect(classifyEmptyArgs(tool("a"), out("ok"), true).verdict).toBe("crash");
	});
});

describe("errorShapeIssues", () => {
	it("is clean for a well-formed error and a plain success", () => {
		expect(errorShapeIssues(err('{"error_code":"MISSING","param":"x"}'))).toEqual([]);
		expect(errorShapeIssues(out("all good"))).toEqual([]);
	});

	it("flags stack traces, empty errors and success-shaped errors", () => {
		expect(errorShapeIssues(err("Error: boom\n    at handler (/srv/app.js:10:5)"))).toContain(
			"error text leaks a stack trace",
		);
		const empty: CallOutcome = { ...err(""), content: [], text: "" };
		expect(errorShapeIssues(empty)).toContain("isError result has no text block explaining the error");
		expect(errorShapeIssues(out(JSON.stringify({ error: "not found" })))).toContain(
			"result carries an error payload but isError is not true",
		);
	});
});

describe("measureToolsList", () => {
	const list = { tools: [tool("small"), tool("big", ["a", "b", "c"], ["a", "b", "c", "d", "e"])] };

	it("measures bytes, estimated tokens and the largest tools", () => {
		const m = measureToolsList(list);
		expect(m.bytes).toBe(Buffer.byteLength(JSON.stringify(list)));
		expect(m.est_tokens).toBe(Math.ceil(JSON.stringify(list).length / 4));
		expect(m.largest[0]?.name).toBe("big");
		expect(m.status).toBe("pass");
		expect(m.detail).toBe("measured (no budget set)");
	});

	it("fails over budget and accepts a custom token counter", () => {
		expect(measureToolsList(list, { maxBytes: 10 }).status).toBe("fail");
		const m = measureToolsList(list, { maxTokens: 5, countTokens: () => 3 });
		expect(m).toMatchObject({ est_tokens: 3, status: "pass" });
	});
});

describe("redaction", () => {
	it("masks known secrets and stray bearer tokens", () => {
		const redact = makeRedactor(["s3cr3t-token-value"]);
		expect(redact("token=s3cr3t-token-value")).toBe("token=s3cr…");
		expect(redact("Authorization: Bearer abcdefghijklmnop")).toBe("Authorization: Bearer abcd…");
		expect(maskSecret("abc")).toBe("****");
	});
});

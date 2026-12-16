/**
 * witnessbox init: the starter suite it writes must load, validate and run as written.
 * Offline: the command target is the local fixture agent.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadCases, loadConfig } from "../src/case.js";
import { cmdInit, main } from "../src/cli.js";

const AGENT = resolve(__dirname, "fixtures/agent.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "wb-init-"));

/** Answers typed in order; a question with no answer left fails the test. */
function scripted(answers: string[]) {
	const asked: string[] = [];
	const questions = () => ({
		ask: async (q: string) => {
			asked.push(q);
			const a = answers.shift();
			if (a === undefined) throw new Error(`unexpected question: ${q}`);
			return a;
		},
		close: () => {},
	});
	return { asked, questions };
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
	let out = "";
	let err = "";
	const o = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
		out += String(s);
		return true;
	});
	const e = vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
		err += String(s);
		return true;
	});
	try {
		return { code: await fn(), out, err };
	} finally {
		o.mockRestore();
		e.mockRestore();
	}
}

describe("witnessbox init", () => {
	it("writes a command suite that validates and runs as written", async () => {
		const dir = tmp();
		const init = await capture(() => main(["init", dir, "--command", `node "${AGENT}"`]));
		expect(init.code).toBe(0);
		expect(init.out).toContain("witnessbox.yaml");
		expect(init.out).toContain("example.yaml");

		const cfg = loadConfig(join(dir, "witnessbox.yaml"));
		expect(cfg.name).toBe(basename(dir));
		const t = cfg.targets[0];
		expect(t?.kind).toBe("command");
		if (t?.kind !== "command") return;
		expect(t.argv).toEqual(["node", AGENT]);
		expect(t.stdin).toBe("{{task}}");
		expect(t.cwd).toBe(process.cwd());

		const validate = await capture(() => main(["validate", dir]));
		expect(validate.code).toBe(0);
		expect(validate.out).toContain("OK: 1 case(s), 1 check(s), 1 target(s): product (command)");

		const out = join(dir, "run");
		const run = await capture(() => main(["run", dir, "--out", out]));
		expect(run.code).toBe(0);
		expect(existsSync(join(out, "scorecard.json"))).toBe(true);
	});

	it("writes an HTTP API target, and quoting survives the YAML round trip", async () => {
		const dir = tmp();
		const url = 'http://127.0.0.1:9/ask?q="x" #frag';
		const { code } = await capture(() => main(["init", dir, "--http", url, "--name", "my: product"]));
		expect(code).toBe(0);
		const cfg = loadConfig(join(dir, "witnessbox.yaml"));
		expect(cfg.name).toBe("my: product");
		const t = cfg.targets[0];
		expect(t?.kind).toBe("http");
		if (t?.kind === "http") expect(t.request.url).toBe(url);
		expect(loadCases(cfg.cases)[0]?.calls).toEqual([]);
	});

	it("writes MCP targets with an example case that scripts a tool call", async () => {
		const stdio = tmp();
		expect((await capture(() => main(["init", stdio, "--stdio", "node server.mjs --port 1"]))).code).toBe(0);
		const s = loadConfig(join(stdio, "witnessbox.yaml")).targets[0];
		expect(s?.kind === "mcp" && s.server).toMatchObject({
			kind: "stdio",
			command: "node",
			args: ["server.mjs", "--port", "1"],
		});
		const c = loadCases([join(stdio, "cases")])[0];
		expect(c?.calls.map((x) => x.tool)).toEqual(["replace_with_a_tool"]);

		const http = tmp();
		const args = ["init", http, "--url", "https://mcp.example.com/mcp", "--bearer-env", "MY_TOKEN"];
		expect((await capture(() => main([...args, "--header", "X-Tenant: ${TENANT}"]))).code).toBe(0);
		const h = loadConfig(join(http, "witnessbox.yaml")).targets[0];
		expect(h?.kind === "mcp" && h.server).toMatchObject({
			kind: "http",
			url: "https://mcp.example.com/mcp",
			bearerEnv: "MY_TOKEN",
		});
		expect(readFileSync(join(http, "witnessbox.yaml"), "utf8")).toContain('"X-Tenant": "${TENANT}"');
	});

	it("never overwrites an existing suite", async () => {
		const dir = tmp();
		writeFileSync(join(dir, "witnessbox.yaml"), "name: mine\n");
		const r = await capture(() => main(["init", dir, "--http", "https://api.example.com/ask"]));
		expect(r.code).toBe(2);
		expect(r.err).toContain("will not overwrite");
		expect(readFileSync(join(dir, "witnessbox.yaml"), "utf8")).toBe("name: mine\n");
		expect(existsSync(join(dir, "cases"))).toBe(false);
	});

	it("needs exactly one target, and rejects flags that do not fit it", async () => {
		const dir = tmp();
		// No target flag and no terminal to ask on (CI, a pipe): a usage error, not a hang.
		await expect(cmdInit([dir], null)).rejects.toThrow(
			"exactly one of --command, --http, --stdio, --url (or run it in a terminal",
		);
		const two = await capture(() => main(["init", dir, "--command", "node a.mjs", "--http", "https://x.example"]));
		expect(two.code).toBe(2);
		expect(two.err).toContain("got --command, --http");
		const bearer = await capture(() => main(["init", dir, "--command", "node a.mjs", "--bearer-env", "T"]));
		expect(bearer.code).toBe(2);
		const notUrl = await capture(() => main(["init", dir, "--http", "api.example.com"]));
		expect(notUrl.code).toBe(2);
		const pasted = await capture(() =>
			main(["init", dir, "--url", "https://mcp.example.com/mcp", "--bearer-env", "sk-live-abc123"]),
		);
		expect(pasted.code).toBe(2);
		expect(pasted.err).toContain("not the token itself");
		expect(pasted.err).not.toContain("sk-live-abc123");
		expect(existsSync(join(dir, "witnessbox.yaml"))).toBe(false);
	});

	describe("with no target flag, asks", () => {
		it("for the product and a baseline, then writes a suite that runs both", async () => {
			const dir = tmp();
			const { asked, questions } = scripted(["command", `node "${AGENT}"`, "1", `node "${AGENT}" --plain`]);
			const init = await capture(() => cmdInit([dir], questions));
			expect(init.code).toBe(0);
			expect(asked).toHaveLength(4);
			expect(init.out).toContain("What do you want to test?");

			const cfg = loadConfig(join(dir, "witnessbox.yaml"));
			expect(cfg.targets.map((t) => [t.name, t.kind])).toEqual([
				["product", "command"],
				["baseline", "command"],
			]);
			const b = cfg.targets[1];
			if (b?.kind === "command") expect(b.argv).toEqual(["node", AGENT, "--plain"]);
			const validate = await capture(() => main(["validate", dir]));
			expect(validate.out).toContain("2 target(s): product (command), baseline (command)");
			const run = await capture(() => main(["run", dir, "--out", join(dir, "run")]));
			expect(run.code).toBe(0);
		});

		it("again, with the reason, after an answer that does not fit; Enter skips the baseline", async () => {
			const dir = tmp();
			const { questions } = scripted(["5", "HTTP", "api.example.com", "https://api.example.com/ask", ""]);
			const init = await capture(() => cmdInit([dir], questions));
			expect(init.code).toBe(0);
			expect(init.out).toContain("answer 1-4 or one of command, http, stdio, url");
			expect(init.out).toContain("needs an http(s) URL, got api.example.com");
			const cfg = loadConfig(join(dir, "witnessbox.yaml"));
			expect(cfg.targets).toHaveLength(1);
			const t = cfg.targets[0];
			expect(t?.kind === "http" && t.request.url).toBe("https://api.example.com/ask");
		});

		it("for an MCP server's token variable, and scripts a tool call when any target is MCP", async () => {
			const dir = tmp();
			const answers = ["url", "https://mcp.example.com/mcp", "MY_TOKEN", "command", "node plain.mjs"];
			const { asked, questions } = scripted(answers);
			expect((await capture(() => cmdInit([dir], questions))).code).toBe(0);
			expect(asked[2]).toContain("bearer token");
			const [p, b] = loadConfig(join(dir, "witnessbox.yaml")).targets;
			expect(p?.kind === "mcp" && p.server).toMatchObject({ kind: "http", bearerEnv: "MY_TOKEN" });
			expect(b?.kind).toBe("command");
			expect(loadCases([join(dir, "cases")])[0]?.calls.map((x) => x.tool)).toEqual(["replace_with_a_tool"]);
		});

		it("for a token variable's name again when the token itself is pasted, and never writes it", async () => {
			const dir = tmp();
			const secret = "ghp_x8Kq2pLm4Zr7Tn1Vw9Ys3Bc6Df0Gh5Jk";
			const { questions } = scripted(["url", "https://mcp.example.com/mcp", secret, "MCP_TOKEN", ""]);
			const init = await capture(() => cmdInit([dir], questions));
			expect(init.code).toBe(0);
			expect(init.out).toContain("not the token itself");
			expect(init.out + init.err).not.toContain(secret);
			const yaml = readFileSync(join(dir, "witnessbox.yaml"), "utf8");
			expect(yaml).not.toContain(secret);
			const [p] = loadConfig(join(dir, "witnessbox.yaml")).targets;
			expect(p?.kind === "mcp" && p.server).toMatchObject({ kind: "http", bearerEnv: "MCP_TOKEN" });
		});

		it("three times at most, then stops without writing anything", async () => {
			const dir = tmp();
			const { questions } = scripted(["0", "web", "?"]);
			await expect(capture(() => cmdInit([dir], questions))).rejects.toThrow("no usable answer after 3 tries");
			expect(existsSync(join(dir, "witnessbox.yaml"))).toBe(false);
			expect(existsSync(join(dir, "cases"))).toBe(false);
		});

		it("nothing when the suite already exists", async () => {
			const dir = tmp();
			writeFileSync(join(dir, "witnessbox.yaml"), "name: mine\n");
			const { asked, questions } = scripted([]);
			await expect(cmdInit([dir], questions)).rejects.toThrow("will not overwrite");
			expect(asked).toEqual([]);
		});
	});
});

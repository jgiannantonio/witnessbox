/**
 * witnessbox init: the starter suite it writes must load, validate and run as written.
 * Offline: the command target is the local fixture agent.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadCases, loadConfig } from "../src/case.js";
import { main } from "../src/cli.js";

const AGENT = resolve(__dirname, "fixtures/agent.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "wb-init-"));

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
		const none = await capture(() => main(["init", dir]));
		expect(none.code).toBe(2);
		expect(none.err).toContain("exactly one of --command, --http, --stdio, --url");
		const two = await capture(() => main(["init", dir, "--command", "node a.mjs", "--http", "https://x.example"]));
		expect(two.code).toBe(2);
		expect(two.err).toContain("got --command, --http");
		const bearer = await capture(() => main(["init", dir, "--command", "node a.mjs", "--bearer-env", "T"]));
		expect(bearer.code).toBe(2);
		const notUrl = await capture(() => main(["init", dir, "--http", "api.example.com"]));
		expect(notUrl.code).toBe(2);
		expect(existsSync(join(dir, "witnessbox.yaml"))).toBe(false);
	});
});

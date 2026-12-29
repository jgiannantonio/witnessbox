/** The `start:` list: processes launched for a run. Everything is local, on 127.0.0.1. */
import { existsSync, mkdtempSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startAll } from "../src/start.js";
import type { StartSpec } from "../src/types.js";
import { json, startPlainServer } from "./helpers/plain-http.js";

const tmp = () => mkdtempSync(join(tmpdir(), "wb-start-"));

/** A port nothing listens on: bound once, then released. */
async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
	const { port } = s.address() as AddressInfo;
	await new Promise<void>((resolve) => s.close(() => resolve()));
	return port;
}

/** Writes `marker` to show it ran, then answers "ours" on `port`. */
function serverSpec(cwd: string, port: number): StartSpec {
	const script = `
		require("node:fs").writeFileSync("marker", "");
		require("node:http").createServer((q, r) => r.end("ours")).listen(${port}, "127.0.0.1");`;
	return { argv: [process.execPath, "-e", script], cwd, waitFor: `http://127.0.0.1:${port}/health` };
}

describe("startAll", () => {
	it("starts a process, waits until it answers, and stops it", async () => {
		const port = await freePort();
		const url = `http://127.0.0.1:${port}/`;
		const started = await startAll([serverSpec(tmp(), port)]);
		try {
			expect(await (await fetch(url)).text()).toBe("ours");
		} finally {
			await started.stop();
		}
		await expect(fetch(url)).rejects.toThrow();
	});

	it("refuses when another server already answers wait_for, before starting anything", async () => {
		// Any answer counts, as it does while polling: a 500 is still somebody else's server.
		const other = await startPlainServer((_req, res) => json(res, 500, { from: "leftover" }));
		const first = tmp();
		const second = tmp();
		try {
			const taken = serverSpec(second, Number(new URL(other.url).port));
			await expect(startAll([serverSpec(first, await freePort()), taken])).rejects.toThrow(
				/\/health already answers before this process was started/,
			);
		} finally {
			await other.close();
		}
		expect(existsSync(join(first, "marker"))).toBe(false);
		expect(existsSync(join(second, "marker"))).toBe(false);
	});

	it("lets two entries wait for the same URL", async () => {
		const port = await freePort();
		const dir = tmp();
		const helper: StartSpec = {
			argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
			cwd: dir,
			waitFor: `http://127.0.0.1:${port}/health`,
		};
		const started = await startAll([serverSpec(dir, port), helper]);
		await started.stop();
	});
});

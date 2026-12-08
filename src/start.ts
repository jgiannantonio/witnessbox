/**
 * Processes a suite needs during a run (e.g. the local server under test): started before the first
 * case, polled until `wait_for` answers, stopped when the run ends.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { inheritedEnv } from "./client.js";
import { envRefs, expandEnv } from "./template.js";
import type { StartSpec } from "./types.js";

export const DEFAULT_START_TIMEOUT_MS = 15_000;

export interface Started {
	stop(): Promise<void>;
}

export function startEnvNames(specs: readonly StartSpec[]): string[] {
	return specs.flatMap((s) => Object.values(s.env ?? {}).flatMap(envRefs));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function stopChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => {
		const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
		child.once("exit", () => {
			clearTimeout(kill);
			resolve();
		});
		child.kill("SIGTERM");
	});
}

async function startOne(spec: StartSpec, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
	const childEnv: Record<string, string> = { ...inheritedEnv(env) };
	for (const [k, v] of Object.entries(spec.env ?? {})) childEnv[k] = expandEnv(v, env, `start ${spec.argv.join(" ")}`);
	const [cmd, ...args] = spec.argv;
	const child = spawn(cmd as string, args, { cwd: spec.cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
	let tail = "";
	const keep = (d: string) => {
		tail = (tail + d).slice(-2000);
	};
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdout?.on("data", keep);
	child.stderr?.on("data", keep);
	let failed: string | null = null;
	child.on("error", (err) => {
		failed = err.message;
	});
	child.on("exit", (code, signal) => {
		failed ??= `exited with ${code ?? signal}`;
	});
	const label = spec.argv.join(" ");
	const deadline = Date.now() + (spec.timeoutMs ?? DEFAULT_START_TIMEOUT_MS);
	const why = () => `${failed ?? "timed out"}${tail.trim() ? `\noutput: ${tail.trim()}` : ""}`;
	if (!spec.waitFor) {
		await sleep(200);
		if (failed) throw new Error(`start ${label}: ${why()}`);
		return child;
	}
	while (Date.now() < deadline) {
		if (failed) throw new Error(`start ${label}: ${why()}`);
		try {
			await fetch(spec.waitFor, { signal: AbortSignal.timeout(1000) });
			return child;
		} catch {
			await sleep(100);
		}
	}
	await stopChild(child);
	throw new Error(
		`start ${label}: ${spec.waitFor} did not answer within ${spec.timeoutMs ?? DEFAULT_START_TIMEOUT_MS} ms (${why()})`,
	);
}

/** Start every process in order; if one fails, stop the ones already running and rethrow. */
export async function startAll(specs: readonly StartSpec[], env: NodeJS.ProcessEnv = process.env): Promise<Started> {
	const children: ChildProcess[] = [];
	const stop = async () => {
		for (const c of children.reverse()) await stopChild(c);
	};
	try {
		for (const s of specs) children.push(await startOne(s, env));
	} catch (err) {
		await stop();
		throw err;
	}
	return { stop };
}

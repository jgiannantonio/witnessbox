/**
 * Command target: run a local CLI or script once per case (agents, scripts, products written in any
 * language). The case is passed through argv placeholders and/or stdin; the answer is stdout, or the
 * value at `extract` when stdout is JSON. No shell is involved.
 */
import { spawn } from "node:child_process";
import { inheritedEnv } from "../client.js";
import { parseJsonOrNull } from "../http-request.js";
import { envRefs, expandEnv, fillString } from "../template.js";
import type { CaseSpec, TargetSpec } from "../types.js";
import {
	answerSubject,
	caseLookup,
	extractAnswer,
	requestOutcome,
	type Target,
	type TargetCaseResult,
	type TargetContext,
	type TargetInfo,
} from "./adapter.js";

type CommandSpec = Extract<TargetSpec, { kind: "command" }>;

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

interface Exec {
	stdout: string;
	stderr: string;
	code: number | null;
	timedOut: boolean;
	spawnError?: string;
	elapsedMs: number;
}

export function execCommand(
	argv: string[],
	opts: { cwd: string; env: Record<string, string>; stdin?: string; timeoutMs: number },
): Promise<Exec> {
	const started = performance.now();
	return new Promise((resolve) => {
		const [cmd, ...args] = argv;
		const child = spawn(cmd as string, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let spawnError: string | undefined;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
			// SIGKILL reaches only the command itself. A process it started (behind `npx`, `uv run` or
			// `sh -c`) inherits these pipes, and "close" would wait for that process to end too.
			child.stdout.destroy();
			child.stderr.destroy();
		}, opts.timeoutMs);
		// Decode as streams, so a multi-byte character split across two chunks is not mangled.
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (d: string) => {
			stdout += d;
		});
		child.stderr.on("data", (d: string) => {
			stderr = (stderr + d).slice(-4000);
		});
		child.on("error", (err) => {
			spawnError = err.message;
		});
		child.stdin.on("error", () => {
			// the command may exit without reading stdin
		});
		child.stdin.end(opts.stdin ?? "");
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({
				stdout,
				stderr,
				code,
				timedOut,
				...(spawnError ? { spawnError } : {}),
				elapsedMs: Math.round(performance.now() - started),
			});
		});
	});
}

export class CommandTarget implements Target {
	readonly kind = "command" as const;
	constructor(readonly spec: CommandSpec) {}

	get name(): string {
		return this.spec.name;
	}

	info(): TargetInfo {
		return {
			name: this.name,
			kind: this.kind,
			description: `command: ${this.spec.argv.join(" ")}`,
			...(this.spec.label ? { label: this.spec.label } : {}),
		};
	}

	envNames(): string[] {
		return Object.values(this.spec.env ?? {}).flatMap(envRefs);
	}

	async runCase(c: CaseSpec, ctx: TargetContext): Promise<TargetCaseResult> {
		const lookup = caseLookup(c);
		let argv: string[];
		let stdin: string | undefined;
		try {
			argv = this.spec.argv.map((a) => fillString(a, lookup));
			stdin = this.spec.stdin !== undefined ? fillString(this.spec.stdin, lookup) : undefined;
		} catch (err) {
			return { outcomes: [], subject: null, error: err instanceof Error ? err.message : String(err) };
		}
		const env: Record<string, string> = { ...inheritedEnv(ctx.env) };
		for (const [k, v] of Object.entries(this.spec.env ?? {})) env[k] = expandEnv(v, ctx.env, `target ${this.name}`);
		const timeoutMs = this.spec.timeoutMs ?? ctx.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
		const r = await execCommand(argv, {
			cwd: this.spec.cwd,
			env,
			...(stdin !== undefined ? { stdin } : {}),
			timeoutMs,
		});
		if (r.spawnError) return { outcomes: [], subject: null, error: `could not start ${argv[0]}: ${r.spawnError}` };
		const rawJson = parseJsonOrNull(r.stdout);
		const common = {
			tool: "command",
			args: { argv, ...(stdin !== undefined ? { stdin } : {}) },
			rawText: r.stdout,
			rawJson,
			elapsedMs: r.elapsedMs,
			meta: { exit_code: r.code, ...(r.stderr ? { stderr: r.stderr } : {}) },
		};
		const tail = r.stderr.trim().slice(-300);
		let outcome: ReturnType<typeof requestOutcome>;
		if (r.timedOut) outcome = requestOutcome({ ...common, transportError: `timed out after ${timeoutMs} ms` });
		else if (r.code !== 0)
			outcome = requestOutcome({ ...common, failure: `exit code ${r.code}${tail ? `: ${tail}` : ""}` });
		else {
			const view = extractAnswer(r.stdout.trimEnd(), rawJson, this.spec.extract);
			outcome =
				"failure" in view ? requestOutcome({ ...common, failure: view.failure }) : requestOutcome({ ...common, view });
		}
		return { outcomes: [{ id: "answer", outcome }], subject: answerSubject(outcome) };
	}
}

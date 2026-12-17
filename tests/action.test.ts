/**
 * The GitHub Action (action.yml): its pinned version, and its run script executed locally with bash
 * against the offline library-hours example, the way the composite step runs it on a runner.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { VERSION } from "../src/cli.js";

const ROOT = resolve(__dirname, "..");
const CLI = join(ROOT, "dist/cli.js");
const EXAMPLE = join(ROOT, "examples/library-hours");

interface ActionStep {
	id?: string;
	shell?: string;
	env?: Record<string, string>;
	run?: string;
}
interface Action {
	inputs: Record<string, { default?: string }>;
	outputs: Record<string, { value: string }>;
	runs: { using: string; steps: ActionStep[] };
}

const action = parse(readFileSync(join(ROOT, "action.yml"), "utf8")) as Action;
const step = action.runs.steps.find((s) => s.id === "run") as ActionStep;

function runAction(inputs: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "wb-action-"));
	const summary = join(dir, "summary.md");
	const output = join(dir, "output.txt");
	writeFileSync(summary, "");
	writeFileSync(output, "");
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? dir,
		GITHUB_STEP_SUMMARY: summary,
		GITHUB_OUTPUT: output,
	};
	// Map each input to its WB_* variable the way the step's env: block does.
	for (const [name, expr] of Object.entries(step.env ?? {})) {
		const input = /inputs\.([\w-]+)/.exec(expr)?.[1] as string;
		env[name] = inputs[input] ?? action.inputs[input]?.default ?? "";
	}
	const r = spawnSync("bash", ["-c", step.run as string], { cwd: ROOT, env, encoding: "utf8" });
	const outputs = Object.fromEntries(
		readFileSync(output, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
	);
	return { code: r.status, summary: readFileSync(summary, "utf8"), outputs, dir };
}

describe("action.yml", () => {
	it("is a composite action whose default version is this release", () => {
		expect(action.runs.using).toBe("composite");
		expect(step.shell).toBe("bash");
		expect(action.inputs.version?.default).toBe(VERSION);
	});

	it("passes inputs to the script only through env, never inline", () => {
		expect(step.run).not.toContain("${{");
		for (const name of Object.keys(action.inputs)) {
			expect(Object.values(step.env ?? {})).toContain(`\${{ inputs.${name} }}`);
		}
		for (const o of Object.values(action.outputs)) expect(o.value).toMatch(/^\$\{\{ steps\.run\.outputs\./);
	});

	it("passes with known failures accepted, and writes the scorecard to the job summary", () => {
		const out = join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run");
		const r = runAction({
			suite: EXAMPLE,
			"known-failures": join(EXAMPLE, "known-failures.yaml"),
			out,
			cli: CLI,
		});
		expect(r.code).toBe(0);
		expect(r.outputs).toEqual({ verdict: "pass", "exit-code": "0", scorecard: join(out, "scorecard.md") });
		expect(r.summary).toBe(readFileSync(join(out, "scorecard.md"), "utf8"));
		expect(r.summary).toContain("Gate: PASS");
	});

	it("fails the step on new failures, and passes extra args through", () => {
		const out = join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run");
		const r = runAction({ suite: EXAMPLE, out, cli: CLI, args: "--max-source-age-days 3650 --html" });
		expect(r.code).toBe(1);
		expect(r.outputs.verdict).toBe("fail");
		expect(r.outputs["exit-code"]).toBe("1");
		expect(r.summary).toContain("Gate: FAIL");
		expect(existsSync(join(out, "scorecard.html"))).toBe(true);
	});

	it("reports an error without a stale scorecard when the run cannot start", () => {
		const out = join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run");
		runAction({ suite: EXAMPLE, out, cli: CLI });
		const r = runAction({ suite: join(EXAMPLE, "no-such-suite"), out, cli: CLI });
		expect(r.code).toBe(2);
		expect(r.outputs).toEqual({ verdict: "error", "exit-code": "2", scorecard: "" });
		expect(r.summary).toContain("stopped with exit 2 (error) before writing a scorecard");
	});
});

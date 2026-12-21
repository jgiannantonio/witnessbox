/**
 * The GitHub Action (action.yml): its pinned version, and its run script executed locally with bash
 * against the offline library-hours example, the way the composite step runs it on a runner.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

function runAction(inputs: Record<string, string>, extraEnv: Record<string, string> = {}) {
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
		...extraEnv,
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
	return { code: r.status, stdout: r.stdout, summary: readFileSync(summary, "utf8"), outputs, dir };
}

/**
 * A stand-in `gh` on PATH: logs each call, keeps the body file it was given, prints FAKE_GH_LIST for
 * the comment listing, and fails every call when FAKE_GH_FAIL is set.
 */
function fakeGh(opts: { list?: string; fail?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "wb-fake-gh-"));
	const log = join(dir, "calls.log");
	const bodyCopy = join(dir, "body.md");
	writeFileSync(
		join(dir, "gh"),
		[
			"#!/usr/bin/env bash",
			'echo "token=$GH_TOKEN $*" >> "$FAKE_GH_LOG"',
			'for a in "$@"; do case "$a" in body=@*) cp "${a#body=@}" "$FAKE_GH_BODY" ;; esac; done',
			'if [ -n "${FAKE_GH_FAIL:-}" ]; then echo "HTTP 403: Resource not accessible by integration" >&2; exit 1; fi',
			'case "$*" in *"-X "*) echo "{}" ;; *) printf "%s" "${FAKE_GH_LIST:-}" ;; esac',
			"",
		].join("\n"),
	);
	chmodSync(join(dir, "gh"), 0o755);
	const env: Record<string, string> = {
		PATH: `${dir}:${process.env.PATH ?? ""}`,
		FAKE_GH_LOG: log,
		FAKE_GH_BODY: bodyCopy,
		FAKE_GH_LIST: opts.list ?? "",
		GITHUB_REPOSITORY: "octo/widgets",
	};
	if (opts.fail) env.FAKE_GH_FAIL = "1";
	const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
	const body = () => readFileSync(bodyCopy, "utf8");
	return { env, calls, body };
}

function eventFile(payload: object) {
	const file = join(mkdtempSync(join(tmpdir(), "wb-event-")), "event.json");
	writeFileSync(file, JSON.stringify(payload));
	return file;
}

const PASSING = () => ({
	suite: EXAMPLE,
	"known-failures": join(EXAMPLE, "known-failures.yaml"),
	out: join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run"),
	cli: CLI,
});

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

	it("gates on min-pass-rate instead of zero new failures when it is set", () => {
		// Without known failures this suite has new failures (see above), but 87.5% of its checks pass.
		const out = () => join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run");
		const above = runAction({ suite: EXAMPLE, out: out(), cli: CLI, "min-pass-rate": "0.5" });
		expect(above.code).toBe(0);
		expect(above.outputs.verdict).toBe("pass");
		expect(above.summary).toContain("Gate: PASS");

		const below = runAction({ suite: EXAMPLE, out: out(), cli: CLI, "min-pass-rate": "1" });
		expect(below.code).toBe(1);
		expect(below.outputs.verdict).toBe("fail");
		expect(below.summary).toContain("is below 100.0%");
	});

	it("reports an error, not a pass, for a min-pass-rate that is not a number", () => {
		const out = join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run");
		const r = runAction({ suite: EXAMPLE, out, cli: CLI, "min-pass-rate": "abc" });
		expect(r.code).toBe(2);
		expect(r.outputs).toEqual({ verdict: "error", "exit-code": "2", scorecard: "" });
	});

	it("reports an error without a stale scorecard when the run cannot start", () => {
		const out = join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run");
		runAction({ suite: EXAMPLE, out, cli: CLI });
		const r = runAction({ suite: join(EXAMPLE, "no-such-suite"), out, cli: CLI });
		expect(r.code).toBe(2);
		expect(r.outputs).toEqual({ verdict: "error", "exit-code": "2", scorecard: "" });
		expect(r.summary).toContain("stopped with exit 2 (error) before writing a scorecard");
	});

	describe("comment", () => {
		const pr = () => eventFile({ pull_request: { number: 7 } });

		it("is off by default: no gh call even on a pull request", () => {
			const gh = fakeGh();
			const r = runAction(PASSING(), { ...gh.env, GITHUB_EVENT_PATH: pr() });
			expect(action.inputs.comment?.default).toBe("false");
			expect(r.code).toBe(0);
			expect(gh.calls()).toEqual([]);
		});

		it("posts the scorecard on the pull request with the given token", () => {
			const gh = fakeGh();
			const inputs = { ...PASSING(), comment: "true", "github-token": "tok-123" };
			const r = runAction(inputs, { ...gh.env, GITHUB_EVENT_PATH: pr() });
			expect(r.code).toBe(0);
			const calls = gh.calls();
			expect(calls).toHaveLength(2);
			expect(calls[0]).toContain("token=tok-123 api --paginate repos/octo/widgets/issues/7/comments");
			expect(calls[1]).toContain("token=tok-123 api -X POST repos/octo/widgets/issues/7/comments");
			const body = gh.body();
			expect(body.split("\n")[0]).toBe(`<!-- witnessbox-scorecard: ${EXAMPLE} -->`);
			expect(body).toContain("Gate: PASS");
			expect(body.slice(body.indexOf("\n") + 1)).toBe(readFileSync(join(inputs.out, "scorecard.md"), "utf8"));
		});

		it("edits its earlier comment for the same suite instead of adding another", () => {
			const list = `11\tLooks good to me\n42\t<!-- witnessbox-scorecard: ${EXAMPLE} -->\n43\t<!-- witnessbox-scorecard: other/suite -->\n`;
			const gh = fakeGh({ list });
			const r = runAction(
				{ ...PASSING(), comment: "true", "github-token": "tok" },
				{ ...gh.env, GITHUB_EVENT_PATH: pr() },
			);
			expect(r.code).toBe(0);
			expect(gh.calls()[1]).toContain("api -X PATCH repos/octo/widgets/issues/comments/42");
		});

		it("keeps the gate's exit code and only warns when the comment cannot be posted", () => {
			const gh = fakeGh({ fail: true });
			const out = join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run");
			const r = runAction(
				{ suite: EXAMPLE, out, cli: CLI, comment: "true", "github-token": "tok" },
				{ ...gh.env, GITHUB_EVENT_PATH: pr() },
			);
			expect(r.code).toBe(1);
			expect(r.outputs.verdict).toBe("fail");
			expect(r.stdout).toContain("::warning::Witnessbox: could not post the scorecard comment on pull request #7");
			expect(gh.body()).toContain("Gate: FAIL");
		});

		it("explains a run that stopped before writing a scorecard", () => {
			const gh = fakeGh();
			const out = join(mkdtempSync(join(tmpdir(), "wb-action-out-")), "run");
			const r = runAction(
				{ suite: join(EXAMPLE, "no-such-suite"), out, cli: CLI, comment: "true", "github-token": "tok" },
				{ ...gh.env, GITHUB_EVENT_PATH: pr() },
			);
			expect(r.code).toBe(2);
			expect(gh.body()).toContain("Witnessbox stopped with exit 2 (error) before writing a scorecard");
		});

		it.each(["True", "yes", "1"])("refuses %j before running anything: a typo must not turn it off", (value) => {
			const gh = fakeGh();
			const inputs = { ...PASSING(), comment: value, "github-token": "tok" };
			const r = runAction(inputs, { ...gh.env, GITHUB_EVENT_PATH: pr() });
			expect(r.code).toBe(2);
			expect(r.outputs).toEqual({ verdict: "error", "exit-code": "2", scorecard: "" });
			expect(r.stdout).toContain(`::error::Witnessbox: the comment input must be "true" or "false", not "${value}"`);
			expect(r.summary).toContain("Witnessbox did not run: the comment input must be");
			expect(existsSync(inputs.out)).toBe(false);
			expect(gh.calls()).toEqual([]);
		});

		it.each(["false", ""])("treats %j as off", (value) => {
			const gh = fakeGh();
			const r = runAction({ ...PASSING(), comment: value }, { ...gh.env, GITHUB_EVENT_PATH: pr() });
			expect(r.code).toBe(0);
			expect(r.outputs.verdict).toBe("pass");
			expect(gh.calls()).toEqual([]);
		});

		it("only notes it outside a pull request", () => {
			const gh = fakeGh();
			const push = eventFile({ ref: "refs/heads/main" });
			const r = runAction(
				{ ...PASSING(), comment: "true", "github-token": "tok" },
				{ ...gh.env, GITHUB_EVENT_PATH: push },
			);
			expect(r.code).toBe(0);
			expect(r.stdout).toContain("::notice::Witnessbox: comment is on, but this run is not for a pull request");
			expect(gh.calls()).toEqual([]);
		});
	});
});

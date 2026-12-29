/**
 * The shipped examples, run through the CLI exactly as the README shows. Each one starts its own
 * local server (127.0.0.1:4319 / 4320) through the suite's start: list; nothing leaves the machine.
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import type { Scorecard } from "../src/scorecard.js";

const EXAMPLES = resolve(__dirname, "../examples");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `wb-ex-${p}-`));

async function run(
	args: string[],
	env: Record<string, string> = {},
): Promise<{ code: number; out: string; card: Scorecard; dir: string }> {
	const dir = tmp("run");
	let out = "";
	const o = vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
		out += String(s);
		return true;
	});
	const e = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const saved = { ...process.env };
	Object.assign(process.env, env);
	try {
		const code = await main(["run", ...args, "--out", dir]);
		const card = JSON.parse(readFileSync(join(dir, "scorecard.json"), "utf8")) as Scorecard;
		return { code, out, card, dir };
	} finally {
		o.mockRestore();
		e.mockRestore();
		process.env = saved;
	}
}

function readTree(dir: string): string {
	let all = "";
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		all += e.isDirectory() ? readTree(p) : readFileSync(p, "utf8");
	}
	return all;
}

describe("examples/http-faq", () => {
	it("scores an HTTP bot, a CLI and recorded answers side by side; gates the HTTP bot", async () => {
		const { code, out, card } = await run([join(EXAMPLES, "http-faq")]);
		expect(code).toBe(1);
		expect(card.targets.map((t) => `${t.name}:${t.kind}`)).toEqual([
			"faq-bot:http",
			"faq-next:command",
			"baseline:file",
		]);
		expect(card.totals["faq-bot"]).toMatchObject({ checks_passed: 2, checks_failed: 2, cases_passed: 1 });
		expect(card.totals["faq-next"]).toMatchObject({ checks_passed: 4, checks_failed: 0, cases_passed: 2 });
		expect(card.totals["baseline"]).toMatchObject({ checks_passed: 3, checks_failed: 1, cases_passed: 1 });
		expect(card.gate?.regressions).toEqual(["dvd-late-fee/owes-4", "dvd-late-fee/not-old-rate"]);
		expect(out).toContain("| | faq-bot | faq-next | baseline |");
	});
});

describe("witnessbox record", () => {
	it("freezes a live target's answers into a file target", async () => {
		const out = join(tmp("rec"), "answers.yaml");
		const e = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const o = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		let code: number;
		try {
			code = await main([
				"record",
				join(EXAMPLES, "http-faq"),
				"--target",
				"faq-next",
				"--out",
				out,
				"--label",
				"Next",
			]);
		} finally {
			e.mockRestore();
			o.mockRestore();
		}
		expect(code).toBe(0);
		const saved = readFileSync(out, "utf8");
		expect(saved).toContain("label: Next");
		expect(saved).toContain("dvd-late-fee: DVDs are charged $1.00 per day late");
		const { card } = await run([join(EXAMPLES, "http-faq"), "--target", "faq-bot", "--baseline", out]);
		expect(card.targets.map((t) => t.name)).toEqual(["faq-bot", "baseline"]);
		expect(card.totals["baseline"]).toMatchObject({ checks_passed: 4, checks_failed: 0 });
	});
});

describe("examples/decision-engine", () => {
	it("grades typed decisions with probability checks and reports calibration", async () => {
		const { code, card, dir, out } = await run([join(EXAMPLES, "decision-engine")], {
			TYPESAFE_API_KEY: "mock-key-123",
		});
		expect(code).toBe(1);
		expect(card.totals["triage"]).toMatchObject({
			checks_passed: 8,
			checks_failed: 2,
			cases_passed: 3,
			cases_total: 4,
		});
		expect(card.calibration?.["triage"]).toMatchObject({ checks: 9, checks_passed: 7, points: 19 });
		expect(card.calibration?.["triage"]?.brier).toBeCloseTo(0.102, 3);
		expect(out).toContain("## Calibration");
		expect(readTree(dir)).not.toContain("mock-key-123");
	});

	it("is BLOCKED (exit 3) without the API key", async () => {
		const saved = process.env["TYPESAFE_API_KEY"];
		delete process.env["TYPESAFE_API_KEY"];
		const e = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(await main(["run", join(EXAMPLES, "decision-engine"), "--out", tmp("blocked")])).toBe(3);
		} finally {
			e.mockRestore();
			if (saved !== undefined) process.env["TYPESAFE_API_KEY"] = saved;
		}
	});

	it("uses the decision API as an opt-in yes/no judge", async () => {
		const off = await run([join(EXAMPLES, "decision-engine", "judge")]);
		expect(off.card.totals["drafted-replies"]).toMatchObject({ checks_passed: 1, checks_failed: 1, checks_skipped: 3 });
		const on = await run([join(EXAMPLES, "decision-engine", "judge"), "--http-judge"], {
			TYPESAFE_API_KEY: "mock-key-123",
		});
		expect(on.code).toBe(1);
		expect(on.card.totals["drafted-replies"]).toMatchObject({ checks_passed: 3, checks_failed: 2, checks_skipped: 0 });
		expect(on.card.gate?.regressions).toEqual(["outage-reply/no-cache-only-fix", "outage-reply/apologises"]);
	});
});

describe("--gate-target", () => {
	const suite = join(EXAMPLES, "http-faq");

	/** The command exits before writing a scorecard, so `run` above cannot be used. */
	async function refused(args: string[]): Promise<{ code: number; err: string; files: string[] }> {
		const dir = tmp("gate");
		let err = "";
		const o = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const e = vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
			err += String(s);
			return true;
		});
		try {
			return { code: await main(["run", suite, ...args, "--out", dir]), err, files: readdirSync(dir) };
		} finally {
			o.mockRestore();
			e.mockRestore();
		}
	}

	it.each([
		["a misspelled name", ["--target", "faq-next", "--gate-target", "faq-bto"], "faq-bto", "faq-next"],
		["a target --target left out", ["--target", "faq-next", "--gate-target", "faq-bot"], "faq-bot", "faq-next"],
		["a blank name", ["--target", "faq-next", "--gate-target", ""], "", "faq-next"],
		[
			"a misspelled name beside a target flag",
			["--command", "node -v", "--gate-target", "faq-bto"],
			"faq-bto",
			"product, faq-bot, faq-next, baseline",
		],
	])("refuses %s instead of gating another target", async (_what, args, name, targets) => {
		const { code, err, files } = await refused(args);
		expect(code).toBe(2);
		expect(err).toContain(`--gate-target "${name}" is not one of this run's targets (${targets})`);
		expect(files).toEqual([]);
	});

	it("gates a baseline added by --baseline to a --target run", async () => {
		const { code, card } = await run([
			suite,
			"--target",
			"faq-next",
			"--baseline",
			join(suite, "baseline.yaml"),
			"--gate-target",
			"baseline",
		]);
		expect(card.targets.filter((t) => t.gated).map((t) => t.name)).toEqual(["baseline"]);
		expect(code).toBe(1);
	});

	it("gates a recorded target when a target flag adds a live one", async () => {
		const { card } = await run([suite, "--command", "node -v", "--gate-target", "baseline"]);
		expect(card.targets.filter((t) => t.gated).map((t) => t.name)).toEqual(["baseline"]);
	});

	it("still moves the suite's own gate to the first target left by --target", async () => {
		const { code, card } = await run([suite, "--target", "faq-next"]);
		expect(card.targets.filter((t) => t.gated).map((t) => t.name)).toEqual(["faq-next"]);
		expect(code).toBe(0);
	});
});

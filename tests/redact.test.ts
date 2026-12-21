import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderHtml } from "../src/html.js";
import { containsSecret, makeRedactor } from "../src/redact.js";
import { assertNoLeaks } from "../src/runner.js";

// A password-style secret with every character JSON or HTML would escape.
const SECRET = `pa"ss\\w&rd<>'x`;

describe("redaction of escaped secrets", () => {
	it("masks a secret inside a JSON string and keeps the JSON valid", () => {
		const redact = makeRedactor([SECRET]);
		const out = redact(JSON.stringify({ env: { TOKEN: SECRET }, note: "ok" }, null, 2));
		expect(out).not.toContain(JSON.stringify(SECRET).slice(1, -1));
		expect(containsSecret(out, [SECRET])).toBe(false);
		expect(JSON.parse(out)).toEqual({ env: { TOKEN: 'pa"s…' }, note: "ok" });
	});

	it("masks a secret in HTML-escaped text", () => {
		const redact = makeRedactor([SECRET]);
		const html = "<td>pa&quot;ss\\w&amp;rd&lt;&gt;&#39;x</td>";
		expect(containsSecret(html, [SECRET])).toBe(true);
		const out = redact(html);
		expect(out).toBe("<td>pa&quot;s…</td>");
		expect(containsSecret(out, [SECRET])).toBe(false);
	});

	it("masks a secret that was JSON-escaped and then HTML-escaped", () => {
		const redact = makeRedactor([SECRET]);
		const inner = JSON.stringify(SECRET).slice(1, -1);
		const html = `<pre>${inner.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;")}</pre>`;
		expect(containsSecret(redact(html), [SECRET])).toBe(false);
	});

	it("uses the same escaping as the HTML scorecard", () => {
		const html = renderHtml({
			suite: "leak",
			witnessbox_version: "test",
			ran_at: "2026-12-21T00:00:00.000Z",
			max_source_age_days: 365,
			targets: [{ name: "product", kind: "command", description: `./bot --password '${SECRET}'` }],
			totals: {
				product: {
					checks_total: 0,
					checks_passed: 0,
					checks_failed: 0,
					checks_errored: 0,
					checks_skipped: 0,
					cases_passed: 0,
					cases_total: 0,
				},
			},
			cases: [],
			stale_checks: [],
		} as unknown as Parameters<typeof renderHtml>[0]);
		expect(html).not.toContain(SECRET);
		expect(containsSecret(html, [SECRET])).toBe(true);
		expect(containsSecret(makeRedactor([SECRET])(html), [SECRET])).toBe(false);
	});

	it("still masks plain secrets and short ones as before", () => {
		expect(makeRedactor(["s3cr3t-token-value"])('{"t":"s3cr3t-token-value"}')).toBe('{"t":"s3cr…"}');
		expect(makeRedactor(['a"bc'])('{"t":"a\\"bc"}')).toBe('{"t":"****"}');
	});
});

describe("assertNoLeaks", () => {
	it("refuses a run directory that holds a JSON-escaped secret", () => {
		const dir = mkdtempSync(join(tmpdir(), "wb-leak-"));
		try {
			writeFileSync(join(dir, "transcript.jsonl"), `${JSON.stringify({ token: SECRET })}\n`);
			expect(() => assertNoLeaks(dir, [SECRET])).toThrow(/survived redaction/);
			writeFileSync(join(dir, "transcript.jsonl"), `${makeRedactor([SECRET])(JSON.stringify({ token: SECRET }))}\n`);
			expect(() => assertNoLeaks(dir, [SECRET])).not.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

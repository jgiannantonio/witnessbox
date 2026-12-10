/**
 * The HTML scorecard: one self-contained file (no scripts, no external assets) with the
 * target-by-target grid, each check's source and age, and links to the saved responses behind
 * every verdict. Pure data in, a string out; links are relative to the run directory.
 */
import { gatedTarget, ratio, type Scorecard, type Tally } from "./scorecard.js";

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string): string => s.replace(/[&<>"']/g, (ch) => ESC[ch] as string);

/** Only http(s) sources become links: a case file must not be able to put a javascript: URL in the report. */
function sourceLink(url: string): string {
	try {
		const u = new URL(url);
		if (u.protocol === "http:" || u.protocol === "https:") return `<a href="${esc(u.href)}">${esc(u.host)}</a>`;
	} catch {
		// not a URL: show it as text
	}
	return esc(url);
}

/** A saved response, relative to the run directory (where scorecard.html is written). */
function responseHref(file: string): string | null {
	const parts = file.split(/[\\/]/);
	if (!file || /^[a-z][a-z0-9+.-]*:/i.test(file) || parts.some((p) => p === "" || p === "..")) return null;
	return parts.map(encodeURIComponent).join("/");
}

const STYLE = `body{font:14px/1.45 system-ui,sans-serif;margin:2rem auto;max-width:72rem;padding:0 1rem;color:#1b1b1b}
table{border-collapse:collapse;margin:.5rem 0 1rem}th,td{border:1px solid #ccc;padding:.3rem .5rem;text-align:left;vertical-align:top}
th{background:#f4f4f4}.pass{background:#e6f4ea}.fail{background:#fce8e6}.error{background:#fef7e0}.skipped{color:#666}
.stale{color:#a50e0e;font-weight:600}blockquote{margin:.5rem 0;padding-left:.75rem;border-left:3px solid #ccc;color:#444}
.detail{display:block;font-size:12px;color:#555}`;

const MARK: Record<string, string> = { pass: "✅ pass", fail: "❌ fail", error: "⚠️ error", skipped: "➖ n/a" };

export function renderHtml(card: Scorecard): string {
	const names = card.targets.map((t) => t.name);
	const gated = gatedTarget(card);
	const out: string[] = [];
	const tr = (cells: string[], tag = "td"): string => `<tr>${cells.map((c) => `<${tag}>${c}</${tag}>`).join("")}</tr>`;
	out.push(
		"<!doctype html>",
		'<html lang="en"><head><meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		`<title>Witnessbox scorecard: ${esc(card.suite)}</title><style>${STYLE}</style></head><body>`,
		`<h1>Witnessbox scorecard: ${esc(card.suite)}</h1>`,
		`<p>Run: ${esc(card.ran_at)}. Links to saved responses are relative to this run directory.</p><ul>`,
	);
	for (const t of card.targets) {
		const extra = [t.label ?? "", t.model ? `(${t.model})` : "", t.recorded_at ? `recorded ${t.recorded_at}` : ""];
		out.push(
			`<li><strong>${esc(t.name)}</strong> (${esc(t.kind)}${t.gated ? ", gated" : ""}): <code>${esc(t.description)}</code> ${esc(extra.filter(Boolean).join(" "))}</li>`,
		);
	}
	out.push("</ul>");
	if (card.unknown_keys?.length)
		out.push(
			`<p>Warning: ${card.unknown_keys.length} unknown key(s) in the suite files were ignored (--allow-unknown-keys): ${esc(card.unknown_keys.join(", "))}</p>`,
		);
	out.push("<table>", tr(["", ...names.map(esc)], "th"));
	const totals = names.map((n) => card.totals[n] as Tally);
	out.push(tr(["Cases passed", ...totals.map((t) => `${t.cases_passed}/${t.cases_total}`)]));
	out.push(tr(["Checks passed", ...totals.map(ratio)]));
	out.push(tr(["Checks failed", ...totals.map((t) => String(t.checks_failed))]));
	out.push(tr(["Checks n/a or skipped", ...totals.map((t) => String(t.checks_skipped))]));
	out.push(tr(["Checks errored", ...totals.map((t) => String(t.checks_errored))]), "</table>");

	if (card.gate) {
		const g = card.gate;
		out.push(
			`<p><strong>Gate: ${esc(g.verdict)}</strong> for ${esc(gated)}${g.reason ? ` (${esc(g.reason)})` : ""}</p>`,
		);
		if (g.regressions.length) out.push(`<p>New failures: ${esc(g.regressions.join(", "))}</p>`);
		if (g.known.length) out.push(`<p>Known failures (accepted): ${esc(g.known.join(", "))}</p>`);
		if (g.fixed.length) out.push(`<p>Known failures now passing: ${esc(g.fixed.join(", "))}</p>`);
	}

	for (const c of card.cases) {
		out.push(`<h2 id="${esc(c.id)}">${esc(c.id)}: ${esc(c.title)}</h2>`, `<blockquote>${esc(c.task)}</blockquote>`);
		const statusCells = names.map((n) => {
			const row = c.targets[n];
			const links = (row?.calls ?? [])
				.map((x) => {
					const href = x.response_file ? responseHref(x.response_file) : null;
					return href ? `<a href="${esc(href)}">${esc(x.id)}</a>` : "";
				})
				.filter(Boolean);
			const err = row?.error ? `<span class="detail">${esc(row.error)}</span>` : "";
			return `${esc(row?.status ?? "")}${links.length ? `<span class="detail">saved: ${links.join(", ")}</span>` : ""}${err}`;
		});
		out.push("<table>", tr(["Check", "Expected fact", "Source", "Age", ...names.map(esc)], "th"));
		out.push(tr(["<em>case</em>", "", "", "", ...statusCells]));
		for (const ch of c.checks) {
			const cells = names.map((n) => {
				const r = ch.results[n];
				if (!r) return "";
				const why = r.status === "fail" || r.status === "error" ? `<span class="detail">${esc(r.detail)}</span>` : "";
				return `<span class="${esc(r.status)}">${MARK[r.status] ?? esc(r.status)}</span>${why}`;
			});
			const age = `${ch.source_age_days} d${ch.stale ? ' <span class="stale">stale</span>' : ""}`;
			out.push(
				tr([esc(ch.id), esc(ch.fact), `${sourceLink(ch.source.url)} (as of ${esc(ch.source.as_of)})`, age, ...cells]),
			);
		}
		out.push("</table>");
	}

	if (card.stale_checks.length) {
		out.push(
			"<h2>Stale sources</h2>",
			`<p>These checks cite a source read more than ${card.max_source_age_days} days before this run:</p><ul>`,
			...card.stale_checks.map((k) => `<li>${esc(k)}</li>`),
			"</ul>",
		);
	}
	out.push("</body></html>");
	return `${out.join("\n")}\n`;
}

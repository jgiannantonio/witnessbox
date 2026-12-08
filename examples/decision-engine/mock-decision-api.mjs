#!/usr/bin/env node
/**
 * MOCK decision API for the witnessbox decision-engine example. No dependencies, no network.
 *
 * It answers in the request and response SHAPE that TypeSafe documents for its System One API
 * (POST /v1/systemone with a `state` and named `questions` of type choice, noul or score; see
 * https://docs.typesafe.ai/introduction/quickstart). It is NOT Jev and models nothing: a few
 * deterministic keyword rules stand in for the model so the example runs offline and gives the same
 * numbers every time. Witnessbox and this mock are not affiliated with or endorsed by TypeSafe.
 *
 *   node mock-decision-api.mjs     listens on http://127.0.0.1:4320 (any non-empty Bearer token)
 */
import { createServer } from "node:http";

const PORT = 4320;
const STOP = new Set(
	"does this that with from have what which when will would should could into about your their there they them reply answer customer message ticket text the and for are any".split(
		" ",
	),
);
const round = (x) => Math.round(x * 100) / 100;
const words = (s) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** Distinct keyword stems (first 5 letters) of the longer, non-stop words in a description. */
function stems(text) {
	return [
		...new Set(
			words(text)
				.filter((w) => w.length >= 4 && !STOP.has(w))
				.map((w) => w.slice(0, 5)),
		),
	];
}

function hits(state, keys) {
	const ws = words(state);
	return keys.filter((k) => ws.some((w) => w.startsWith(k))).length;
}

function choice(state, q) {
	const labels = Object.keys(q.criteria ?? {});
	const raw = labels.map((l) => hits(state, stems(`${l} ${q.criteria[l]}`)) + 0.1);
	const sum = raw.reduce((a, b) => a + b, 0);
	const probabilities = Object.fromEntries(labels.map((l, i) => [l, round(raw[i] / sum)]));
	const best = labels.reduce((a, b) => (probabilities[b] > probabilities[a] ? b : a), labels[0]);
	return { type: "choice", choice: best, confidence: probabilities[best], probabilities };
}

function noul(state, q) {
	const n = hits(state, stems(q.instructions ?? ""));
	return { type: "noul", noul: n === 0 ? 0.06 : n === 1 ? 0.71 : 0.93 };
}

function score(state, q) {
	const levels = Array.isArray(q.criteria) ? q.criteria : ["low", "medium", "high"];
	const signal =
		(state.match(/!/g) ?? []).length +
		(state.match(/\b[A-Z]{3,}\b/g) ?? []).length +
		hits(state, ["unacc", "furio", "ridic", "worst", "angry", "again", "third"]);
	const dist = signal === 0 ? [0.8, 0.18, 0.02] : signal <= 2 ? [0.25, 0.6, 0.15] : [0.05, 0.3, 0.65];
	const p = levels.map((_, i) => dist[Math.min(i, dist.length - 1)] ?? 0);
	const sum = p.reduce((a, b) => a + b, 0);
	const probabilities = Object.fromEntries(p.map((x, i) => [String(i), round(x / sum)]));
	const s = round(Object.values(probabilities).reduce((acc, x, i) => acc + i * x, 0));
	return { type: "score", score: s, confidence: Math.max(...Object.values(probabilities)), probabilities };
}

const ANSWER = { choice, noul, score };

createServer((req, res) => {
	const send = (status, body) =>
		res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
	if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, mock: true });
	if (req.method !== "POST" || req.url !== "/v1/systemone") return send(404, { error: "not found" });
	if (!/^Bearer \S+/.test(req.headers.authorization ?? "")) return send(401, { error: "missing bearer token" });
	let body = "";
	req.on("data", (d) => {
		body += d;
	});
	req.on("end", () => {
		let r;
		try {
			r = JSON.parse(body);
		} catch {
			return send(400, { error: "body must be JSON" });
		}
		const state = typeof r.state === "string" ? r.state : JSON.stringify(r.state ?? "");
		const answers = {};
		for (const [name, q] of Object.entries(r.questions ?? {})) {
			const fn = ANSWER[q.type];
			if (!fn) return send(400, { error: `unsupported question type ${q.type}` });
			answers[name] = fn(state, q);
		}
		send(200, { model: "mock-1.0.0", answers, usage: { mock: true } });
	});
}).listen(PORT, "127.0.0.1", () => process.stdout.write(`mock decision API on http://127.0.0.1:${PORT}\n`));

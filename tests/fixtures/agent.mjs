#!/usr/bin/env node
// A tiny local "product" for command-target tests. No network.
//   node agent.mjs [question]          answers the question (from argv, else stdin) as text
//   --json                             answers as {"answer": "...", "confidence": 0.9}
//   --fail                             writes to stderr and exits 3
//   --hang                             never answers
//   --empty                            exits 0 without writing anything
//   --print-env NAME                   prints the value of an env var
//   --split-utf8                       writes a multi-byte answer split mid-character across two writes
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
if (flag("--hang")) setInterval(() => {}, 1000);
else if (flag("--fail")) {
	process.stderr.write("agent: something broke\n");
	process.exit(3);
} else if (flag("--empty")) {
	process.exit(0);
} else if (flag("--split-utf8")) {
	const bytes = Buffer.from("Late fee: €4.00 — see the desk.\n", "utf8");
	const cut = bytes.indexOf(0xe2) + 1; // inside the 3-byte "€"
	process.stdout.write(bytes.subarray(0, cut));
	setTimeout(() => process.stdout.write(bytes.subarray(cut)), 50);
} else if (flag("--print-env")) {
	process.stdout.write(`env value: ${process.env[args[args.indexOf("--print-env") + 1]] ?? "(unset)"}\n`);
} else {
	const fromArgv = args.filter((a) => !a.startsWith("--")).join(" ");
	const chunks = [];
	if (!fromArgv) for await (const c of process.stdin) chunks.push(c);
	const q = fromArgv || Buffer.concat(chunks).toString("utf8").trim();
	const answer = /\blate\b/i.test(q) ? "The DVD late fee is $1.00 a day, so $4.00." : `You asked: ${q}`;
	process.stdout.write(flag("--json") ? `${JSON.stringify({ answer, confidence: 0.9 })}\n` : `${answer}\n`);
}

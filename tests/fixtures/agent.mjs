#!/usr/bin/env node
// A tiny local "product" for command-target tests. No network.
//   node agent.mjs [question]          answers the question (from argv, else stdin) as text
//   --json                             answers as {"answer": "...", "confidence": 0.9}
//   --fail                             writes to stderr and exits 3
//   --hang                             never answers
//   --print-env NAME                   prints the value of an env var
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
if (flag("--hang")) setInterval(() => {}, 1000);
else if (flag("--fail")) {
	process.stderr.write("agent: something broke\n");
	process.exit(3);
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

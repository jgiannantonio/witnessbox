/**
 * `witnessbox init`: write a starter suite (witnessbox.yaml and one example case) for one target.
 *
 * Values are written as JSON strings, which YAML reads back unchanged, so a command or URL with
 * quotes, colons or `#` cannot break the file.
 */

/** The target a new suite starts with. Paths and commands are as the user typed them. */
export type InitTarget =
	| { kind: "command"; argv: string[]; cwd?: string }
	| { kind: "http"; url: string }
	| { kind: "stdio"; argv: string[]; cwd?: string }
	| { kind: "mcp-http"; url: string; bearerEnv?: string; headers?: Record<string, string> };

export interface InitOptions {
	name: string;
	target: InitTarget;
	/** A second target to score beside the product, named `baseline`. */
	baseline?: InitTarget;
	/** The `as_of` date written on the example check, YYYY-MM-DD. */
	today: string;
}

const q = (s: string) => JSON.stringify(s);
const list = (xs: string[]) => `[${xs.map(q).join(", ")}]`;

function targetYaml(t: InitTarget): string[] {
	switch (t.kind) {
		case "command": {
			const placeholder = t.argv.some((a) => a.includes("{{"));
			return [
				"    command:",
				`      argv: ${list(t.argv)}`,
				...(placeholder ? [] : ['      stdin: "{{task}}"                   # the task arrives on stdin']),
				...(t.cwd ? [`      cwd: ${q(t.cwd)}`] : []),
				"      timeout_ms: 60000",
			];
		}
		case "http":
			return [
				"    http:",
				`      url: ${q(t.url)}`,
				"      method: POST",
				'      body: { question: "{{task}}" }    # the request your API expects',
				"      # extract: $.answer                # the answer's JSONPath, if the response is JSON",
				'      # headers: { Authorization: "Bearer ${API_TOKEN}" }',
			];
		case "stdio": {
			const [command, ...args] = t.argv;
			return [
				"    mcp:",
				"      stdio:",
				`        command: ${q(command ?? "")}`,
				`        args: ${list(args)}`,
				...(t.cwd ? [`        cwd: ${q(t.cwd)}`] : []),
			];
		}
		case "mcp-http": {
			const headers = Object.entries(t.headers ?? {});
			return [
				"    mcp:",
				"      http:",
				`        url: ${q(t.url)}`,
				...(t.bearerEnv ? [`        bearer_env: ${q(t.bearerEnv)}`] : []),
				...(headers.length ? [`        headers: { ${headers.map(([k, v]) => `${q(k)}: ${q(v)}`).join(", ")} }`] : []),
			];
		}
	}
}

export function configYaml(o: InitOptions): string {
	return [
		"# Written by witnessbox init. Add more targets (a baseline, last release) under targets:.",
		`name: ${q(o.name)}`,
		"cases: cases",
		"max_source_age_days: 90",
		"targets:",
		"  - name: product",
		...targetYaml(o.target),
		...(o.baseline ? ["  - name: baseline", ...targetYaml(o.baseline)] : []),
		"",
	].join("\n");
}

export function exampleCaseYaml(o: InitOptions): string {
	const mcp = [o.target, o.baseline].some((t) => t?.kind === "stdio" || t?.kind === "mcp-http");
	return [
		"# An example case. Replace the task, the fact, its source and the check with a real one:",
		"# a question a real user asked, and one fact a correct answer must contain.",
		"id: example",
		"title: Example question",
		"task: What are your opening hours on Saturday?",
		...(mcp
			? [
					"calls:                                    # MCP targets run these tool calls in order",
					"  - id: answer",
					"    tool: replace_with_a_tool             # list tools: witnessbox call <suite-dir> --transcript .witnessbox/call --list",
					"    args: {}",
				]
			: []),
		"checks:",
		"  - id: mentions-saturday",
		"    fact: Replace with one fact a correct answer must state.",
		"    source:",
		'      url: "https://example.com/replace-with-the-page-you-read"',
		`      as_of: ${q(o.today)}                # the day you last read that page`,
		'    grader: { type: contains, value: "Saturday" }',
		"",
	].join("\n");
}

/** The flag a target answer stands for: `init --<flag> <value>`. */
export type TargetFlag = "command" | "http" | "stdio" | "url";

/** A target as answered: the flag it maps to, what follows it, and for `url` an optional token variable. */
export interface TargetAnswer {
	flag: TargetFlag;
	value: string;
	bearerEnv?: string;
}

/** Ask one question and resolve with the line typed (without the newline). */
export type Ask = (question: string) => Promise<string>;

const FLAGS: TargetFlag[] = ["command", "http", "stdio", "url"];

const MENU = [
	"  1. command  a local program: the task on stdin, the answer on stdout",
	"  2. http     an HTTP API",
	"  3. stdio    an MCP server started as a local command",
	"  4. url      an MCP server over HTTP",
].join("\n");

const HOW: Record<TargetFlag, string> = {
	command: "Command to run (for example: node my-agent.mjs): ",
	http: "URL to POST each question to: ",
	stdio: "Command that starts the MCP server (for example: npx my-mcp-server): ",
	url: "MCP server URL: ",
};

/** Tries per question before giving up, so a script piping bad answers cannot loop forever. */
const TRIES = 3;

function parseFlag(answer: string): TargetFlag | null {
	const a = answer.trim().toLowerCase();
	return FLAGS.find((f, i) => a === f || a === String(i + 1)) ?? null;
}

/**
 * Ask for the product and an optional baseline: the target type, then how to reach it. `build`
 * turns an answer into a target exactly as the matching flag would, and throws on a bad one; the
 * question is then asked again with the reason, up to three times.
 */
export async function askTargets(
	ask: Ask,
	build: (a: TargetAnswer) => InitTarget,
	say: (line: string) => void,
): Promise<{ target: InitTarget; baseline?: InitTarget }> {
	async function retry<T>(question: string, accept: (answer: string) => T): Promise<T> {
		for (let i = 1; ; i++) {
			const answer = await ask(question);
			try {
				return accept(answer);
			} catch (err) {
				const why = err instanceof Error ? err.message : String(err);
				if (i >= TRIES) throw new Error(`no usable answer after ${TRIES} tries: ${why}`);
				say(why);
			}
		}
	}
	async function one(question: string, optional: boolean): Promise<InitTarget | undefined> {
		const flag = await retry(question, (a) => {
			if (optional && a.trim() === "") return null;
			const f = parseFlag(a);
			if (!f) throw new Error(`answer 1-4 or one of ${FLAGS.join(", ")}${optional ? ", or press Enter for none" : ""}`);
			return f;
		});
		if (!flag) return undefined;
		let answer: TargetAnswer | undefined;
		const target = await retry(HOW[flag], (value) => {
			answer = { flag, value: value.trim() };
			return build(answer);
		});
		if (flag !== "url" || !answer) return target;
		const reached = answer;
		// Asked again on a bad answer like the others: pasting the token itself here would write it
		// into witnessbox.yaml, so only a variable name is accepted (build() checks it).
		return retry("Environment variable holding its bearer token (Enter for none): ", (a) => {
			const bearerEnv = a.trim();
			return bearerEnv ? build({ ...reached, bearerEnv }) : target;
		});
	}
	say("What do you want to test?");
	say(MENU);
	const target = (await one("Target type [1-4]: ", false)) as InitTarget;
	const baseline = await one("Baseline to score beside it, chosen the same way [1-4, Enter for none]: ", true);
	return baseline ? { target, baseline } : { target };
}

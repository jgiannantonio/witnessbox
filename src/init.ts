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
		"",
	].join("\n");
}

export function exampleCaseYaml(o: InitOptions): string {
	const mcp = o.target.kind === "stdio" || o.target.kind === "mcp-http";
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

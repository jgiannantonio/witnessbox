# Witnessbox

Put your MCP server on the stand: real cases, sourced checks, scored side by side with a plain-model baseline.

Witnessbox is a small TypeScript CLI and library for evaluating [Model Context Protocol](https://modelcontextprotocol.io) servers on realistic user tasks. Each case is a task a real user would bring, the tool calls your server makes for it, and a list of checks. Every check states one expected fact, the source URL that fact comes from, and the date someone last read that source. Witnessbox calls your server, saves every response, grades each check, and can grade a recorded answer from a plain model (no MCP server) with the same checks so you can see whether your server actually beats the baseline.

It also ships schema-conformance probes that need no cases: a tools/list size budget, an empty-args sweep, and error-shape checks.

Status: 0.1.0, early. Not yet published to npm.

## Why

Test counts say little about whether a tool server gives users correct answers. A server can pass thousands of unit tests and still tell a user the wrong closing time, because the tests check code paths while the user cares about facts. Witnessbox scores the facts:

- **Real cases, not synthetic prompts.** Write cases from tasks your users actually bring. When a human has to correct an answer by hand, that correction becomes a check.
- **Every expected fact has a source and a date.** Facts go stale: hours change, prices change, policies change. A check without a primary source is an opinion. Witnessbox flags checks whose source has not been re-read recently.
- **Compare against a plain-model baseline.** If a frontier model with web search answers your cases as well as your server does, that is worth knowing. Record its answers once and score them with the same checks.
- **Evidence over verdicts.** Every call is saved (transcript plus full response file) before it is judged, so every pass and fail can be traced to a payload.

## Quickstart

Requires Node 20 or newer.

```sh
git clone https://github.com/jgiannantonio/witnessbox.git && cd witnessbox
npm install          # also builds dist/
npx witnessbox run examples/library-hours
```

The example suite runs fully offline: `examples/library-hours/server.mjs` is a tiny fictional library-hours MCP server with one deliberately wrong answer (it still serves last year's Saturday closing time). The run prints a scorecard like this (abridged) and exits 1 because of that failing check:

```text
| | Product | Baseline |
|---|---|---|
| Cases passed | 2/3 | 2/3 |
| Checks passed | 7/8 | 3/5 |
| Checks failed | 1 | 2 |
| Checks n/a or skipped | 0 | 3 |

**Gate: FAIL** (1 failing check(s) not in the known-failures list)
- New failures: central-saturday/closes-6pm

## central-saturday: Saturday opening hours at Central

Product **FAIL**, baseline PASS

| Check | Expected fact | Source (as of) | Product | Baseline |
|---|---|---|---|---|
| open-that-day | Central is open on Saturday 12 December 2026. | [library.example.org](https://library.example.org/branches/central/hours) (2026-12-01) | ✅ pass | ➖ n/a |
| opens-10am | Central opens at 10:00 on Saturdays. | [library.example.org](https://library.example.org/branches/central/hours) (2026-12-01) | ✅ pass | ✅ pass |
| closes-6pm | Central closes at 18:00 (6 pm) on Saturdays. | [library.example.org](https://library.example.org/branches/central/hours) (2026-12-01) | ❌ fail | ✅ pass |

Why:
- closes-6pm product: /\b(18:00|6\s?(pm|p\.m\.))/ not found in: Central is open 10:00 to 17:00 on Saturday 2026-12-12. …
```

Each run writes a directory (default `.witnessbox/runs/<timestamp>/`, or `--out <dir>`) containing:

- `scorecard.md` and `scorecard.json`
- `transcript.jsonl`: one row per call (case, call id, tool, args, ok/error, elapsed ms, response size, response file)
- `responses/NNNN-<case>-<call>.json`: the full, redacted tools/call result

Try the probes too:

```sh
npx witnessbox probe examples/library-hours
```

The example's `renew_loan` tool fails the empty-args sweep on purpose: it declares no required parameters, then rejects `{}` with `Request failed.`, which names nothing the caller could fix.

## Pointing it at your server

A suite is a directory with a `witnessbox.yaml`:

```yaml
name: my-server
server:
  # Either a local stdio server...
  stdio:
    command: node
    args: [dist/server.js]
    # cwd: .            (relative to this file; default: this directory)
    # env: { KEY: value }
  # ...or a Streamable HTTP endpoint:
  # http:
  #   url: https://mcp.example.com/mcp
  #   bearer_env: MY_SERVER_TOKEN     # Authorization: Bearer $MY_SERVER_TOKEN
  #   headers: { X-Extra: value }
cases: cases                 # a directory or a list of files/directories
baseline: baseline.yaml      # optional
known_failures: known-failures.yaml   # optional
max_source_age_days: 90      # optional, default 90
probe:                       # optional
  skip: [delete_account]
  max_bytes: 40000
  max_tokens: 10000
```

Or skip the config and pass everything on the command line:

```sh
witnessbox run cases/ --stdio "node dist/server.js"
witnessbox run cases/ --url https://mcp.example.com/mcp --bearer-env MY_SERVER_TOKEN
```

The bearer token is read from the named environment variable at connect time. It is never printed or written: every output file and line goes through redaction, and the run fails if a known secret value is found anywhere in the run directory afterwards. A missing token is reported as BLOCKED (exit 3), never scored.

## Case format

Cases are YAML or JSON, one case per file.

```yaml
id: central-saturday                # unique across the suite
title: Saturday opening hours at Central
task: >                             # the user's task, in their words; also the baseline prompt
  We're planning to come into the Central branch this Saturday, 12 December 2026.
  Is it open, and what time does it open and close?
tags: [hours]                       # optional
calls:                              # made in order, on a fresh MCP session per case
  - id: hours
    tool: get_branch_hours
    args: { branch: central, date: "2026-12-12" }
checks:
  - id: closes-6pm
    fact: Central closes at 18:00 (6 pm) on Saturdays.
    source:
      url: "https://library.example.org/branches/central/hours"
      as_of: "2026-12-01"           # the day someone last read the source
      note: Saturday hours were extended this year.   # optional
    grader: { type: regex, pattern: "\\b(18:00|6\\s?(pm|p\\.m\\.))", flags: i }
```

Rules the loader enforces (a broken case fails at load, never as a silent pass):

- Every check needs `fact`, a `source` with an http(s) `url` and an `as_of` date (`YYYY-MM-DD`), and a `grader`.
- Case ids, call ids and check ids are unique; a grader's `call` must name one of the case's calls.
- Path graders must name their `call` when the case makes more than one call.
- Regexes and JSONPaths are compiled at load.

A case passes only when every graded check passes. Each case gets a fresh MCP session, so state from one case cannot leak into the next.

## Graders

All graders are deterministic except `llm_judge`, which is off by default.

| Type | Options | Reads | Baseline |
|---|---|---|---|
| `contains` | `value`, `case_sensitive` (default false) | answer text | yes |
| `not_contains` | `value`, `case_sensitive` | answer text | yes |
| `regex` | `pattern`, `flags` | answer text | yes |
| `numeric` | `expected`, `tolerance` (absolute), `tolerance_pct`, and one of `pattern` (first capture group, any match within tolerance passes) or `path` | text or JSON | text form only |
| `json_path` | `path` and exactly one of `equals`, `one_of`, `matches` (regex), `exists`; `match: any \| all` | response JSON | n/a |
| `tool_ok` | | the call result | n/a |
| `llm_judge` | `rubric` | answer text | yes, when enabled |

Every grader takes an optional `call` to read one call instead of all of them.

What the graders read on the product side:

- **Answer text:** every text content block of the case's calls, plus `structuredContent` serialised as JSON.
- **Response JSON:** the call's `structuredContent`, or its first text block parsed as JSON.

If a call a check reads failed (a protocol error, or `isError: true`), the check fails. That stops a `not_contains` check from passing vacuously on an error message.

JSONPath support is a deliberate subset: `$`, `.name`, `['name']`, `[n]` (negative counts from the end), `.*` / `[*]`, and filters like `[?(@.day == 'Sat')]` with `== != < <= > >=` or `[?(@.member)]` for existence. Recursive descent, slices, `&&`/`||` and scripts are rejected at load.

### LLM judge (optional, off by default)

`llm_judge` checks are reported as skipped unless you pass `--judge` **and** set:

- `WITNESSBOX_JUDGE_API_KEY`
- `WITNESSBOX_JUDGE_MODEL`
- `WITNESSBOX_JUDGE_BASE_URL` (optional, default `https://api.openai.com/v1`; any OpenAI-compatible chat completions endpoint works)

The judge sees the task, the expected fact, your rubric and the answer, and must reply with `{"pass": bool, "reason": "..."}`; anything unparseable counts as a fail. Judges cost money and can be wrong; prefer a deterministic grader whenever one can express the fact.

## Baseline comparison

A baseline file records what a plain model said for each case's task:

```yaml
label: Frontier model + web search
model: <model name and settings>
recorded_at: "2026-12-07"
answers:
  central-saturday: |
    Yes. The Central branch is open on Saturday, 12 December 2026, from 10 am to 6 pm.
  westside-christmas: |
    ...
```

Witnessbox does not call any model to produce the baseline: record the answers yourself (paste each case's `task` into the model you want to compare against, save the full reply unedited), so the comparison is reproducible and costs nothing at run time. Then:

```sh
witnessbox run my-suite --baseline baseline.yaml
```

The scorecard shows product and baseline pass counts side by side. Text graders apply to both; path graders and `tool_ok` are n/a for a text answer and stay out of the baseline's denominator. A case with no recorded answer shows as `MISSING`. The baseline is never gated; it is there to keep you honest about what your server adds.

The sample `examples/library-hours/baseline.yaml` is hand-written to show the format. It is not output from any real model.

## Probes

```sh
witnessbox probe my-suite            # or: witnessbox probe --url ... / --stdio ...
```

- **tools/list size:** bytes and estimated tokens (characters / 4, a rough estimate; the library API accepts your own `countTokens`) of the full tools/list result, the five largest tools, and a pass/fail against `--max-bytes` / `--max-tokens`. Every connected client loads this roster into its context.
- **Empty-args sweep:** every tool is called with `{}`. Calling a tool with no arguments is how an agent orients itself, so it must not dead-end.
  - `accepted`: the tool accepted `{}` (pass).
  - `actionable`: it rejected and named a parameter the caller can supply, either as a `param` field in a JSON error or by mentioning a declared property in the message (pass).
  - `accepted_despite_required`: it accepted `{}` although `inputSchema.required` lists parameters (warning: the schema and runtime disagree).
  - `unactionable`: it rejected without naming a parameter the caller can supply (fail).
  - `crash`: transport failure, internal error, timeout or a dead connection (fail). The sweep reconnects and continues.
- **Error shape:** every error is a tool result with `isError: true` and a non-empty text block, without a stack trace, and no success-shaped result carries an `error`/`error_code` payload.

Tools annotated `destructiveHint: true` are not called unless you pass `--include-destructive`; tools in `--skip` / `probe.skip` are not called either. Skipped tools are listed and the report says "probed N of M", so a shrunken denominator is visible. Be careful pointing the sweep at a production server with write tools that lack annotations: list them in `skip`.

## One-off calls

`witnessbox call` is a scriptable MCP caller with saved evidence, handy for exploring a server or for an agent driving a server by hand:

```sh
witnessbox call my-suite --transcript ./t --list
witnessbox call my-suite --transcript ./t --schema get_branch_hours
witnessbox call my-suite --transcript ./t --session s1 get_branch_hours '{"branch":"central","date":"2026-12-12"}'
```

Every call is appended to `./t/transcript.jsonl` and saved to `./t/responses/`. Over Streamable HTTP, `--session <name>` keeps one MCP session across invocations (the session id is stored in the transcript directory). Output is redacted and capped by `--max-chars` (default 12000); above the cap it prints the saved file path instead of a truncated body.

## CI

`witnessbox run` exits with the gate verdict:

| Exit | Meaning |
|---|---|
| 0 | PASS: no product check failed outside the known-failures list |
| 1 | FAIL: a new failing check (or pass rate below `--min-pass-rate`, or a probe failure) |
| 2 | ERROR: a case could not run, nothing was graded, or a usage/harness error |
| 3 | BLOCKED: a required credential env var is not set or was rejected |

To adopt Witnessbox on a server that already has known problems, list them in a known-failures file so only new failures break the build:

```yaml
known_failures:
  - key: central-saturday/closes-6pm      # <case id>/<check id>
    reason: Saturday hours data not yet updated for this year's extension.
```

The scorecard reports known failures that now pass, so the list shrinks instead of fossilising. `--min-pass-rate 0.9` gates on a rate instead. `witnessbox gate scorecard.json --known-failures ...` re-gates a saved scorecard without calling the server, and `witnessbox validate cases/` checks case files without a server.

A GitHub Actions step:

```yaml
- run: npx witnessbox run evals/ --known-failures evals/known-failures.yaml
  env:
    MY_SERVER_TOKEN: ${{ secrets.MY_SERVER_TOKEN }}
- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: witnessbox-run
    path: .witnessbox/runs/
```

## Library API

Everything the CLI does is exported:

```ts
import { evaluateGate, loadBaseline, loadCases, renderMarkdown, runSuite } from "witnessbox";

const card = await runSuite({
  suite: "my-server",
  cases: loadCases(["evals/cases"]),
  server: { kind: "stdio", command: "node", args: ["dist/server.js"] },
  outDir: ".witnessbox/runs/local",
  baseline: loadBaseline("evals/baseline.yaml"),
});
card.gate = evaluateGate(card);
console.log(renderMarkdown(card));
```

`gradeCheck`, `queryJsonPath`, `classifyEmptyArgs`, `measureToolsList`, `runProbes` and `McpSession` are exported too.

## Limitations

- Calls are scripted per case. Witnessbox does not put a model in the loop to choose tools; it tests whether your server's answers are right for a known call sequence, not whether an agent picks the right tool.
- Each case's checks are graded against the responses from one run. There is no retry or flakiness detection yet.
- Facts go stale by design. The source-age warning tells you when to re-read a source; it cannot re-read it for you.
- Text graders on the product side read the serialised responses, so a fact present anywhere in a response passes a `contains` check even if the client would never show it. Prefer `json_path` checks on the specific field when the response is structured.
- Token counts in the size probe are a characters/4 estimate unless you supply a tokenizer through the library API.
- The empty-args sweep calls every tool with `{}` except the skipped ones. Do not point it at a server whose write tools are unannotated without a `skip` list.
- Transports: stdio and Streamable HTTP. The legacy HTTP+SSE transport is not supported.

## Origin

Witnessbox was extracted from evaluation tooling John Giannantonio built for a production MCP server: a transcript-saving tool caller, a scorecard with a regression gate over accepted failures, an empty-args schema sweep, a tools/list size budget, and a method of scoring real customer cases fact by fact against primary sources and a frontier-model baseline. This repository is a fresh, generic rewrite of those ideas; it contains none of that product's data.

## License

MIT. See [LICENSE](LICENSE).

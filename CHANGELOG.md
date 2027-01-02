# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A GitHub Action (`action.yml`): `uses: jgiannantonio/witnessbox@<sha>` runs a suite, appends the
  markdown scorecard to the job summary, fails the step on new failures (or below `min-pass-rate`),
  and sets `verdict`, `exit-code` and `scorecard` outputs. Inputs reach the script only as
  environment variables. With `comment: "true"` it also posts the scorecard on the pull request,
  editing one comment per suite on later pushes; a comment that cannot be posted only warns and
  never changes the gate. A `comment` value other than `"true"`, `"false"` or empty (such as `"True"`
  or `"yes"`) is an error: the step exits 2 with `verdict` `error` before running the suite, instead
  of silently posting no comment.

### Fixed

- A blank header or env value in `witnessbox.yaml` (`X-Tenant:` with nothing after it) is now an error when
  the suite loads, and so is a list or a mapping. Before, they were sent as the text `null`, `a,b` or
  `[object Object]`. A whole number too long to keep every digit (an unquoted account id, say) is an error
  too; it was sent rounded. Write `""` for a value that is meant to be empty. This covers `headers` and
  `env` for every target, `start` and `http_judge`.
- A secret containing `"`, `\`, `&`, `<`, `>` or `'` (a password, say) is now redacted where it is
  written escaped: in transcripts, saved responses and `scorecard.json` (JSON strings) and in the
  `--html` scorecard. Before, only the verbatim value was masked, so the escaped form reached saved
  output, and the check that refuses a run directory holding a secret did not see it either.
- A `command` target now stops at its timeout when the command runs through a wrapper (`npx`,
  `uv run`, `sh -c`). Before, the wrapper was killed but Witnessbox kept waiting for the process it
  had started, so a hung agent could hold the run open for as long as it lived. That inner process is
  no longer waited for, but it is not killed either.
- An HTTP answer whose body stalls or is cut off after the headers arrived (a slow or streaming model
  API, a proxy that drops the connection) is now handled like any other timeout or dropped connection:
  a timeout fails that case's checks, and a dropped connection is retried first. Before, it was never
  retried and made the case ERROR, so one stalled answer from the gated target ended the run with
  exit 2 instead of a verdict. A 401 or 403 now blocks the run without waiting for its body.
- A `numeric` check whose `path` selects several values (`$.fees[*].amount`) now passes when any of them is
  within tolerance, like `json_path` and the `pattern` form. Before, it read only the first value, so the
  verdict changed with the order the product listed its results in. A failure now shows every value.
- A source's `as_of` must now be a real day that is not in the future. Before, a mistyped year such as
  `2062-12-01` gave the source a negative age, so it was not flagged as stale, and `2026-02-30` was
  read as 2 March. Both are now errors when the suite loads. A date up to one day ahead of UTC is
  accepted, for time zones where it is already tomorrow.
- A `numeric` check now reads a number that ends a sentence. With a pattern such as `\$([\d.,]+)`,
  "You owe $4.00." captured `4.00.`, which was not read as a number, so a correct answer failed. When a
  pattern captures only text that is not a number, the failure now shows that text instead of saying
  that nothing matched.
- `witnessbox validate` now exits 2 when an entry in the suite's `known_failures` file names no check in
  the suite, and suggests the check whose key is closest. Before, a misspelled key, or one left behind
  when a case or check was renamed, passed `validate` and was never reported, though it accepted
  nothing. `run` and `gate` are unchanged, because they can be given only some of the cases.
- A run now stops with an error when a `start:` entry's `wait_for` URL already answers before anything is
  started. Before, a server left over from earlier held the port, the new process failed to bind it, and
  the run could grade the old server and report its verdict as the new one's.
- `run --gate-target <name>` is now a usage error (exit 2) when that target is not part of the run: a
  misspelled or blank name, or one left out by `--target`. Before, with `--target`, `--command`, `--stdio`
  or `--url`, the name was dropped and another target was gated, so a typo could exit 0. The name may
  now also be the `--baseline` added to a `--target` run, or a recorded target beside a target flag.
- A secret whose env value has whitespace around it (a token pasted or read from a file with its final
  newline) is now redacted where it appears without that whitespace. `fetch` drops the whitespace from a
  header, so a server that repeated the key it was sent put the whole token in the saved response, and
  the check that refuses a run directory holding a secret did not see it either.
- An MCP server over HTTP that accepts `initialize` but answers a later request with 401 or 403 now blocks
  the run (exit 3), as the README says. Before, only a rejected `initialize` did: when a server checks the
  token on `tools/call`, or the token expired during the run, the refused calls were graded as the product's
  answers, and the run could pass if no check read them. `probe` and `call` now exit 3 for it too.

## [0.3.0] - 2026-12-16

### Changed

- **Breaking:** an unknown key in `witnessbox.yaml`, a case file, a recorded answers file or a
  known-failures file is now an error. Before, a typo was silently ignored: `gat: product` gated the
  wrong target, `timeot_ms:` set no timeout, `case_sensitve: true` changed nothing, and `validate` said
  OK while `run` passed. Now `validate` exits 2 and `run`, `record`, `gate`, `probe` and `call` exit 2
  before contacting any target, listing every unknown key with its file, its path and a "did you
  mean" suggestion when an allowed key is within two edits. A suite that carries a stray key must
  remove it, or pass `--allow-unknown-keys` (or set `allow_unknown_keys: true` in
  `witnessbox.yaml`), which turns the errors into warnings on stderr and in the scorecard header
  (`unknown_keys` in `scorecard.json`). The library parsers (`parseCase`, `parseGrader`,
  `parseTarget`, `loadConfig` and the rest) throw `UnknownKeysError` (a `SpecError`) the same way,
  and accept an optional `KeyReport` to collect or allow them.

### Added

- `witnessbox init [dir]` starts a suite: give the product as one of `--command "<cmd>"`,
  `--http <url>` (an HTTP API), `--stdio "<cmd>"` or `--url <url>` (an MCP server, with optional
  `--bearer-env` and `--header`), and it writes `witnessbox.yaml` with that target and
  `cases/example.yaml`, a placeholder case (with a scripted tool call for MCP targets) to replace with
  a real question, fact and source. Commands keep running from the directory `init` was run in. It
  never overwrites a file and exits 2 if either exists. `--name` sets the suite name (default: the
  directory's name). With no target flag, in a terminal, it asks for the target type and how to
  reach it, then offers the same for a baseline (written as a second target, `baseline`; Enter skips
  it). An answer that does not fit is asked again with the reason, three times at most. Without a
  terminal (CI, a pipe) a missing target flag is still a usage error, so a script never hangs.
  `--bearer-env` and the token question take a variable name in capitals (`MY_API_TOKEN`); a pasted
  token is refused without being echoed, so it never lands in `witnessbox.yaml`.
- `witnessbox run --html` also writes `scorecard.html`: one self-contained page (no scripts, no
  external assets) with the target-by-target grid, each check's source and source age (stale ones
  marked), why a check failed, and links to the saved responses (request arguments and full response)
  behind every verdict. Every value is HTML-escaped, only `http(s)` sources become links, and the page
  goes through the redactor like the other run files. The library exports `renderHtml(card)`.
- `showcase/`: a real run of the Context7 MCP server against `claude-sonnet-5-5` (no tools) on 12
  sourced cases about recent library changes, with the suite, scorecard, transcript and redacted
  responses committed. Recorded run directories (`showcase/*/run-*`) are excluded from Biome so
  they stay byte-for-byte as Witnessbox wrote them.
- `ROADMAP.md`: what comes next (npm release, HTML scorecard, a showcase run, `witnessbox init`, a
  GitHub Action) and what is out of scope. Linked from the README.
- `prepublishOnly` runs typecheck, lint, tests and build before `npm publish`.
- `--concurrency <n>` on `run` (and `concurrency:` in `witnessbox.yaml`) puts up to n cases to the
  targets at once. The default is 1, so nothing changes unless asked. Recording and grading stay in
  case order: the scorecard, transcript and `responses/` numbering are the same as a serial run.
  Judge calls stay sequential. A rejected credential still exits 3 and starts no further cases.
- HTTP targets and the `http_judge` request retry transient failures: HTTP 408, 425, 429, 502, 503
  and 504, and connection-level errors (reset, refused, broken pipe, DNS, connect timeout). Behaviour
  change: the default is 2 retries, so a request may now be sent up to 3 times; `--retries 0` or
  `retries: 0` in `witnessbox.yaml` restores single requests. A request that hits its own
  `timeout_ms` is not retried, 401 and 403 still block after one request, and `mcp` and `command`
  targets are never retried. Backoff is 500 ms, doubling, or the `Retry-After` header, never above
  10 s. A retry is visible in the verdict: `attempts` on the case in `scorecard.json`, `meta.attempts`
  in the saved response, and a line per target in the markdown scorecard.

### Fixed

- `--min-pass-rate` (and every other numeric flag) now rejects a blank or non-decimal value instead
  of reading it as 0. Before, `--min-pass-rate "$RATE"` with `RATE` unset gated at a 0% pass rate,
  so `run` and `gate` passed (exit 0) a run with failing checks. `witnessbox gate` now also rejects a
  rate outside 0 to 1, as `run` already did: `--min-pass-rate 80` meant 8000% and could never pass,
  and a negative rate passed everything. Both exit 2 with a usage error.

- Behaviour change: a `not_contains` check now fails on an empty answer (an empty or whitespace-only
  body, stdout or extracted value) instead of passing because nothing contains the forbidden text.
  A product that returned nothing used to pass every must-not-say check, and could pass the gate
  under `--min-pass-rate` or a known-failures list. `witnessbox record` also refuses to save an
  empty answer: the case is reported as not recorded ("empty answer") and the command exits 1.
- `command` targets no longer garble a multi-byte character (such as `€` or `—`) that arrives
  split across two stdout chunks, which could fail a `contains` check on a correct answer. Output
  kept from `start:` processes is decoded the same way.

## [0.2.0] - 2026-12-08

Witnessbox now evaluates any product, not only MCP servers. Not yet published to npm.

### Added

- Target adapters. A suite lists `targets:`, each scored with the same checks and shown side by
  side (any number of columns):
  - `mcp`: stdio or Streamable HTTP, scripted tool calls (as before).
  - `http`: any JSON or text endpoint (REST APIs, RAG services, chatbots, OpenAI-compatible chat
    endpoints, decision models). Method, URL, headers, a body template with `{{task}}` and
    `{{vars.<name>}}`, and an optional JSON-path `extract`.
  - `command`: any local CLI or script, case input through argv placeholders and/or stdin, stdout
    as the answer, optional JSON `extract`, timeout. No shell.
  - `file`: recorded answers. A baseline is now just another target.
- `gate:` picks the one target the CI gate judges (default: the first); `--gate-target`,
  `--target` (run a subset), and `--command "<cmd>"` as a quick product target.
- `start:` processes (e.g. the local server under test), started before the run and stopped after,
  with a `wait_for` readiness URL.
- `${NAME}` env references in URLs, headers and command/server env. Every referenced variable is
  redacted from all output; an unset one blocks the run (exit 3).
- Case `vars` for request and command templates; `calls` is optional (only MCP targets read it).
- `probability` grader for probabilistic and decision products (a yes/no probability or a label
  map), with per-target calibration metrics: accuracy at the threshold, Brier score, a 5-bucket
  reliability table and expected calibration error.
- `http_judge` grader (off unless `--http-judge`): asks any HTTP classifier a yes/no question about
  the answer and passes on P(yes) at a threshold. Configured once per suite under `http_judge:`.
- `witnessbox record`: run one live target over the cases and save its answers as a file target.
- Examples: `examples/http-faq` (an HTTP bot vs its next release as a CLI vs recorded answers) and
  `examples/decision-engine` (triage with probability checks and calibration; http_judge), both
  offline.

### Changed

- Scorecard JSON is version 2: `targets`, per-target `totals`, per-check `results` keyed by target
  name, optional `calibration`. `witnessbox gate` still reads version-1 scorecards.
- Markdown scorecard columns are target names; the gate line names the gated target.
- The `server:` + `baseline:` config keys and `--stdio` / `--url` / `--baseline` keep working as
  shorthand for targets named `product` and `baseline`.
- `probe` and `call` say plainly that they are MCP-only and pick the suite's MCP target.

## [0.1.0] - 2026-12-07

First release (not yet published to npm).

### Added

- `witnessbox run`: score YAML/JSON cases against an MCP server over stdio or Streamable HTTP,
  with a fresh session per case, a saved transcript and one response file per call.
- Case format: a user task, scripted tool calls, and checks that each carry an expected fact,
  a source URL and an as-of date. Stale sources are flagged against `max_source_age_days`.
- Deterministic graders: `contains`, `not_contains`, `regex`, `numeric` (with absolute or
  percentage tolerance), `json_path` (a documented JSONPath subset) and `tool_ok`.
- Optional `llm_judge` grader for any OpenAI-compatible endpoint, off unless `--judge` is passed
  and `WITNESSBOX_JUDGE_API_KEY` / `WITNESSBOX_JUDGE_MODEL` are set.
- Baseline comparison: score a recorded answer file from any model with the same checks and
  report product and baseline side by side.
- Markdown and JSON scorecards; a CI gate with a known-failures list, `--min-pass-rate`, and
  exit codes 0 (pass), 1 (fail), 2 (error), 3 (blocked).
- `witnessbox probe`: tools/list size budget, empty-args sweep and error-shape checks.
- `witnessbox call`: one MCP call or tools/list read with a saved transcript and resumable
  Streamable HTTP sessions.
- `witnessbox gate` and `witnessbox validate`.
- Bearer token from a named env var, with redaction of every output and a post-run leak scan.
- Offline example suite (`examples/library-hours`) with a toy stdio server and a sample baseline.

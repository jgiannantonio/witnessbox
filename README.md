# Witnessbox

**Put your product on the stand.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Witnessbox evaluates any AI product on real customer cases. Each check states one fact, the source
URL it comes from and the date someone last read that source. Witnessbox puts the same cases to
your product and to any number of other targets (a plain frontier-model baseline, last week's
release, a competitor) and scores them side by side. A CI gate fails the build only on new failures.

It works with MCP servers (stdio or Streamable HTTP), any HTTP API (REST, RAG services, chatbots,
OpenAI-compatible chat endpoints, decision models), any local command or script, and recorded
answers. It has two runtime dependencies (the MCP SDK and `yaml`) and calls no model unless you
point it at one.

Status: 0.3.0, early. On npm as [`witnessbox`](https://www.npmjs.com/package/witnessbox).

## Why

- **Judge AI by its answers, not by test counts.** A product can pass thousands of unit tests and
  still tell a customer the wrong closing time. Witnessbox grades the facts the customer receives.
- **Real cases with sourced, dated facts.** Write cases from tasks real users bring. A check with no
  primary source is only an opinion. Facts go stale, so Witnessbox flags checks whose source has not
  been re-read recently.
- **Compare against a plain model.** If a frontier model with no access to your data answers your
  cases as well as your product does, you should know. Score both with the same checks.
- **Evidence before verdicts.** Every request and response is saved, redacted, before it is graded.
  Every pass and every fail traces back to a payload.

## Quickstart (60 seconds)

Requires Node 20 or newer.

```sh
npx witnessbox --help                      # nothing to install
```

The examples live in the repository. To run one:

```sh
git clone https://github.com/jgiannantonio/witnessbox.git && cd witnessbox
npm install                                # also builds dist/
npx witnessbox run examples/http-faq       # runs offline, exits 1 on purpose
```

`examples/http-faq` is a tiny fictional library FAQ bot. It is a plain HTTP endpoint, not an MCP
server. Witnessbox starts the bot, puts two cases to three targets, then stops it:

- `faq-bot`: the live bot over HTTP. This is the gated target.
- `faq-next`: its next release, run as a CLI.
- `baseline`: recorded answers.

The live bot still quotes last year's DVD fee, so the gate fails. Real output (abridged):

```text
# Witnessbox scorecard: http-faq

- Targets:
  - **faq-bot** (http, gated): `http: POST http://127.0.0.1:4319/ask`, Live FAQ bot over HTTP
  - **faq-next** (command): `command: node bot.mjs ask --next`, Next release, run as a CLI
  - **baseline** (file): `file: baseline.yaml`, Sample baseline (hand-written, illustrates the format), recorded 2026-12-07

| | faq-bot | faq-next | baseline |
|---|---|---|---|
| Cases passed | 1/2 | 2/2 | 1/2 |
| Checks passed | 2/4 | 4/4 | 3/4 |
| Checks failed | 2 | 0 | 1 |
| Checks n/a or skipped | 0 | 0 | 0 |

**Gate: FAIL** for faq-bot (2 failing check(s) not in the known-failures list)
- New failures: dvd-late-fee/owes-4, dvd-late-fee/not-old-rate

## dvd-late-fee: Late fee for a DVD

faq-bot **FAIL**, faq-next PASS, baseline PASS

> I returned a DVD four days late. How much do I owe?

| Check | Expected fact | Source (as of) | faq-bot | faq-next | baseline |
|---|---|---|---|---|---|
| owes-4 | DVDs are charged $1.00 per day late, so four days is $4.00. | [library.example.org](https://library.example.org/borrowing/fines) (2026-12-01) | ❌ fail | ✅ pass | ✅ pass |
| not-old-rate | The answer does not quote last year's $0.50 daily rate. | [library.example.org](https://library.example.org/borrowing/fines) (2026-12-01) | ❌ fail | ✅ pass | ✅ pass |

Why:
- owes-4 faq-bot: found 0.5, 10, 2, expected 4 ±0.005
- not-old-rate faq-bot: contains "$0.50": …DVDs are charged $0.50 per day late, capped at $10.00. For 4 d…
```

Each run writes a directory (default `.witnessbox/runs/<timestamp>/`, or `--out <dir>`) containing
`scorecard.md`, `scorecard.json`, `transcript.jsonl` (one row per request) and `responses/`
(every full response, redacted).

Add `--html` to also write `scorecard.html`: one self-contained page (no scripts, no external files)
with the same grid, each check's source and age, why a check failed, and links to the saved
responses behind every verdict. Open it from the run directory so the links resolve.

There are two more offline examples:

```sh
npx witnessbox run examples/library-hours                                  # an MCP server (stdio) vs a recorded baseline
TYPESAFE_API_KEY=mock-key npx witnessbox run examples/decision-engine      # probability checks + calibration (local mock)
```

## Test your own product

A suite is a directory that holds a `witnessbox.yaml` and a `cases/` folder. List one or more
`targets`. Each target has a `name` and exactly one of `mcp`, `http`, `command` or `file`. All
targets get the same cases and the same checks. The gate judges one target: the one named in
`gate:`, or the first target if `gate:` is not set.

To start one, name your product with one of `--command`, `--http` (an HTTP API), `--stdio` or
`--url` (an MCP server):

```sh
npx witnessbox init evals --command "node my-agent.mjs"
```

This writes `evals/witnessbox.yaml` with that target and `evals/cases/example.yaml`, a placeholder
case to replace with a real question, fact and source. It never overwrites a file. Run
`npx witnessbox init evals` in a terminal without a target flag and it asks instead: the target type,
how to reach it, and an optional baseline to score beside it. Written by hand,
a suite looks like this:

```yaml
name: my-product
cases: cases                 # a directory, or a list of files/directories
gate: product                # optional; default: the first target
known_failures: known-failures.yaml   # optional
max_source_age_days: 90      # optional, default 90
targets:
  - name: product
    # ...one of the adapters below
```

Inside templates, `{{task}}`, `{{id}}`, `{{title}}` and `{{vars.<name>}}` come from the case.
Header and env values are sent as text. Put quotes around one that looks like a number, such as `"1.10"`,
which YAML otherwise reads as 1.1. A blank value is an error; write `""` for an empty one.
Secrets are written as `${ENV_NAME}`. These are allowed only in URLs, headers and command or server
env. Their values are read at run time and never written anywhere (see [Security](#security)).

Check a suite without running it: `npx witnessbox validate <suite-dir>`.

### MCP server over stdio

```yaml
targets:
  - name: product
    mcp:
      stdio:
        command: node
        args: [dist/server.js]
        # cwd: .               relative to witnessbox.yaml
        # env: { API_KEY: "${MY_API_KEY}" }
```

An MCP target runs each case's scripted `calls:` on a fresh session. The 0.1.0 `server:` key still
works as shorthand for a target named `product`.

### MCP server over Streamable HTTP, bearer token from env

```yaml
targets:
  - name: product
    mcp:
      http:
        url: https://mcp.example.com/mcp
        bearer_env: MY_SERVER_TOKEN     # sends Authorization: Bearer <value of $MY_SERVER_TOKEN>
        headers: { X-Tenant: "${MY_TENANT}" }
```

If the token is missing or rejected (HTTP 401 or 403, when connecting or on any later call), the run
stops as BLOCKED (exit 3). It is never scored as a failure.

### Any HTTP API (REST, RAG, chatbot)

```yaml
targets:
  - name: product
    http:
      url: https://api.example.com/v1/ask
      method: POST                      # default: POST with a body, GET without
      headers: { Authorization: "Bearer ${API_TOKEN}" }
      body: { question: "{{task}}", locale: "{{vars.locale}}" }
      extract: $.answer                 # optional; without it the whole body is the answer
      # timeout_ms: 60000
```

- A JSON body is sent as `application/json`.
- A string `body` is sent as-is.
- Placeholders in the URL are URL-encoded.
- A non-2xx status, or an `extract` path that matches nothing, fails that case's checks.
- Transient failures are retried: see [Retries](#retries).
- Path graders (`json_path`, `numeric` with `path`, `probability`) read the full JSON response.

### OpenAI-compatible chat endpoint (a plain-model baseline, live)

```yaml
  - name: frontier
    http:
      url: https://api.openai.com/v1/chat/completions
      headers: { Authorization: "Bearer ${OPENAI_API_KEY}" }
      body:
        model: gpt-4o
        messages: [{ role: user, content: "{{task}}" }]
      extract: $.choices[0].message.content
```

The same template works for any server that speaks this shape. To make the comparison reproducible,
run the model once with `witnessbox record` and compare against the saved answers (see
[Baselines](#baselines-and-n-way-comparison)). Witnessbox ships no LLM SDK. This adapter is the
whole integration.

### Any local command or script (agents, Python, other languages)

```yaml
  - name: agent
    command:
      argv: [python3, agent.py, --question, "{{task}}"]   # no shell; argv[0] cannot be a placeholder
      # stdin: "{{task}}"            or pass the input on stdin
      # extract: $.answer            if stdout is JSON
      # env: { MODEL_KEY: "${MODEL_KEY}" }
      timeout_ms: 30000
```

Stdout is the answer. A non-zero exit or a timeout fails the case's checks. A timeout kills the
command itself, not processes it started, so call an agent directly rather than through a wrapper
such as `npx` if it must not outlive the timeout. The command gets only
`PATH`, `HOME`, `USER`, `LANG`, `TMPDIR` and `NODE_OPTIONS` from your environment, plus the vars you
list in `env`. For a quick one-off run with no config file, the task arrives on stdin:

```sh
npx witnessbox run cases/ --command "node my-agent.mjs"
```

### Recorded answers

```yaml
  - name: baseline
    file: baseline.yaml
```

```yaml
# baseline.yaml
label: Frontier model, no tools
model: <model name and settings>
recorded_at: "2026-12-07"
answers:
  dvd-late-fee: |
    DVD late fees are often about $1.00 a day, so four days would be roughly $4.00.
```

### Starting your product for the run

`start:` launches processes before the first case and stops them after the last. `examples/http-faq`
uses it:

```yaml
start:
  - argv: [node, bot.mjs, serve]
    wait_for: http://127.0.0.1:4319/health    # polled until it answers (default timeout 15 s)
```

If the `wait_for` URL already answers before anything is started (a server left over from earlier,
say), the run stops with an error instead of grading that server.

## Writing good cases

A case is one realistic task, in the user's words, plus the facts a correct answer must contain or
must not contain. Use one YAML or JSON file per case.

```yaml
id: dvd-late-fee                  # unique across the suite
title: Late fee for a DVD
task: I returned a DVD four days late. How much do I owe?    # what every target is asked
vars: { item: dvd, days: 4 }      # optional, for {{vars.*}} in request templates
# calls: [...]                    # MCP targets only: the tool calls to make, in order
checks:
  - id: owes-4
    fact: DVDs are charged $1.00 per day late, so four days is $4.00.
    source:
      url: "https://library.example.org/borrowing/fines"
      as_of: "2026-12-01"         # the day someone last read this source
      note: The DVD fee rose from $0.50 to $1.00 a day this year.
    grader: { type: numeric, pattern: "\\$\\s?(\\d+(?:\\.\\d{1,2})?)", expected: 4, tolerance: 0.005 }
  - id: not-old-rate              # a must-not-say check
    fact: The answer does not quote last year's $0.50 daily rate.
    source: { url: "https://library.example.org/borrowing/fines", as_of: "2026-12-01" }
    grader: { type: not_contains, value: "$0.50" }
```

Guidelines:

- **One fact per check.** Then a failure tells you exactly what is wrong.
- **Source every fact from a primary source**, such as the policy page or the price list. Set
  `as_of` to the day you read it.
- **Watch for staleness.** A check whose source is older than `max_source_age_days` is flagged in
  the scorecard. Re-read the source, then update the fact and the date.
- **Add must-not-say checks for known wrong answers**, such as an old price, a discontinued product
  or a competitor's policy. A `not_contains` check never passes on a failed request or on an empty answer.
- **Turn every hand-corrected answer into a case.**

The loader rejects broken cases at load time, so they can never pass silently. Each check needs a
`fact`, an http(s) `source.url`, an `as_of` date and a `grader`. An `as_of` that is not a real day or
is in the future is an error, because its age would be wrong. Ids must be unique. Regexes and
JSONPaths are compiled at load. A case passes only when every graded check passes.

## Graders

All graders are deterministic except the two judges, which are off by default.

| Type | Options | Reads | On a text-only answer |
|---|---|---|---|
| `contains` | `value`, `case_sensitive` (default false) | answer text | graded |
| `not_contains` | `value`, `case_sensitive` | answer text | graded |
| `regex` | `pattern`, `flags` | answer text | graded |
| `numeric` | `expected`, `tolerance` / `tolerance_pct`, one of `pattern` (first capture group) or `path` | text or JSON | `pattern` form only |
| `json_path` | `path` + one of `equals`, `one_of`, `matches`, `exists`; `match: any \| all` | response JSON | n/a |
| `tool_ok` | | MCP call result | n/a |
| `probability` | `path`, `expected` (true/false or a label), `threshold` (default 0.5) | response JSON | n/a |
| `llm_judge` | `rubric` | answer text | graded when `--judge` |
| `http_judge` | `question`, `expected` (default true), `threshold` | answer text | graded when `--http-judge` |

- Every grader accepts an optional `call` that names one MCP call to read.
- When a path selects several values, `json_path` (with the default `match: any`) and `numeric` pass if any
  one of them fits. `probability` reads the first value, so point it at exactly one.
- "n/a" checks are left out of that target's denominator.
- If a request fails, the checks that read it fail.
- An empty answer fails `not_contains`: a product that returned nothing has not shown it avoids the text.
  `witnessbox record` does not save an empty answer.
- The JSONPath support is a deliberate subset: `$`, `.name`, `['name']`, `[n]`, `[*]`, and filters
  such as `[?(@.day == 'Sat')]`. Anything outside the subset is rejected at load.

**llm_judge** runs only with `--judge` and when `WITNESSBOX_JUDGE_API_KEY` and
`WITNESSBOX_JUDGE_MODEL` are set. It calls any OpenAI-compatible endpoint
(`WITNESSBOX_JUDGE_BASE_URL`). Judges cost money and can be wrong. Prefer a deterministic grader
whenever one can express the fact.

## Baselines and N-way comparison

A suite can list any number of targets, for example the product, last release, a live model API and
recorded answers. Each target gets a column, and only the gated target can fail the build. The
http-faq output above is a 3-way comparison: HTTP vs command vs file.

- `--target a,b` runs only some targets.
- `--gate-target <name>` gates a different target. It must be one of the targets being run: with
  `--target`, include it there too, or the run stops with exit 2.
- `--baseline answers.yaml` adds a file target named `baseline`.

`witnessbox record` runs one live target once and saves its answers in the baseline format. Later
comparisons are then reproducible and free:

```console
$ npx witnessbox record examples/http-faq --target faq-next --out /tmp/rec.yaml --label "Next release (recorded)"
  recorded borrow-limit
  recorded dvd-late-fee
Recorded 2 of 2 answer(s) to /tmp/rec.yaml

$ cat /tmp/rec.yaml
label: Next release (recorded)
recorded_at: 2026-12-08
notes: "Recorded by witnessbox 0.2.0 from target faq-next (command: node bot.mjs ask --next)."
answers:
  borrow-limit: With an adult card you can borrow up to 30 items at a time. Most loans last 21 days and can be renewed twice online.
  dvd-late-fee: DVDs are charged $1.00 per day late, capped at $10.00. For 4 day(s) that is $4.00.

$ npx witnessbox run examples/http-faq --target faq-bot --baseline /tmp/rec.yaml
| | faq-bot | baseline |
|---|---|---|
| Cases passed | 1/2 | 2/2 |
| Checks passed | 2/4 | 4/4 |
...
```

The sample baselines in `examples/` are hand-written to show the format. They are not output from a
real model.

## Testing a decision engine (e.g. Jev)

Some products return typed decisions with probabilities instead of prose. Jev, TypeSafe's
"System One" model, is one example. It takes a `state` and named `questions` (`choice`, `noul`
for yes/no, `score`) and returns `answers` with probabilities. Witnessbox evaluates this kind of
product with the generic `http` adapter and the `probability` grader. There is no vendor-specific
code.

> **Caveat.** The Jev recipe below was written from TypeSafe's public docs
> ([quickstart](https://docs.typesafe.ai/introduction/quickstart),
> [announcement](https://typesafe.ai/blog/introducing-system-one-models-and-jev)) and **has not been
> run against the live API**. The runnable example uses `examples/decision-engine/mock-decision-api.mjs`,
> a local **mock of the documented request and response shape**. Its numbers come from keyword rules,
> not from Jev. Witnessbox is not affiliated with or endorsed by TypeSafe.

### a) Evaluate a decision product (or the decision model itself)

The case `task` becomes the `state`. The checks read the probabilities:

```yaml
targets:
  - name: triage
    http:
      url: https://api.typesafe.ai/v1/systemone     # the example uses http://127.0.0.1:4320/v1/systemone (the mock)
      headers: { Authorization: "Bearer ${TYPESAFE_API_KEY}" }
      body:
        model: jev-latest
        state: "{{task}}"
        questions:
          department:
            type: choice
            instructions: Which team should handle this support ticket?
            criteria: { billing: "invoices, charges, refunds", technical: "errors, crashes, login problems", sales: "pricing, plans, upgrades" }
          is_urgent: { type: noul, instructions: Is the customer blocked right now? }
          frustration: { type: score, instructions: How frustrated is the customer?, criteria: [calm, frustrated, angry] }
```

```yaml
checks:
  - id: routed-to-billing          # expected label of a probability map
    fact: Duplicate charges are handled by the billing team.
    source: { url: "https://support.example.com/policies/routing", as_of: "2026-12-01" }
    grader: { type: probability, path: "$.answers.department.probabilities", expected: billing }
  - id: not-urgent                 # a yes/no probability
    fact: A refund request with no service impact is not urgent.
    source: { url: "https://support.example.com/policies/urgency", as_of: "2026-12-01" }
    grader: { type: probability, path: "$.answers.is_urgent.noul", expected: false }
  - id: angry                      # a score's level probabilities ("0", "1", "2")
    fact: Repeated failures in capitals read as angry.
    source: { url: "https://support.example.com/policies/tone", as_of: "2026-12-01" }
    grader: { type: probability, path: "$.answers.frustration.probabilities", expected: "2" }
```

A `probability` check passes when the probability of the expected outcome is at least `threshold`
(default 0.5). Every target with probability checks also gets calibration metrics:

- accuracy at the threshold;
- the **Brier score** (mean squared error of the probabilities; 0 is perfect);
- a 5-bucket **reliability table**;
- the **expected calibration error** (ECE).

A label map contributes one point per label (one-vs-rest).

Real output of `TYPESAFE_API_KEY=mock-key npx witnessbox run examples/decision-engine` against the
mock (abridged; exits 1). The mock does not know the word "froze", so one ticket is misrouted:

```text
| | triage |
|---|---|
| Cases passed | 3/4 |
| Checks passed | 8/10 |
| Checks failed | 2 |
| Checks n/a or skipped | 0 |

**Gate: FAIL** for triage (2 failing check(s) not in the known-failures list)
- New failures: checkout-crash/routed-to-technical, checkout-crash/urgent
...
Why:
- routed-to-technical triage: P(technical) = 0.33 at threshold 0.5; most likely: billing
- urgent triage: P = 0.06 at threshold 0.5, expected true
...
## Calibration

| | triage |
|---|---|
| Probability checks | 9 |
| Accuracy | 78% (7/9) |
| Brier score | 0.102 |
| ECE | 0.088 |
| Points | 19 |

Reliability, triage:

| Predicted | Points | Mean predicted | Observed |
|---|---|---|---|
| 0.0–0.2 | 10 | 0.06 | 0.10 |
| 0.2–0.4 | 4 | 0.32 | 0.25 |
| 0.4–0.6 | 0 |  |  |
| 0.6–0.8 | 2 | 0.68 | 1.00 |
| 0.8–1.0 | 3 | 0.88 | 1.00 |
```

### b) Use a decision API as a yes/no judge (`http_judge`)

`http_judge` sends the answer under test to any HTTP classifier, together with a yes/no question. It
reads P(yes) with a JSON path and passes at or above the threshold. Configure it once per suite. It
is **off unless you pass `--http-judge`**, and it blocks (exit 3) if its token variable is unset.

```yaml
http_judge:
  url: https://api.typesafe.ai/v1/systemone          # the example uses the local mock
  headers: { Authorization: "Bearer ${TYPESAFE_API_KEY}" }
  body:
    model: jev-latest
    state: "{{answer}}"                               # also available: {{question}}, {{task}}, {{fact}}
    questions: { verdict: { type: noul, instructions: "{{question}}" } }
  probability: $.answers.verdict.noul
  threshold: 0.5
```

```yaml
    grader: { type: http_judge, question: Does the reply apologise or say sorry to the customer? }
    grader: { type: http_judge, question: Does the reply blame the customer?, expected: false }
```

Real output of `TYPESAFE_API_KEY=mock-key npx witnessbox run examples/decision-engine/judge --http-judge`
(abridged; exits 1). Without `--http-judge`, the three judge checks show as skipped.

```text
| | drafted-replies |
|---|---|
| Cases passed | 1/2 |
| Checks passed | 3/5 |
| Checks failed | 2 |
| Checks n/a or skipped | 0 |

**Gate: FAIL** for drafted-replies (2 failing check(s) not in the known-failures list)
- New failures: outage-reply/no-cache-only-fix, outage-reply/apologises
```

## Probes (MCP only)

```sh
npx witnessbox probe examples/library-hours
```

Probes need no cases and apply only to MCP targets:

- **tools/list size:** bytes and estimated tokens against `--max-bytes` / `--max-tokens`.
- **Empty-args sweep:** every tool is called with `{}`. Each rejection must name a parameter the
  caller can supply.
- **Error shape:** errors must be `isError: true` with readable text, and must not contain stack
  traces.

Tools annotated `destructiveHint: true`, and tools in `probe.skip`, are not called. `witnessbox call`
(also MCP only) makes one-off tool calls and saves a transcript.

### Retries

HTTP targets (and the `http_judge` request) retry a transient failure before reporting it, so one
busy moment on the product does not read as a regression.

- **What is retried:** the statuses 408, 425, 429, 502, 503 and 504, and a dropped or refused
  connection (`ECONNRESET`, `ECONNREFUSED`, `EPIPE`, `EAI_AGAIN`, a connect timeout, "socket hang
  up"), including one dropped partway through the answer. Anything else is final: a 400 or 404 is a
  real answer.
- **A timeout is not retried.** A request that hits its own `timeout_ms` (or `--timeout`) fails as
  before. A slow model call is not a flaky network, and retrying it would multiply run time and cost.
- **A 401 or 403 is never retried:** it blocks the run (exit 3) after one request.
- **How many, and how long:** `--retries <n>` or `retries:` in `witnessbox.yaml`; default 2, so a
  request is sent at most 3 times. `--retries 0` (or `retries: 0`) sends every request once, as in
  0.2.0. The wait is 500 ms, then 1 s, doubling each time. A `Retry-After` header (seconds or an
  HTTP date) replaces that wait. No wait is longer than 10 s.
- **Retries are not hidden.** A case whose request needed more than one attempt carries
  `attempts` in `scorecard.json` (under `cases[].targets.<name>`; absent when there was one attempt),
  the saved response has `meta.attempts`, and the markdown scorecard says so under the totals, for
  example `faq-bot: 2 case(s) answered only after a retry`. A product that passes only on a retry is
  a signal worth acting on. If every attempt fails, the failure text ends with "(after N attempts)".
- **Out of scope:** `mcp` and `command` targets are never retried. The MCP SDK owns that transport,
  and re-running a command (an agent) is neither free nor idempotent.

## CI

| Exit | Meaning |
|---|---|
| 0 | PASS: no check on the gated target failed outside the known-failures list |
| 1 | FAIL: a new failing check, or a pass rate below `--min-pass-rate` |
| 2 | ERROR: usage or harness error, or nothing could be graded |
| 3 | BLOCKED: a required credential is unset or was rejected |

When you adopt Witnessbox, accept today's failures so that only new ones break the build:

```yaml
# known-failures.yaml
known_failures:
  - key: central-saturday/closes-6pm      # <case id>/<check id>
    reason: Saturday hours data not yet updated for this year's extension.
```

The scorecard lists known failures that now pass, so the list shrinks over time.

- `witnessbox gate scorecard.json --known-failures ...` re-gates a saved run without calling
  anything.
- `witnessbox validate <suite>` checks the suite's files without running it. It exits 2 if an entry in
  the suite's `known_failures` file names no check: a typo, or a case or check since renamed or removed.

GitHub Actions:

```yaml
- uses: actions/setup-node@v4
  with: { node-version: 22 }
- run: npx witnessbox run evals/ --known-failures evals/known-failures.yaml --out .witnessbox/run
  env:
    API_TOKEN: ${{ secrets.API_TOKEN }}
- uses: actions/upload-artifact@v4
  if: always()
  with: { name: witnessbox-run, path: .witnessbox/run }
```

Pin a version in CI (`npx witnessbox@0.3.0 run ...`) so a new release cannot change the gate.

Or use the Witnessbox action, which runs the same command, appends the markdown scorecard to the
job summary and fails the step on new failures:

```yaml
- uses: actions/setup-node@v4
  with: { node-version: 22 }
- uses: jgiannantonio/witnessbox@main   # pin a commit SHA in real use
  id: witnessbox
  with:
    suite: evals/
    known-failures: evals/known-failures.yaml
    # min-pass-rate: "0.9"
    # args: --gate-target product --concurrency 4
  env:
    API_TOKEN: ${{ secrets.API_TOKEN }}
- uses: actions/upload-artifact@v4
  if: always()
  with: { name: witnessbox-run, path: .witnessbox/action-run }
```

Inputs: `suite` (default `.`), `known-failures`, `min-pass-rate`, `args` (extra `run` flags, split
on spaces), `out` (default `.witnessbox/action-run`) and `version` (the npm version it runs,
default the current release). Outputs: `verdict` (`pass`, `fail`, `error` or `blocked`),
`exit-code` and `scorecard` (the path to `scorecard.md`).

To also post the scorecard on the pull request, set `comment: "true"` and give the job permission
to write pull request comments. A value other than `"true"`, `"false"` or empty stops the step
with exit 2 before anything runs, so a typo such as `"True"` cannot quietly turn the comment
off. The action keeps one comment per suite and edits it on each new
push instead of adding another. It posts with `github-token` (default the job's `GITHUB_TOKEN`)
through the `gh` CLI, which GitHub-hosted runners include. If the comment cannot be posted, for
example from a fork's read-only token, the step logs a warning and the gate's result stands.

```yaml
permissions:
  contents: read
  pull-requests: write
# ...
- uses: jgiannantonio/witnessbox@main   # pin a commit SHA in real use
  with:
    suite: evals/
    comment: "true"
```

Against live HTTP targets, add `--concurrency 4` (or `concurrency: 4` in `witnessbox.yaml`) to put
four cases to the product at once; the default is 1, one case at a time. A suite of 50 cases at 4 s
a request is 200 s serially and about 50 s at 4.

- Only the requests to the targets run in parallel. Recording, grading and output stay in case
  order, so the scorecard, `transcript.jsonl` and the numbered files in `responses/` come out the
  same as a serial run, whichever request finishes first. Within one case the targets still run in
  order. Judge calls (`--judge`, `--http-judge`) are made one at a time while grading, so
  `--concurrency` does not speed them up (above 1, the next cases do start while earlier ones are
  graded).
- It pairs with [retries](#retries): more requests at once means more chance of a 429, and a retry
  absorbs it.
- An MCP stdio target starts one server process per case in flight, so `--concurrency 4` runs four.
- Leave it at 1 for a target that is stateful (a case depends on an earlier one) or that binds a
  fixed port per process, such as a `start:` server that cannot take parallel requests.
- A rejected credential still ends the run with exit 3, and no new case is started after it.

## Configuration and environment

| Name | Where | Purpose |
|---|---|---|
| `targets`, `gate`, `cases`, `start`, `known_failures`, `max_source_age_days`, `retries`, `concurrency`, `probe`, `http_judge`, `redact_env`, `name`, `allow_unknown_keys` | `witnessbox.yaml` | suite config (see above) |
| `server`, `baseline` | `witnessbox.yaml` | 0.1.0 shorthand for targets `product` (mcp) and `baseline` (file) |
| `${NAME}` | target URL, headers, command/server env, `http_judge` | read from the environment, redacted everywhere |
| `--stdio`, `--url`, `--bearer-env`, `--header`, `--command` | CLI | a target from flags; replaces the suite's gated target |
| `--target`, `--gate-target`, `--baseline`, `--known-failures`, `--min-pass-rate`, `--max-source-age-days`, `--timeout`, `--retries`, `--concurrency`, `--out`, `--json`, `--html`, `--report-only` | CLI `run` | see `npx witnessbox --help` |
| `--allow-unknown-keys` | CLI (`run`, `record`, `gate`, `probe`, `call`, `validate`) | unknown keys become warnings: see [Unknown keys](#unknown-keys-are-an-error) |
| `--judge` + `WITNESSBOX_JUDGE_API_KEY`, `WITNESSBOX_JUDGE_MODEL`, `WITNESSBOX_JUDGE_BASE_URL` | CLI + env | enable `llm_judge` |
| `--http-judge` | CLI | enable `http_judge` |

### Unknown keys are an error

Every key Witnessbox reads is listed for its level, and a key that is not listed is an error, not
something to skip. A typo such as `gat: product`, `timeot_ms: 5` or `case_sensitve: true` would
otherwise be ignored and could pass a run that never checked what you meant. The levels are
`witnessbox.yaml` (top level, each target and its adapter block, `server`, `start`, `probe`,
`http_judge`), case files (the case, each call, each check, its `source` and its grader options),
recorded answer files, and known-failures files. Free-form maps (`vars`, `args`, `headers`, `env`,
`body`) are not checked.

```
$ witnessbox validate evals/
witnessbox: 2 unknown key(s) found. A misspelled key is ignored, ...:
  evals/witnessbox.yaml: targets[1].command.timeot_ms: unknown key; did you mean `timeout_ms`?
  evals/cases/fee.yaml: checks[0].grader.case_sensitve: unknown key; did you mean `case_sensitive`?
```

All unknown keys in the suite are listed in one pass, each with its file, its path and, when an
allowed key is within two edits, a suggestion. `validate` exits 2; `run`, `record`, `gate`, `probe`
and `call` exit 2 before contacting any target or starting any process.

To continue anyway (for example while migrating an older suite), pass `--allow-unknown-keys` or set
`allow_unknown_keys: true` in `witnessbox.yaml`. Each unknown key then prints as a warning on
stderr and is listed in the header of `scorecard.md` and as `unknown_keys` in `scorecard.json`. There is no
other opt-out.

## Security

- Tokens come only from environment variables (`${NAME}`, `bearer_env`). They are not allowed in
  request bodies or in templates.
- Every value Witnessbox reads from the environment is redacted from the stdout, the scorecard, the
  transcript and the saved responses. After a run, Witnessbox scans the run directory and fails if a
  known secret appears anywhere in it.
- An unset or rejected credential stops the run as BLOCKED (exit 3). It is never scored as a
  failure.
- Nothing leaves your machine unless a target or judge you configured makes a request. The test
  suite and all the examples run offline on 127.0.0.1.
- Both judges are opt-in, by flag.

## FAQ and limitations

- **Does it choose tools like an agent?** No. MCP cases script their calls. Witnessbox tests whether
  the answers are right, not whether an agent picks the right tool. To test an agent, run it as a
  `command` or `http` target.
- **Is there flakiness detection?** No. Each run grades one response per case and target. HTTP
  targets retry transient failures (see [Retries](#retries)), and the scorecard shows when one did;
  nothing re-asks the same question to measure variance.
- **Can it re-read my sources?** No. The staleness flag tells you when to re-read a source; it does
  not re-read it for you.
- Text graders read the whole answer, so a fact anywhere in a structured response passes a
  `contains` check. Prefer `json_path` on the field that matters.
- MCP transports: stdio and Streamable HTTP. Legacy HTTP+SSE is not supported. Token counts are an
  estimate (characters / 4).

## Showcase

[`showcase/`](showcase/) holds a real run: the public Context7 documentation MCP server and a plain
frontier model with no tools, on 12 sourced questions about recent library changes. The suite, the
scorecard, the transcript and every redacted response are committed as they came out.

## Library API

Everything the CLI does is exported:

- `runSuite`, `loadConfig`, `loadCases`, `createTarget`
- `evaluateGate`, `renderMarkdown`
- `gradeCheck`, `calibrate`
- `runProbes`, `McpSession`

## Roadmap

What comes next, and what is out of scope: [ROADMAP.md](ROADMAP.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). `npm test` runs offline. New adapters implement the
`Target` interface in `src/targets/adapter.ts`.

## Origin

Witnessbox was extracted from evaluation tooling that John Giannantonio built for a production MCP
server. That tooling scored real customer cases fact by fact against primary sources and a
frontier-model baseline. This repository is a fresh, generic rewrite of those ideas. It contains
none of that product's data.

## License

MIT. See [LICENSE](LICENSE).

# Roadmap

Witnessbox stays small: one CLI that judges AI products by the facts their answers contain, beside a
baseline. This page says what comes next and what is deliberately out of scope. Order can change when
users ask for something; open an issue.

## Where it stands (0.3.0)

- Targets: MCP servers (stdio and Streamable HTTP), HTTP APIs, local commands, and recorded answer
  files, scored side by side.
- Graders: text and JSON-path checks, probability calibration, an LLM judge and an HTTP judge.
- Every check carries a source URL and the date it was last read. Stale sources are flagged.
- Output: a markdown scorecard, `scorecard.json`, a JSONL transcript and every saved, redacted
  response.
- A CI gate fails only on new failures, or on a minimum pass rate.
- **HTML scorecard** (`--html`): one self-contained file with the target-by-target grid, each
  check's source and age, and links to the saved request and response behind every verdict.
- **`witnessbox init`**: `init [dir]` with a target flag (`--command`, `--http`, `--stdio` or
  `--url`) writes a `witnessbox.yaml` that validates and one example case to replace. With no flag,
  in a terminal, it asks for the target type, how to reach it and an optional baseline.
- Unknown keys in any suite file are errors, with a "did you mean" suggestion
  (`--allow-unknown-keys` turns them into warnings).
- On npm: `npx witnessbox`.
- A committed showcase run: a documentation MCP server against a plain frontier model, in
  [`showcase/`](showcase/README.md).
- **GitHub Action** (on `main`, not yet in a release): `action.yml` runs a suite, writes the
  scorecard to the job summary, can post it as a pull request comment (one per suite, edited in
  place), and gates on new failures.

## Next

Nothing is scheduled beyond releasing the action. Open an issue to move an item up from the list
below.

## Later, if people ask

- **Repeat runs** (`--repeat <n>`): pass rate and variance per case, to separate flaky answers from
  wrong ones.
- **Source re-check** (`witnessbox sources`): re-fetch each check's source and report whether the
  expected fact is still there, so `as_of` dates stay honest.
- **Case skeletons from real questions**: turn a list of customer questions into case files with
  empty checks. A person still writes and sources every fact.

## Not planned

- Scoring how an agent chooses tools. Run the agent as a `command` or `http` target and judge its
  answers instead.
- A hosted dashboard or service.
- Generating or auto-accepting expected facts. A check without a person and a source behind it is
  an opinion.

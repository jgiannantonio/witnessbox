# Roadmap

Witnessbox stays small: one CLI that judges AI products by the facts their answers contain, beside a
baseline. This page says what comes next and what is deliberately out of scope. Order can change when
users ask for something; open an issue.

## Where it stands (0.2.0)

- Targets: MCP servers (stdio and Streamable HTTP), HTTP APIs, local commands, and recorded answer
  files, scored side by side.
- Graders: text and JSON-path checks, probability calibration, an LLM judge and an HTTP judge.
- Every check carries a source URL and the date it was last read. Stale sources are flagged.
- Output: a markdown scorecard, `scorecard.json`, a JSONL transcript and every saved, redacted
  response.
- A CI gate fails only on new failures, or on a minimum pass rate.
- On npm: `npx witnessbox`.
- A committed showcase run: a documentation MCP server against a plain frontier model, in
  [`showcase/`](showcase/README.md).

## Shipped on main, not yet released

- **HTML scorecard** (`--html`): one self-contained file with the target-by-target grid, each
  check's source and age, and links to the saved request and response behind every verdict.
- **`witnessbox init`, first slice**: `init [dir]` with a target flag (`--command`, `--http`,
  `--stdio` or `--url`) writes a `witnessbox.yaml` that validates and one example case to replace.

## Next

1. **`witnessbox init` questions**: with no target flag, ask a few questions (target type, how to
   reach it, an optional baseline) instead of failing, then write the same files.
2. **GitHub Action**: run a suite on every pull request, post the scorecard as a comment, and gate on
   new failures.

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

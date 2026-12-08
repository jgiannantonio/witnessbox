# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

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

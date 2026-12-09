# Contributing

Thanks for taking a look. Witnessbox aims to stay small: a few well-made features over many half ones.
Please open an issue to discuss a new feature before writing a large change.

## Development

Requires Node 20 or newer.

```sh
npm install          # installs and builds dist/
npm run typecheck
npm run lint         # Biome
npm test             # Vitest, including end-to-end tests against the example server
npm run build
```

The tests run fully offline: they start the example servers (stdio MCP, and plain HTTP on
127.0.0.1:4319 / 4320), throwaway HTTP servers on random local ports, and a tiny node script for the
command adapter. Never add a test that calls a paid API or the public network; the LLM judge is
tested with a fake `fetch`, the http_judge with a local server.

New target adapters implement the `Target` interface in `src/targets/adapter.ts` (return the
requests made as call outcomes, plus a `Subject` for the graders) and need a local test server or
script, never a real service.

## Guidelines

- Graders must be deterministic and must never throw: a broken check is an `error` result.
- A check that cannot run must not pass. Prefer failing loudly at case load over guessing.
- Nothing secret may reach stdout, a transcript or a scorecard. Route output through the redactor.
- A key a parser reads must be in that level's allowed list in `src/case.ts` (`CASE_KEYS`,
  `GRADER_OPTION_KEYS`, and so on). Parsers read a mapping only through `guard`, which fails the first
  test that reads an unlisted key, and anything not listed is reported as an unknown key.
- Keep runtime dependencies to the MCP SDK and the YAML parser.
- Add a CHANGELOG entry under "Unreleased" for user-visible changes.

## Reporting a security issue

Please do not open a public issue for a vulnerability (for example a way to make a token
reach saved output). Contact the maintainer privately through the repository's security advisory page.

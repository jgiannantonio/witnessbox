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

The tests run fully offline: the end-to-end suite starts `examples/library-hours/server.mjs` over
stdio and a throwaway Streamable HTTP server on 127.0.0.1. Never add a test that calls a paid API
or the public network; the LLM judge is tested with a fake `fetch`.

## Guidelines

- Graders must be deterministic and must never throw: a broken check is an `error` result.
- A check that cannot run must not pass. Prefer failing loudly at case load over guessing.
- Nothing secret may reach stdout, a transcript or a scorecard. Route output through the redactor.
- Keep runtime dependencies to the MCP SDK and the YAML parser.
- Add a CHANGELOG entry under "Unreleased" for user-visible changes.

## Reporting a security issue

Please do not open a public issue for a vulnerability (for example a way to make a token
reach saved output). Contact the maintainer privately through the repository's security advisory page.

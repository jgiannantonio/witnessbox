# Showcase: a documentation MCP server vs a plain frontier model

A real Witnessbox run, committed as it came out: the suite, the scorecard, the transcript and every
saved (redacted) response. Nothing in `library-docs/run-20261210/` was edited after the run.

## What was compared

Twelve questions a developer might ask about widely used JavaScript and TypeScript libraries, put
to two targets on 2026-12-10:

| Target | What it is |
|---|---|
| `context7` (gated) | [Context7](https://context7.com), a public MCP server for library documentation, over Streamable HTTP (`https://mcp.context7.com/mcp`, no key). Each case makes one scripted `query-docs` call. There is no model in this loop: the "answer" is the documentation text Context7 returns. |
| `sonnet` | `claude-sonnet-5-5` (listed by Anthropic's models API with `created_at` 2026-09-28) through Anthropic's OpenAI-compatible chat endpoint. No tools, no system prompt, no date in the prompt, default temperature, `max_tokens: 1500`. The user message is the case's `task`, word for word. |

The suite is [`library-docs/witnessbox.yaml`](library-docs/witnessbox.yaml).

## How the cases were chosen

- Each case asks about something that changed in 2025 or 2026 in a popular library (Next.js,
  React, Vite, ESLint, TypeScript, Tailwind CSS, Astro, Zod), where a model trained earlier may be
  out of date. Some changes are older (React 19.2, Zod 4, Next.js 16's `proxy.ts`) and some are
  weeks old (Next.js 16.5, released 2026-12-02).
- Every check states one fact and links the official docs page, release post or changelog it comes
  from. Every source was read on 2026-12-10 (`as_of`).
- Context7 returns text, not JSON, so the checks are narrow `regex` or `contains` checks on the
  exact name, flag or version (for example `next build --analyze`, `@typescript/typescript6`,
  `19.3`). Before the run, each check was tried against a hand-written correct answer (all 21
  passed) and a vague or outdated one (all 21 failed).
- Context7 needs a library ID. For each library the ID is the first result `resolve-library-id`
  returned on 2026-12-10 (for example `/vercel/next.js`, `/reactjs/react.dev`). Each `query` was
  written once, from the question, before the run, and not changed after seeing results.

## Result

| | context7 | sonnet |
|---|---|---|
| Cases passed | **9/12** | 6/12 |
| Checks passed | **17/21** | 13/21 |

| Case | Change (release date) | context7 | sonnet |
|---|---|---|---|
| `next-proxy-file` | Next.js 16: `middleware` renamed to `proxy` | PASS | PASS |
| `next-build-analyze` | Next.js 16.5: `next build --analyze` (2026-12-02) | FAIL | FAIL |
| `next-go-route-handler` | Next.js 16.5: `route.go`, `experimental.goRoutes` (2026-12-02) | PASS | FAIL |
| `react-useeffectevent-stable` | React 19.2: `useEffectEvent` stable (2025-10-01) | FAIL (1/2) | PASS |
| `react-viewtransition-stable` | React 19.3: `<ViewTransition>` stable (2026-09-09) | PASS | FAIL (1/2) |
| `vite8-bundler-node` | Vite 8: Rolldown, Node 20.19+ / 22.12+ (2026-03-12) | PASS | PASS |
| `vite-tsconfig-paths` | Vite 8: `resolve.tsconfigPaths` (2026-03-12) | PASS | PASS |
| `eslint10-eslintrc` | ESLint 10: eslintrc removed (2026-02-06) | PASS | PASS |
| `ts7-keep-ts6-api` | TypeScript 7.0: keep the TS 6 API via `@typescript/typescript6` (2026-07-08) | FAIL (0/2) | FAIL (0/2) |
| `tailwind-scrollbar` | Tailwind CSS 4.3: `scrollbar-thin`, `scrollbar-thumb-*` (2026-05-08) | PASS | FAIL (1/2) |
| `astro-build-timings` | Astro 7.4: `astro build --timings` (2026-10-15) | PASS | FAIL |
| `zod4-email` | Zod 4: `z.email()`; `z.string().email()` deprecated | PASS | PASS |

Full detail, with the reason behind every failure: [`scorecard.md`](library-docs/run-20261210/scorecard.md).
The gate failed for `context7` (exit 1), as expected for a first run with no known-failures list.

What the run shows:

- Both targets got the changes from 2025 to early 2026 right (Next.js 16, Vite 8, ESLint 10,
  Zod 4).
- On four of the newest changes (Astro 7.4, Next.js 16.5 Go handlers, React 19.3, Tailwind 4.3) the
  model said it could not confirm the feature or that, as far as it knew, it did not exist, and
  offered older workarounds. It did not name the new API. Context7 returned the current docs for
  all four.
- Context7 lost one case the model won: the React reference page it returned shows
  `import { useEffectEvent } from 'react'` but never names the version (19.2) the question asked for.
- Neither target found the TypeScript 7 recommendation (below). Neither found `next build
  --analyze`: Context7 returned docs for the separate `next analyze` command; the model said it
  could not confirm a flag.

## Check audit

Every verdict was read against its saved response. Points a reviewer should know:

- **One `sonnet` pass a person would not award.** `tailwind-scrollbar/scrollbar-thin` passed
  because the answer suggests defining your own `@utility scrollbar-thin`. The answer says Tailwind
  has no first-party scrollbar utilities, which is out of date. The case still fails on its other
  check. The verdict is left as recorded.
- **A near miss for `context7`.** For `ts7-keep-ts6-api`, Context7 returned the other half of the
  alias setup: `typescript-eslint` declaring an optional `@typescript/native` peer aliased to
  TypeScript 7. It did not return the `@typescript/typescript6` package the TypeScript 7.0
  announcement recommends, so both checks fail.
- **One `sonnet` answer was cut off.** The `astro-build-timings` answer hit `max_tokens`
  (`finish_reason: length`). Its first sentence already says there is no single built-in profiler,
  and it suggests `--verbose`, `DEBUG=vite:*` and a CPU profile instead of `--timings`.
- **Docs vs answers.** A text check on Context7 passes if the fact appears anywhere in the snippets
  it returns (2,000 to 8,500 characters per case in this run). That is a lower bar than writing a correct answer: a person
  or an agent still has to read the snippets and pick the right one.

## Limits

- **12 cases is a demo, not a benchmark.** One run per target, no repeats, one author for the cases
  and the checks. Read it as "this is what Witnessbox output looks like on a real comparison", not
  as a ranking.
- **MCP cases script their tool calls,** so this tests the content Context7 retrieves for a fixed
  library ID and query, not whether an agent would choose that library, write that query or read
  the result correctly. To test an agent with Context7 attached, run the agent as a `command` or
  `http` target.
- **The questions favour a docs server on purpose:** they are about recent changes. On stable,
  well-known APIs a plain model does well (see the five cases both passed).
- **The model had no tools.** With web search, or with Context7 attached, it would likely do
  better; that would be a different comparison.
- **Facts go stale.** Every `as_of` is 2026-12-10, and the suite flags checks older than 90 days.
  Re-read the sources before re-using these expectations.

## Cost

`sonnet`: 663 input and 12,044 output tokens on `claude-sonnet-5-5`, at Anthropic's list price of
$2 / $10 per million tokens: about **$0.12**. Context7 needed no key and cost nothing.

## Reproduce

```sh
npm install
ANTHROPIC_API_KEY=... npx witnessbox run showcase/library-docs --out /tmp/library-docs-run
```

Exit 1 is expected while `context7` has failing checks. Answers from both targets will differ from
this run: the model is not deterministic and Context7's index changes.

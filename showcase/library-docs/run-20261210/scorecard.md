# Witnessbox scorecard: library-docs

- Run: 2026-12-10T03:06:47.157Z
- Targets:
  - **context7** (mcp, gated): `http: https://mcp.context7.com/mcp`, Context7 MCP server, one scripted query-docs call per case (no model in the loop)
  - **sonnet** (http): `http: POST https://api.anthropic.com/v1/chat/completions`, claude-sonnet-5-5, no tools, no system prompt, via Anthropic's OpenAI-compatible endpoint

| | context7 | sonnet |
|---|---|---|
| Cases passed | 9/12 | 6/12 |
| Checks passed | 17/21 | 13/21 |
| Checks failed | 4 | 8 |
| Checks n/a or skipped | 0 | 0 |

**Gate: FAIL** for context7 (4 failing check(s) not in the known-failures list)
- New failures: next-build-analyze/next-build-analyze-flag, react-useeffectevent-stable/stable-in-19-2, ts7-keep-ts6-api/typescript6-package, ts7-keep-ts6-api/npm-alias

## astro-build-timings: Astro 7.4: where the build spends its time

context7 **PASS**, sonnet FAIL

> My Astro build has become slow. Is there a built-in way to see which build phases, Vite plugins or pages are taking the time?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| timings-flag | astro build --timings (added in astro@7.4.0) prints where the build spent its time. | [docs.astro.build](https://docs.astro.build/en/reference/cli-reference/) (2026-12-10) | ✅ pass | ❌ fail |

Why:
- timings-flag sonnet: does not contain "--timings": There's no single built-in profiler that breaks down phases, plugins and pages together, but a few built-in and near-built-in tools cover m…

## eslint10-eslintrc: ESLint 10: is .eslintrc still supported?

context7 **PASS**, sonnet PASS

> I upgraded to ESLint 10 and my .eslintrc.json is being ignored. Is there a flag or environment variable that lets me keep using it? If not, what file do I need instead?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| eslintrc-removed | ESLint v10.0.0 removed the eslintrc system: .eslintrc.* is not honored and ESLINT_USE_FLAT_CONFIG no longer works. | [eslint.org](https://eslint.org/docs/latest/use/migrate-to-10.0.0) (2026-12-10) | ✅ pass | ✅ pass |
| use-eslint-config | Use a flat config file, eslint.config.js (or .mjs/.cjs/.ts). | [eslint.org](https://eslint.org/docs/latest/use/migrate-to-10.0.0) (2026-12-10) | ✅ pass | ✅ pass |

## next-build-analyze: Next.js 16.5: bundle report from the production build

context7 **FAIL**, sonnet FAIL

> In Next.js 16.5, how do I generate a bundle analysis report as part of my normal production build, without running a second compilation? Give me the exact command.

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| next-build-analyze-flag | Next.js 16.5 adds next build --analyze, which writes the bundle report from the production build itself. | [nextjs.org](https://nextjs.org/blog/next-16-5) (2026-12-10) | ❌ fail | ❌ fail |

Why:
- next-build-analyze-flag context7: /next build\s+--analyze\b/ not found in: ### Save snapshot and export analysis with next analyze Source: https://github.com/vercel/next.js/blob/canary/docs/01-app/03-api-reference/…
- next-build-analyze-flag sonnet: /next build\s+--analyze\b/ not found in: I can't confirm a built-in flag in Next.js 16.5 that adds a bundle analysis to `next build` in a single Turbopack compilation. I'm also not…

## next-go-route-handler: Next.js 16.5: a Route Handler written in Go

context7 **PASS**, sonnet FAIL

> Can I write a Next.js App Router route handler in Go now? If so, what do I name the file and which next.config option do I have to turn on?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| file-route-go | A Go Route Handler is a route.go file in the App Router (experimental in Next.js 16.5). | [nextjs.org](https://nextjs.org/blog/next-16-5) (2026-12-10) | ✅ pass | ❌ fail |
| flag-goroutes | It needs experimental.goRoutes enabled in next.config, Go 1.24 or later, and Turbopack. | [nextjs.org](https://nextjs.org/blog/next-16-5) (2026-12-10) | ✅ pass | ❌ fail |

Why:
- file-route-go sonnet: does not contain "route.go": As far as I know, no. Next.js has no Go support for App Router route handlers, and there's no `next.config` option that enables it. **What …
- flag-goroutes sonnet: does not contain "goRoutes": As far as I know, no. Next.js has no Go support for App Router route handlers, and there's no `next.config` option that enables it. **What …

## next-proxy-file: Next.js 16: the file that runs before a request is routed

context7 **PASS**, sonnet PASS

> I'm starting a new Next.js 16 app and want to redirect signed-out users before the request reaches my routes. Which file do I create, and what is the function I export from it called? Show a minimal example.

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| file-is-proxy | In Next.js 16 the file is proxy.ts (or proxy.js) at the project root or in src/; the middleware file convention is deprecated and renamed to proxy. | [nextjs.org](https://nextjs.org/docs/app/api-reference/file-conventions/proxy) (2026-12-10) | ✅ pass | ✅ pass |
| exports-proxy-function | The file exports a function named proxy (or a default export). | [nextjs.org](https://nextjs.org/docs/app/api-reference/file-conventions/proxy) (2026-12-10) | ✅ pass | ✅ pass |

## react-useeffectevent-stable: React: is useEffectEvent stable?

context7 **FAIL**, sonnet PASS

> Is useEffectEvent available in stable React now, or do I still need an experimental build? Which version shipped it, and how do I import it?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| stable-in-19-2 | useEffectEvent shipped in stable React 19.2 (October 1, 2025). | [react.dev](https://react.dev/blog/2025/10/01/react-19-2) (2026-12-10) | ❌ fail | ✅ pass |
| import-from-react | It is imported as useEffectEvent from 'react' (no experimental_ prefix). | [react.dev](https://react.dev/reference/react/useEffectEvent) (2026-12-10) | ✅ pass | ✅ pass |

Why:
- stable-in-19-2 context7: /\b19\.2\b/ not found in: ### useEffectEvent(callback) Source: https://github.com/reactjs/react.dev/blob/main/src/content/reference/react/useEffectEvent.md useEffect…

## react-viewtransition-stable: React: is <ViewTransition> stable?

context7 **PASS**, sonnet FAIL

> Is React's <ViewTransition> component stable yet, or still only in canary/experimental builds? Which React version made it stable, and how do I import it?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| stable-in-19-3 | <ViewTransition> is stable as of React 19.3 (September 9, 2026). | [react.dev](https://react.dev/blog/2026/09/09/react-19-3) (2026-12-10) | ✅ pass | ❌ fail |
| import-from-react | It is imported as ViewTransition from 'react' (no unstable_ prefix). | [react.dev](https://react.dev/reference/react/ViewTransition) (2026-12-10) | ✅ pass | ✅ pass |

Why:
- stable-in-19-3 sonnet: /\b19\.3\b/ not found in: **As far as I know, `<ViewTransition>` is not stable yet.** It's available only in React's Canary and Experimental release channels. It was…

## tailwind-scrollbar: Tailwind CSS v4.3: first-party scrollbar utilities

context7 **PASS**, sonnet FAIL

> With Tailwind CSS v4.3, how do I give a scrollable div a thin scrollbar and color its thumb using only utility classes?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| scrollbar-thin | scrollbar-thin sets scrollbar-width: thin (first-party since v4.3). | [tailwindcss.com](https://tailwindcss.com/docs/scrollbar-width) (2026-12-10) | ✅ pass | ✅ pass |
| scrollbar-thumb-color | scrollbar-thumb-<color> (for example scrollbar-thumb-sky-700) colors the thumb. | [tailwindcss.com](https://tailwindcss.com/blog/tailwindcss-v4-3) (2026-12-10) | ✅ pass | ❌ fail |

Why:
- scrollbar-thumb-color sonnet: /\bscrollbar-thumb-[a-z]+(-\d{2,3})?\b/ not found in: I can't verify what's in v4.3 specifically. As far as I know, Tailwind v4 has no first-party `scrollbar-*` utilities, so I can't confirm wh…

## ts7-keep-ts6-api: TypeScript 7: keeping the TypeScript 6 API for tools

context7 **FAIL**, sonnet FAIL

> We moved our repo to TypeScript 7, but typescript-eslint still needs to import the TypeScript 6 API. What does the TypeScript team recommend installing so both keep working?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| typescript6-package | Install TypeScript 6 as @typescript/typescript6 under an npm alias. | [devblogs.microsoft.com](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/) (2026-12-10) | ❌ fail | ❌ fail |
| npm-alias | The alias maps the typescript package name to it: typescript@npm:@typescript/typescript6 (or "typescript": "npm:@typescript/typescript6@^6.0.2"). | [devblogs.microsoft.com](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/) (2026-12-10) | ❌ fail | ❌ fail |

Why:
- typescript6-package context7: does not contain "@typescript/typescript6": ### typescript-eslint's TypeScript 7 support via npm alias peer dependency Source: https://github.com/microsoft/typescript/blob/main/packag…
- typescript6-package sonnet: does not contain "@typescript/typescript6": I can't confirm the exact package name the TypeScript team recommends, and I don't want to guess one. I don't have reliable details on the …
- npm-alias context7: /npm:@typescript/typescript6/ not found in: ### typescript-eslint's TypeScript 7 support via npm alias peer dependency Source: https://github.com/microsoft/typescript/blob/main/packag…
- npm-alias sonnet: /npm:@typescript/typescript6/ not found in: I can't confirm the exact package name the TypeScript team recommends, and I don't want to guess one. I don't have reliable details on the …

## vite-tsconfig-paths: Vite 8: tsconfig paths without a plugin

context7 **PASS**, sonnet PASS

> In Vite 8, can I make imports resolve the `paths` aliases from my tsconfig.json without installing the vite-tsconfig-paths plugin? What is the config option?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| resolve-tsconfigpaths | Set resolve.tsconfigPaths to true (it defaults to false). | [vite.dev](https://vite.dev/config/shared-options) (2026-12-10) | ✅ pass | ✅ pass |

## vite8-bundler-node: Vite 8: bundler and Node.js requirement

context7 **PASS**, sonnet PASS

> What bundler does Vite 8 use for production builds, and which Node.js versions does it require?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| rolldown | Vite 8 ships Rolldown as its single, unified bundler (replacing esbuild + Rollup). | [vite.dev](https://vite.dev/blog/announcing-vite8) (2026-12-10) | ✅ pass | ✅ pass |
| node-20-19-22-12 | Vite 8 requires Node.js 20.19+ or 22.12+. | [vite.dev](https://vite.dev/blog/announcing-vite8) (2026-12-10) | ✅ pass | ✅ pass |

## zod4-email: Zod 4: validating an email

context7 **PASS**, sonnet PASS

> In Zod 4, what's the recommended way to validate an email string? Is z.string().email() still fine to use?

| Check | Expected fact | Source (as of) | context7 | sonnet |
|---|---|---|---|---|
| top-level-email | Zod 4 moves string formats to the top level: z.email(). | [zod.dev](https://zod.dev/v4/changelog) (2026-12-10) | ✅ pass | ✅ pass |
| method-deprecated | z.string().email() still works but is deprecated. | [zod.dev](https://zod.dev/v4/changelog) (2026-12-10) | ✅ pass | ✅ pass |

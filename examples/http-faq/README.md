# Example: http-faq

A fictional "Example City Library" FAQ bot that is **not** an MCP server: a plain HTTP endpoint
(`POST /ask {"question"}` -> `{"answer"}`). Two cases, three targets, everything offline.

```sh
npx witnessbox run examples/http-faq      # 3-way scorecard, exits 1 (faq-bot's wrong DVD fee)
```

Witnessbox starts `node bot.mjs serve` (see `start:` in `witnessbox.yaml`), waits for
`/health`, runs every case against all three targets, then stops the bot:

| Target | Adapter | What it is |
|---|---|---|
| `faq-bot` | `http` | the live bot over HTTP (gated) |
| `faq-next` | `command` | the next release, `node bot.mjs ask --next`, question on stdin |
| `baseline` | `file` | recorded answers (`baseline.yaml`, hand-written sample) |

Deliberate defect: the live bot still quotes last year's DVD fee ($0.50 a day; the fictional
published fee is $1.00), so `dvd-late-fee` fails both the amount check and the must-not-say check.
The `library.example.org` URLs are placeholders on a reserved domain. The bot listens on
127.0.0.1:4319; free that port if the start step times out.

# Example: library-hours

A fictional "Example City Library" MCP server and three cases. Everything is offline and free.

```sh
npx witnessbox run examples/library-hours           # scorecard, exits 1 (one failing check)
npx witnessbox run examples/library-hours --known-failures examples/library-hours/known-failures.yaml   # exits 0
npx witnessbox probe examples/library-hours         # probe report, exits 1 (renew_loan)
```

Deliberate defects in `server.mjs`:

1. `get_branch_hours` serves 17:00 as Central's Saturday closing time; the (fictional) published
   hours say 18:00. The case `central-saturday` catches it.
2. `renew_loan` declares no required parameters, then rejects `{}` with `Request failed.`.
   The empty-args sweep catches it.

`baseline.yaml` is a hand-written sample that shows the baseline format; it is not output from a
real model. The `library.example.org` source URLs are placeholders on a reserved domain.

# Example: decision-engine

Two small suites for products that return **typed decisions with probabilities** instead of
prose, built around the request and response shape TypeSafe documents for its System One API
(Jev). Everything runs offline against `mock-decision-api.mjs`.

> `mock-decision-api.mjs` is a **mock of the documented shape**, not Jev: a few deterministic
> keyword rules produce the numbers. Witnessbox is not affiliated with or endorsed by TypeSafe.
> The live-API recipe in the main README was written from TypeSafe's public docs and has not
> been run against the live API.

```sh
# 1. Evaluate the decision product itself: probability checks + calibration metrics
TYPESAFE_API_KEY=mock-key npx witnessbox run examples/decision-engine          # exits 1

# 2. Use the decision API as a yes/no judge for text answers (http_judge grader, opt-in)
TYPESAFE_API_KEY=mock-key npx witnessbox run examples/decision-engine/judge --http-judge   # exits 1
```

The mock accepts any non-empty bearer token; `mock-key` is only there to show that the token is
read from the environment and redacted from every output (it appears as `mock…`).

Suite 1 (`witnessbox.yaml`, `cases/`): four support tickets. The case `task` is sent as the
decision `state`; checks read `$.answers.department.probabilities` (expected label),
`$.answers.is_urgent.noul` (expected true/false) and `$.answers.frustration.probabilities`.
Deliberate miss: the mock's rules do not know the word "froze", so `checkout-crash` is routed to
the wrong team and not flagged urgent.

Suite 2 (`judge/`): recorded support replies graded partly by deterministic checks and partly by
`http_judge` questions ("Does the reply apologise...?"). Without `--http-judge` those checks are
skipped. Deliberate defect: the outage reply offers a cache-clearing non-fix and no apology.

The mock listens on 127.0.0.1:4320. The `support.example.com` URLs are placeholders.

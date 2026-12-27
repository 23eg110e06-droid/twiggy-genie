# Eval report (2026-12-27)

| Metric | Value |
|---|---|
| Model | groq/openai/gpt-oss-20b |
| Intents run | 17 |
| Task success | 16/17 (94%) |
|   order | 6/6 |
|   unavailable | 7/8 |
|   clarify | 3/3 |
| Constraint violations | 0 |
| Run errors | 0 |
| Avg tool calls per intent | 3.4 |
| LLM requests | 70 |
| Latency per intent, p50 / p95 | 3.9 s / 5.6 s |
| Tokens in / out | 126639 / 3748 |
| Cost at list price | $0.0445 total, $0.00261 per intent |

## Failures

- #33 Delhi, "egg fried rice please": did not say why the request cannot be met

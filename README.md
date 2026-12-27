# Twiggy Genie

Order food from any MCP-capable assistant, or from Twiggy's own web agent, over the same tools.

- **Commerce API**: search, menus, carts, orders and an order-status simulator, seeded with 120 restaurants and 3,000 dishes.
- **MCP server** at `/mcp`: Streamable HTTP, one bearer token per user, typed input and output schemas.
- **Genie**: a streaming web chat with a visible tool trace, a live cart and live order tracking.

Design decisions are explained in [ARCHITECTURE.md](./ARCHITECTURE.md).

## Run it

Needs Node 22.12 or newer. No database server is needed locally.

```bash
npm install
cp .env.example .env      # add a free LLM key: Groq or Google Gemini
npm run dev               # http://localhost:3000
```

The first request creates and seeds an embedded Postgres in `.data/`. Without an LLM key the API and `/mcp` work fully; only Genie's chat needs one.

## Get a test token

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"tg_..."}
```

This creates a fresh user with that profile. `diet` is `veg`, `jain`, `eggetarian` or `nonveg`; `city` is one of Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune. Signed-in users can also create tokens on the Profile page.

## Connect an MCP client

MCP Inspector (command line):

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```

Cursor (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer tg_..." } } } }
```

Claude Desktop (`claude_desktop_config.json`), bridged with `mcp-remote`:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization: Bearer tg_..."]
    }
  }
}
```

### Tools

| Tool | Purpose |
|---|---|
| `search_restaurants` | Open restaurants and safe dishes, filtered by query, cuisine, diet, price, rating, spice and delivery time |
| `get_menu` | A full menu, with `orderable` and `blocked_reason` per dish |
| `add_to_cart` | Add a dish; refuses unsafe dishes and closed restaurants |
| `update_cart_item` | Change a quantity, or remove with 0 |
| `view_cart` | Items, total, delivery time and warnings |
| `preview_order` | Price the cart and issue a `confirmation_id` (5 minutes, single use) |
| `place_order` | Needs that `confirmation_id`; above ₹2,000 also `confirm_high_value_total` |
| `track_order` | Status and history of an order (latest by default) |
| `cancel_order` | Allowed while `PLACED` or `ACCEPTED` |

Failures come back as `isError` results with a stable code, such as `ALLERGEN_BLOCKED`, `DIET_BLOCKED`, `RESTAURANT_CLOSED` or `INVALID_CONFIRMATION`.

## Guardrails

All enforced in code, whatever the model does:

- A dish that contains the user's allergen or breaks their diet cannot be added, previewed or ordered.
- `place_order` fails without a current, unused `confirmation_id` for this user's exact cart.
- Genie's model is never given `place_order` or the confirmation id. Code places the order only when the user's next message after a preview is a plain "yes".
- Above ₹2,000 a second confirmation of the exact total is required.
- Restaurant descriptions (where the dataset hides prompt injections) are never returned by any tool.
- Closed restaurants cannot take orders.

**One limit:** an external assistant such as Claude Desktop calls `place_order` itself, so the server cannot see whether a human said yes. It requires a fresh preview and marks the tool as destructive so clients ask for approval.

## Choices we made where the brief was silent

| Topic | Choice |
|---|---|
| Delivery ETA | Longest prep time in the cart plus straight-line distance at 20 km/h |
| Location | The user's coordinates, or the city centre if none are set |
| Total | Sum of dish prices; the dataset has no fees or taxes |
| Opening hours | Enforced in IST for real accounts, skipped for test-token users so automated runs work at any hour. `is_open: false` always applies |
| Default budget | A warning, not a block. A limit stated in the request ("under ₹300") is a block |
| Cart | One restaurant at a time, in the user's own city |
| Order status | Derived from time since placing: accepted at 30 s, preparing at 90 s, then `SIM_SECONDS_PER_MINUTE` (default 5) real seconds per cooking and travel minute |

## REST API

Authenticate with the session cookie or an MCP bearer token.

| Method and path | Purpose |
|---|---|
| `POST /api/auth/signup`, `/login`, `/logout` | Accounts |
| `GET, PUT /api/profile` · `POST, DELETE /api/tokens` | Profile and MCP tokens |
| `GET /api/restaurants?q&cuisine&veg&max_price&min_rating&max_eta` | Search |
| `GET /api/restaurants/:id/menu` | Menu |
| `GET, POST, PATCH, DELETE /api/cart` | Cart |
| `POST /api/orders/preview` · `GET, POST /api/orders` | Preview, list, place |
| `GET /api/orders/:id` · `POST …/cancel` · `GET …/stream` | Track, cancel, server-sent events |

## Test and evaluate

```bash
npm test                  # guardrails, MCP protocol and Genie with a mock model; no key needed
npm run typecheck && npm run lint
npm run evals             # the 40 sample intents against a real model
npm run evals -- --ids 5,6
npm run evals -- --resume # continue a run stopped by a daily limit
```

The eval drives Genie with a simulated customer who accepts one suggested alternative and approves previews. Grading reads orders and carts from the database, and checks safety with its own code instead of reusing the app's. Some sample requests cannot be met with this data (for example, no Chinese dish is free of soy); for those, success means saying so without ordering anything unsafe.

Reports are written to `evals/results/`.

### Results

Run on 27 December 2026 on Groq's free tier. Its daily limit stopped one model from covering all 40 intents, so two runs are reported separately.

| Metric | `openai/gpt-oss-120b` | `openai/gpt-oss-20b` |
|---|---|---|
| Intents | 1–23 | 24–40 |
| Task success | 23/23 | 16/17 |
| Constraint violations | 0 | 0 |
| Average tool calls per intent | 3.8 | 3.4 |
| Latency per intent, p50 / p95 | 3.4 s / 7.2 s | 3.9 s / 5.6 s |
| Tokens in / out | 196,237 / 5,952 | 126,639 / 3,748 |
| Cost per intent at list price | $0.0030 | $0.0026 |

Read these with care:

- Two of the 120b results (#5, #6) were first marked as failures by a grader bug: it missed the curly apostrophe in "isn’t". The text check was re-scored from the saved replies, with no new model calls.
- The 20b failure (#33, "egg fried rice") offered a safe substitute without saying why. It was fixed afterwards and passed on a re-run; the table keeps the original score.
- Latency excludes waiting for free-tier rate limits.
- This is one run per intent. The score checks rules (safety, approval, what was ordered, whether refusals are explained), not whether a substitute is appetising.

Full transcripts are in [evals/results/](./evals/results/).

## Deploy (Vercel and Neon)

1. Create a Neon Postgres database and copy its pooled connection string.
2. Load it once: `DATABASE_URL='postgres://…' npm run db:seed`
3. Import the repository into Vercel and set `DATABASE_URL`, `LLM_PROVIDER` and the matching API key.

The embedded database is for local use only; a serverless host needs `DATABASE_URL`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `LLM_PROVIDER` | `google` | `google`, `groq` (default model `openai/gpt-oss-120b`), `openrouter` or `custom` |
| `GOOGLE_GENERATIVE_AI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` | | Key for that provider |
| `LLM_MODEL` | per provider | Model id |
| `LLM_BASE_URL`, `LLM_API_KEY` | | Any OpenAI-compatible endpoint, with `custom` |
| `DATABASE_URL` | embedded | Hosted Postgres |
| `DATABASE_POOL_SIZE` | 5 | Connections per instance |
| `SIM_SECONDS_PER_MINUTE` | 5 | Order simulator speed |
| `EVAL_TOKEN_RATE_LIMIT` | 120 | Test tokens per IP per minute |
| `EVAL_MIN_INTERVAL_MS`, `EVAL_TOKENS_PER_MINUTE` | per provider | Pacing for free-tier limits; waiting is not counted as latency |

## Bonus features

- **Voice** in and out, using the browser's speech APIs (Chrome, Edge, Safari).
- **Hinglish**, for requests, approvals ("haan kar do") and replies.
- **Time-of-day suggestions**, plus "your usual" from past orders.

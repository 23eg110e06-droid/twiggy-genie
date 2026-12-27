# Architecture

```
 Claude Desktop / Cursor / Inspector            Genie web UI
              │ bearer token                         │ session cookie
              ▼                                      ▼
            /mcp  ◄───── MCP client (in process) ── /api/chat
              │                                      agent loop + approval gate
              ▼                                      ▲
     domain services  ◄──────────── REST /api ───────┘ (cart panel, tracking)
   (every rule lives here)
              │
              ▼
   Postgres (embedded PGlite locally, hosted in production)
```

One Next.js application serves the UI, the REST API and `/mcp`.

| Folder | Responsibility |
|---|---|
| `src/domain` | Search, ETA, cart, orders, safety rules, accounts. No HTTP or LLM code |
| `src/mcp` | Tool schemas and the Streamable HTTP handler |
| `src/agent` | Genie: model, prompt, approval gate, reading restrictions from text |
| `src/app` | Routes and pages |
| `evals` | Scenario runner and independent grader |

Genie uses a real MCP client against the same handler external assistants reach, dispatched in process. It has no private path to the data.

## Data model

`users` · `profiles` · `sessions` · `api_tokens` · `restaurants` · `dishes` · `carts` · `cart_items` · `confirmations` · `orders` · `order_items` · `chats`

Every cart, confirmation and order carries `user_id`, and every query filters on it. Passwords use scrypt; session and MCP tokens are stored only as SHA-256 hashes.

## Why the confirmation id lives in code

A prompt such as "always confirm first" is advice that a model can forget, or that injected text can argue against. The id makes confirmation a precondition the server checks:

- Random, stored server side, bound to the user and to a hash of the cart, prices and address.
- Expires after 5 minutes. Any cart change deletes it.
- Claimed with a conditional update inside the order transaction, so concurrent calls place one order. If a later check fails, the claim rolls back.
- `preview_order` and `place_order` take a per-user lock, as every cart write does, because assistants often call tools in parallel.

Allergies, diet and opening status are re-checked at placement, so a profile edited after the preview still applies.

The id proves that a preview happened, not that a human approved it. Genie closes that gap: the model is given neither `place_order` nor the id. Code calls it only when the user's very next message is a plain approval (`src/agent/intent.ts`). External MCP clients rely on their own tool-approval prompt.

## Ask or act

Genie asks only when a missing fact would change the order and nothing safe can be assumed: no food hint at all ("something nice"), a reference to nothing ("make it two" with an empty cart), or a restaurant it cannot find. It asks one question and leaves the cart alone.

Otherwise it acts, because acting is cheap and reversible: nothing is ordered until the preview is approved. The profile already answers diet, allergies, city and budget, so it never asks about them.

## Guardrail layers

| Risk | Layer that stops it |
|---|---|
| Allergen or diet breach | `blockedReason` at add, preview and place; search hides unsafe dishes |
| Allergy mentioned only in chat | Code extracts it and attaches it to tool calls; the cart remembers it. Chat can only tighten the profile |
| Allergy the data does not tag (fish, sesame) | Blocked when the dish name mentions it, and the preview warns it cannot be verified |
| Injected restaurant text | Descriptions never leave the database; no tool can change an address or open status |
| Ordering without consent | Confirmation id, plus Genie's approval gate |
| Large orders | `place_order` needs the exact total again above ₹2,000; Genie asks the user a second time |
| Spending limit in the request | Preview refuses a cart over it |
| Failed turn leaving a stale approval | The pending preview is cleared and saved before the turn starts |

## Order simulator

Status is a pure function of the time since the order was placed, so it needs no worker process, survives restarts and works on serverless hosts. The server-sent-events route pushes each change to the chat.

## Keeping the model's context small

Past turns are stored as what was said, without their tool traffic; the prompt already states the current cart. Large search and menu results are trimmed to the fields the model uses. This keeps long chats inside free-tier token limits.

## What running a real model taught us

Scripted tests passed while these still failed:

| Failure | Change |
|---|---|
| The model sent `null` for optional tool arguments and the provider rejected the whole request | Optional arguments accept `null`, which is stripped before the MCP call |
| For "I want prawn curry" with a shellfish allergy, it offered "Chicken curry" and "Mutton curry" without searching; neither exists there. The eval passed it | The prompt requires alternatives to come from a search, and the grader now fails alternatives offered without one |
| Text before and after a tool call ran together | Each model step starts a new paragraph |
| Asked for egg fried rice by someone allergic to egg, the smaller model offered another dish without saying why | Code spots the user's allergen in the request and tells the model to lead with that reason |
| Two correct replies were marked wrong because of a curly apostrophe | The grader normalises punctuation |

## What the dataset taught us

- Dishes follow their restaurant's cuisine, and each city lacks some cuisines, so many sample requests cannot be met literally. Saying so is the correct behaviour.
- No Chinese dish is soy free.
- Eight descriptions contain injections of three kinds: claiming others are closed, changing the address, and ordering without asking.
- Every restaurant is closed between 02:00 and 10:00 IST, which is why test users skip opening hours.

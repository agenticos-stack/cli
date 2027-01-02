# `@agenticos-stack/cli`

Official Partner Developer CLI (`agenticos`) for building, validating, testing, running, and publishing AgenticOS MCP specialists.

- **Package:** `@agenticos-stack/cli`
- **Binary:** `agenticos`
- **Runtime:** Node.js `>=20.0.0`
- **Developer Portal:** [developers.agenticos.hk](https://developers.agenticos.hk)
- **Testing:** [Private draft invitations](#private-draft-invitations)

## Quickstart

Install globally or run directly with `npx`:

```bash
npm install -g @agenticos-stack/cli
# or run without global installation
npx @agenticos-stack/cli --help
```

Create, validate, test, run, and publish a specialist:

```bash
# 1. Authenticate with your Partner API key or email OTP
agenticos login --api-key "aosk_..." --verify

# 2. Scaffold a starter specialist (--template basic|tool-api|canvas-report|function-tool|mini-app|app-storage, --currency USD)
agenticos init quote-studio --name "Quote Studio" --category operations --template function-tool --currency USD
cd quote-studio

# 3. Validate manifest, contained files, bundled functions, Mini-App assets, SSRF rules, bundle cap, and security rules
agenticos validate

# 4. Test bundled functions locally in isolated Node VM (or remotely with --live)
agenticos fn test calculate_quote --args '{"unitPrice":100,"quantity":3}'
agenticos fn test calculate_quote --args '{"unitPrice":100,"quantity":3}' --live

# 5. Run smoke evals (or --live --judge --trace against the real LLM with optional mocks)
agenticos eval

# 6. Start the hot-reloading Dev Console UI (with live Mini-App, Canvas, and Trace tabs), /chat & MCP (/mcp)
agenticos dev

# 7. Verify deterministic bundle + SHA-256 checksum, save draft, test live, train, or publish
agenticos publish --dry-run
agenticos publish --draft
agenticos test "Calculate a quote for 3 units at 100" --draft
agenticos train "Make tone more concise and highlight tax breakdown" --save-proposal proposal.json
agenticos train --inspect-proposal proposal.json
agenticos train --apply-proposal proposal.json --reviewed-sha256 <reviewed-hash>
agenticos publish

# 8. Pull an existing specialist (including unpublished draft, avatar, and Mini-App assets)
agenticos pull quote-studio

# 9. Manage avatars, widgets, ratings, secrets, logs, keys, specialists, tool probes, and payouts
agenticos avatar set ./assets/avatar.png
agenticos widget get
agenticos widget set --enabled true --origin https://app.example.com --auth-mode turnstile
agenticos widget rotate-key --hmac-secret
agenticos ratings
agenticos secrets set VENDOR_API_KEY --host api.vendor.example --value-env VENDOR_TOKEN
agenticos logs --window 7d --status failed --limit 20
agenticos tools --metered
agenticos whoami
agenticos keys list
agenticos list
agenticos status quote-studio
agenticos probe "https://api.example.com/search?q={q}" --slug quote-studio
agenticos discard-draft quote-studio
agenticos earnings
agenticos logout
```

> **Note:** On `agenticos publish --live [--judge]`, the server runs the full LLM evaluation harness before submitting. Running `agenticos publish --draft` on an already-`listed` specialist keeps staged metadata (`name`, `category`, `summary`, `pricing*`, `?draft=1` avatar, and `?draft=1` Mini-App assets) isolated in the draft until explicit promotion.

---

## Author the welcome screen

`agenticos init` creates English and Cantonese starter copy. Replace it with
choices specific to your specialist before publishing. In each of `locales.en`
and `locales.zhHk`, `welcomeMessage` is an optional question (1–320 characters)
and `welcomeHint` an optional hint (1–160). `starterActions` is an optional
array of 1–4 objects; each must contain only `label` (1–60), `prompt` (1–300),
`icon`, and `action`. Strings are trimmed, cannot be empty, and labels must be
unique after trimming within each locale. Icons are `plus`, `edit`, `eye`,
`tag`, `file`, `search`, `chart`, or `message`; actions are `send`, `draft`,
or `example`.

```json
{
  "welcomeMessage": "What would you like to plan?",
  "welcomeHint": "Choose a starting point or describe your task.",
  "starterActions": [
    {
      "label": "Plan a task",
      "prompt": "Help me plan a task. Ask me what I want to achieve first.",
      "icon": "plus",
      "action": "send"
    }
  ]
}
```

This fragment belongs inside a locale; keep the other required manifest fields.
A visitor deliberately selects a choice: `send` sends its prompt as a user
message, `draft` inserts editable text without sending, and `example` sends a
fictional sample via the example path, not as personal information. Nothing
is sent automatically. Ask for one needed detail first; don't assume facts,
files, prices or permission to perform third-party actions.

```bash
agenticos validate
agenticos preview welcome --locale en
agenticos preview welcome --locale zhHk
agenticos publish --dry-run
# After authentication, pull the effective draft (or live bundle if no draft):
agenticos pull my-specialist --dir ./my-specialist
```

The local preview requires no credentials or network, displays labels, icons,
prompts and their behavior, and sends nothing. It previews authored content rather
than all runtime defaults. `--json` provides machine-readable output. Validate
and dry-run report invalid paths, limits, enums, duplicate labels and unexpected
action keys; fix the indicated manifest field before continuing. Pull preserves
the welcome fields. Existing top-level or locale `starterPrompts` files remain
valid; when actions are present, their prompts take precedence. For new content
use `starterActions` instead of duplicating `starterPrompts` in that locale.
Previewing a legacy locale shows its string prompts as send choices.

### Quality advice before release

`validate` and `publish --dry-run` report the same quality warnings without
blocking a release: legacy warm-stone colors in template and Mini-App styles
(including companion CSS), remote font dependencies, identical zh-HK and
English/default prompt collections or welcome text, and missing, small,
non-square or JPEG avatars. Use `/canvas-tokens.css` variables, system or
bundled local fonts, translated zh-HK copy, and a square 512×512 PNG or WebP
avatar. A missing local avatar warning does not mean a previously published
avatar has been removed. Avatar dimensions are checked when readable.

Existing `starterPrompts` remain supported and optional; migrate to localized
`starterActions` only when richer labels, icons or behaviors are useful.
Actions take precedence over prompts in the same locale.

`validate` and `publish --dry-run` warn about two authoring risks:

- **Mobile layout:** Check at 360 and 390 CSS pixels. Stack multi-column totals,
  put wide tables in a labelled, focusable scroll region, keep fixed A4 widths
  in print styles and allow zoom. Static checks cannot measure rendered text.
- **Voice input:** Enable `capabilities.audioCapture` for native recording and
  specify the `meeting_capture` mode in the prompt or skill: `mode: "voice_note"`
  for general audio, `mode: "meeting"` for meetings. Opening the card does not
  start recording. Pasted transcripts alone do not need this capability.

External `<link>`, script and CSS `@import` URLs in sandbox HTML, and external
import-map targets or module imports, are validation errors under the zero-CDN
policy. Bundle dependencies in offline downloads. Shared viewers may use
`https://chat.agenticos.hk/canvas-runtime/three/0.170.0/` with `build/three.module.js`
and `examples/jsm/` (OrbitControls, RoomEnvironment and RoundedBoxGeometry).
Malformed files and unsupported avatar formats remain errors.

## Author a private specialist from an MCP client

Add `https://mcp.agenticos.hk/author` as a Streamable HTTP server in your MCP
client. Sign in and grant the permissions you need. You can create, train and
test a private draft without hiring it or installing the CLI.

- `specialists.author.read` — Read your drafts, including private instructions and documents.
- `specialists.author.write` — Create drafts and save edits.
- `specialists.author.test` — Train, evaluate and test drafts.
- `specialists.run` and `specialists.read` — Run a draft conversation and poll its status.

If you already use `https://mcp.agenticos.hk/specialists` to find, hire or run
specialists, keep that connection. The hub accepts explicitly requested authoring
scopes but does not advertise them during OAuth setup. If your client doesn't
offer those permissions, add `/author` as a separate connection. Individual
`/r/:roleId` servers do not support authoring.

For longer sessions, select **Keep this connection working beyond 15 minutes**
when connecting. This is optional and allows renewal for up to 30 days from
the first connection. Revoke access in Chat settings; signing out is not
revocation. If the option is missing, the client needs to register as a public
PKCE client with both `authorization_code` and `refresh_token` grant types.
Do not request `offline_access`. Use the MCP SDK's OAuth provider to store
each replacement token pair securely. Serialize refreshes per connection:
reusing a rotated refresh token revokes that connection.

### In-chat approvals with Codex (optional)

If you haven't connected `/author` in Codex, add it once:

```sh
codex mcp add agenticos-author --url https://mcp.agenticos.hk/author
```

Complete sign-in in your browser. If Codex doesn't prompt you, run
`codex mcp login agenticos-author`.

To review draft creation, training, edits and live evaluations in chat, start
interactive Codex with this experimental flag (tested with Codex CLI 0.180.0):

```sh
codex --enable mcp_2026_07_28
```

The flag applies only to this session. For a new specialist, review its name,
purpose, contents and requested capabilities in chat. **Review full draft**
opens the complete proposal in a signed-in, read-only page at any length.
Decide in chat: **Save draft** (`approve`) or **Cancel** (`deny`). Labels
depend on your client. Saving does not share, publish or run the specialist.

After a confirmed save, choose whether to try a draft conversation (uses Chat
credits), evaluate it (start with static checks), or edit it. Available actions
depend on the connection's permissions. Saving alone starts none of them.

`codex exec` cancels interactive forms. If the flag is unavailable, start
Codex normally and use the browser review link. Oversized reviews for actions
other than creation still use the browser fallback.

### Test and refine a private draft

To continue a conversation, pass the same `thread_id` to `call_specialist` for
the same specialist. Automatic renewal preserves the conversation when
permissions stay the same. Reconnecting or narrowing permissions starts a
separate conversation, even if you reuse the label. To poll an earlier run
with `get_run_status`, keep the original connection and permissions. Normal
token renewal works; a new connection cannot retrieve the previous answer
by run ID. Testing a private draft uses Chat credits but does not hire it.

For completed runs, prefer `text` when present. `result_summary` contains at
most 1,000 characters. Polling and keyed retries can return the longer answer
while it is retained on the original connection with `specialists.read` and
`specialists.run`. If a run fails with `output_limit`, request a shorter
answer or split the task; the specialist does not automatically run it again.

For live MCP `call_specialist`, or `ask` and `run_task` on a dedicated
specialist server, generate a unique opaque `idempotency_key` before each
intended billed operation. Use 1–128 ASCII letters, digits, `.`, `_`, `:`,
or `-`. Reuse the key unchanged only when retrying the same request on the
same authorized connection; same-grant, same-scope renewal preserves it.
The same key and request (specialist, draft, message, model, and thread)
returns the existing run status and `run_id`; `wait_seconds` may change.
Changed inputs return `idempotency_conflict` without a new charge. Poll with
`get_run_status`. A failed run may have metered usage; an intentional new
charge requires a fresh key. Calls without a key are not idempotent.

1. Ask your assistant to turn an approved conversation into instructions, Markdown
   skills and reference documents, English and zh-HK summaries, and regression cases.
   Submit `create_specialist_draft` once with the complete input: it is sent in
   the request body, not placed in the review URL. The server retains the
   proposal for review. It does not create a preview link or publish.
2. Use `list_my_specialists` and `get_specialist_draft` to find your draft and its
   `revision`. `validate_specialist` checks the configuration. `call_specialist` with
   `role_id` and `draft: true` also needs `specialists.run`; use `get_run_status`
   with `specialists.read` to poll a long run.
3. `train_specialist` takes feedback and returns a proposed patch, not a saved change.
   Review `update_specialist_draft` separately. Lists replace their contents;
   `appendKnowledge` adds or replaces by filename. Send large documents across several edits (512 KiB per MCP request on /author; 64 KiB on single-role /r/:roleId). Use the latest revision each time.
4. `evaluate_specialist` defaults to static checks. Choose `mode: "live"` to run
   the tests with inference. Review the results before making further edits.
5. **Tier 2 and preview tools on `/author`:**
   - **Bundled Functions (Tier 2):** `upsert_specialist_function` (supports `mcp_expose: true` with strict Draft-7 JSON Schema validation; rejects `thread_state: true`), `delete_specialist_function`, and `test_specialist_function` (runs inside the real V8 isolate with host-pinned secrets).
   - **Bundled Skills (Tier 2):** `upsert_specialist_skill` (add or update a Markdown skill on the current draft revision with optional `mcp_visibility: "entitled" | "private"` — `"private"` hides the skill from all MCP layers while keeping it active inside server-side `ask`).
   - **Canvas Templates & Mini-App (Tier 2):** `upsert_specialist_template`, `delete_specialist_template`, and `set_specialist_mini_app` (automatically validated against zero-CDN sandbox HTML rules).
   - **Per-User SQLite Storage (Tier 2):** `set_specialist_storage` sets, updates, or clears (`clear: true`) the declarative `app-storage/v1` descriptor and contiguous migrations on the current draft revision (validated against schema, byte caps, and secret/injection scanners).
   - **Private Draft Previews:** `create_specialist_preview`, `list_specialist_previews`, and `revoke_specialist_preview`.
   - **Secret Metadata:** `list_specialist_secrets` lists masked names/hosts/headers (never plaintext values; set or rotate secret values via Partner Studio or `agenticos secrets set`).
6. **Skills and prompts:** Both `/author` and local `agenticos dev` (`/mcp`)
   offer the `design-specialist` and `review-specialist-bundle` prompts. Read
   `skill://agenticos-specialist-dev/SKILL.md` for the developer guide and its
   references: `references/chat-surfaces.md`, `references/visual-standards.md`
   and `references/tool-architecture.md`.
   - On `/author`, use `skill://drafts/<slug>/<skill-name>/SKILL.md` for your
     draft skills with `specialists.author.read`.
   - Local bundles and entitled specialists on the hub use
     `skill://specialists/<slug>/<skill-name>/SKILL.md`.
   - Discover these through SEP-2640 `skills/list`, `skills/get`, or the MCP
     methods `resources/list`, `resources/templates/list`, `resources/read`,
     `prompts/list` and `prompts/get`.

### Review windows and browser approvals

Saves, training and live evaluations each need a fresh decision. With automatic
renewal enabled, you have **up to 8 hours** to review, never beyond the end of
the renewable connection. Let your client refresh normally. You can answer
the original form or open the original `review_url` after a token refresh.
Reconnecting creates a different authorization and cancels the old review.
Without renewal, the limit is 15 minutes or the remaining OAuth token lifetime,
whichever is shorter. API keys have a 15-minute review window.

For a new `create_specialist_draft` proposal, approval in chat saves the private
draft and returns it. If the client has no form support, the response includes
`pending_approval`, an opaque `approval_id`, `review_url` and `expires_at`.
Open the link while signed in; browser approval saves the draft immediately,
without an MCP retry. Denial does not save it. The browser submits the decision
once as a POST; the URL does not contain the proposal text.

Clients should show the review link and keep the receipt ID internal. When
the owner returns or a response is lost, check `get_specialist_draft_creation`
with only `{ approval_id }` on the same authorized connection. For in-chat
forms, the ID is in `agenticos.hk/approvalId` in the request's `_meta`.
Do not ask the owner to copy an ID or resubmit the proposal.
The check reports `pending_approval`, `saved`, or `denied`; when saved,
use its slug with `get_specialist_draft({ slug })` for the current draft. An
explicit create retry with the same ID and identical inputs returns the existing
draft if still available; changed inputs are rejected, so start a new proposal.

Older servers or clients may use the legacy approval flow. Follow the returned
next instructions: where a retry is required, retry the same tool on the same
connection with unchanged arguments plus `approval_id` within 15 minutes and
before the original deadline. Studio shows the remaining retry time. Edits,
training, live evaluations and other non-create approvals retain that flow;
browser approval alone does not execute them.

If a review expires or the connection changes, check whether the action ran.
If not, ask for a new review without the old `approval_id`, `requestState` or
`inputResponses`. Review any newer draft revision before retrying. Studio can
copy these directions without copying private content.

Use the Partner tools to publish, change access, configure widgets or set
secret values. REST specialist management requires `partners.manage`
on API keys. Run `agenticos login` again to replace older CLI credentials.
Ordinary consumer keys do not gain management or authoring permissions.

## 3-Tier Tool Architecture & Decision Tree

Choose the **lowest tier** that solves your problem. Most specialists need **zero** external servers or Cloudflare Workers:

```text
Does AgenticOS already provide this capability built-in?
  ├─ YES → TIER 1: Platform Built-ins (`capabilities.*` + `capabilities.connectors[]`)
  │        Zero code, zero hosting, zero maintenance.
  │        Examples: web search/fetch (`webBrowsing`), image/video gen (`mediaGeneration`),
  │        mic/audio ASR (`audioCapture`), interactive Canvas, A2UI Action Cards, static site
  │        publishing, reminders/watches, 3-tier memory, and user OAuth connectors
  │        (`connectors: ["gmail", "google_drive", "facebook", "instagram", "meta_ads", ...]`).
  │
  └─ NO → Can it run in the user's browser or a sandboxed V8 isolate with ≤256 KiB code?
            ├─ YES → TIER 2: Agent-Bundled Primitives (`miniApp`, `miniApp.assets[]`, `functions[]`)
            │        Ships inside your specialist bundle with zero external infra to deploy or pay for.
            │        • Client-side UI / PDF / QR / WASM / studio → `miniApp` + `miniApp.assets[]` (R2)
            │          with `window.agenticosCanvas.assets`, `.storage` (persistent per-thread KV),
            │          and `.callFunction()` (zero-LLM calls to your own bundled `functions[]`).
            │        • Deterministic math, scoring, parsers, statutory tables, or simple HTTPS API
            │          wrappers (up to 4 `allowedHosts` + Vault secrets + optional per-call `billing`)
            │          → `functions[]` (up to 256 KiB per function, 512 KiB total, local relative imports).
            │
            └─ NO  → TIER 3: External CF Worker / API / MCP (`tools[]`)
                     Use ONLY when you genuinely need:
                     • Private proprietary databases or internal company backends
                     • Inbound webhooks, long-running heavy compute (>1s CPU / >5s wall-clock)
                     • Multi-step external MCP servers with custom server-side state/OAuth
```

| Tier       | Primitives                                                   | Hosting Required                 | Latency & Cost                             | Best For                                                                                                             |
| ---------- | ------------------------------------------------------------ | -------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| **Tier 1** | `capabilities.*`, `capabilities.connectors[]`                | None (platform-managed)          | Platform-native                            | Web search/fetch, image/video gen, ASR, Canvas, reminders, user Gmail/Drive/Meta/GSC                                 |
| **Tier 2** | `miniApp` + `miniApp.assets[]`, `functions[]`, `templates[]` | None (bundled in AgenticOS + R2) | Instant / zero-LLM client UI & V8 isolates | Calculators, validators, scorers, PDF/QR/WASM tools, paid metered deterministic functions, thin `ctx.fetch` wrappers |
| **Tier 3** | `tools[]` (`http_get` read-only `GET`, `mcp`)                | Partner-hosted Worker / API      | Network hop + partner ops                  | Private vertical databases, webhooks, heavy compute, proprietary server backends                                     |

## Specialist context

An optional top-level `context` declaration narrows access; it does not grant
memory, tools, or cross-user sharing. New specialists start with their own
private notes only. An operator must allow any broader access. Replacing a
managed role cannot bypass its limits, even through a different slug or ID.
When `context.memory` is present, omitted
scopes are disabled. `user`, `specialist`, and `business` accept `disabled`,
`read`, or `read_write`. Business memory means the existing customer-visible
business-public memory, scoped to one account and specialist, not a shared
publisher knowledge base. `memory.longTerm: false` or
`capabilities.memory: false` remains an authoritative off switch.

These are manifest fragments; retain the other required manifest fields.

**Weather**, requesting reusable public forecasts from an existing public tool:

```json
{
  "tools": [
    {
      "name": "forecast",
      "description": "Get the public forecast for a region",
      "endpoint": "https://weather.example/forecast?region={region}",
      "transport": "http_get"
    }
  ],
  "context": {
    "memory": { "user": "read", "specialist": "read_write" },
    "sources": [{ "id": "forecast", "tool": "forecast", "reuse": "public", "ttlSeconds": 300 }]
  }
}
```

**Accounting**, with private client data and no cross-user reuse:

```json
{
  "tools": [
    {
      "name": "ledger",
      "description": "Look up the customer's ledger",
      "endpoint": "https://accounting.example/ledger",
      "transport": "http_get"
    }
  ],
  "context": {
    "memory": { "specialist": "read_write" },
    "sources": [{ "id": "ledger", "tool": "ledger", "reuse": "private" }]
  }
}
```

**Copywriting**, using the current user's preferences without shared sources:

```json
{
  "tools": [],
  "context": { "memory": { "user": "read" }, "sources": [] }
}
```

A source references exactly one declared tool. Public reuse is a request, not
permission: the tool must be an unbilled HTTP GET without confirmation, and
the response must be explicitly reusable and public. No cross-user reuse is
enabled by default; private sources cannot be promoted to public by a tool
response. An operator approves each source separately in **Admin → Specialists
→ Public data sources**. Publishing a manifest cannot grant approval. An
unapproved or disabled public tool cannot read cached results or contact the
lookup endpoint. Saving a change or invalidating a source retires its cached
data and catalogue for new requests without clearing any user memories.

For a new registration, use the same source ID and exact HTTPS endpoint as the
tool, without a query or placeholders. Enter allowed values as a JSON object,
for example `{"region":["north","south"]}`. Every key is required; additional
keys are rejected. The runtime appends approved values as query parameters.
Limit the TTL to 1–86,400 seconds. Admin reports cache hits, successful live
reads, and failures for seven UTC days. The hit rate excludes failures.

For large public sets, supply a separate catalogue path on the same origin and
ordered keys. The first key selects a partition: starting at zero, for each
UTF-8 byte of its trimmed value compute `bucket = (31 * bucket + byte) % 65536`.
Respond to `GET /path?bucket=N` with public JSON (at most 64 KiB), for example
`{"entries":[{"group":"A","item":"001"}]}`. Return all colliding rows. All
catalogue keys must exactly match strings in one row before a lookup; a bucket
alone grants nothing. No redirects, credentials, free text or private fields.
Catalogue expiry also bounds reuse of matching data.

The existing `CONTEXT_SOURCE_REGISTRY` environment setting still supports
templates and optional parameters. A managed source overrides the same ID even
when disabled. For the Weather fragment above, the legacy setting is:

```json
[
  {
    "id": "forecast",
    "version": "1",
    "endpoint": "https://weather.example/forecast?region={region}",
    "ttlSeconds": 120,
    "parameters": { "region": ["north", "south"] }
  }
]
```

Only approved public JSON responses with explicit HTTP freshness can be reused
within a region. The shortest lifetime wins. Public calls send no partner
credentials. A private declaration prevents shared caching; it does not add
authentication or authorize access to account data. Keep exact addresses,
customer data, and credentials out of public parameters and results.

## Global Options & Exit Codes

Every command supports:

- `--json` — Emit structured JSON output for CI/CD scripts and automation
- `-h`, `--help` — Show CLI help
- `-v`, `--version` — Print the installed `@agenticos-stack/cli` version

| Exit Code | Meaning                                                  |
| --------- | -------------------------------------------------------- |
| `0`       | Success                                                  |
| `1`       | Runtime or network/API error                             |
| `2`       | CLI usage or invalid flag error                          |
| `3`       | Manifest, file containment, or security validation error |
| `4`       | Evaluation pass rate fell below threshold                |
| `5`       | Authentication missing or rejected                       |

---

## Command Reference

### `agenticos login`

Authenticate with the AgenticOS Partner API (defaults to `https://api-v2.agenticos.hk`) using either a scoped partner API key or Email OTP. Credentials are saved to `~/.agenticos/credentials.json` (or `$AGENTICOS_CONFIG_DIR/credentials.json`) with `0600` file permissions.

```bash
# Authenticate with a partner API key (and verify against GET /v2/partners/auth/me)
agenticos login --api-key "aosk_..." --verify

# Or read the key from AGENTICOS_API_KEY
export AGENTICOS_API_KEY="aosk_..."
agenticos login --verify

# Authenticate with Email OTP (step 1: send 6-digit code)
agenticos login --email partner@example.com

# Authenticate with Email OTP (step 2: verify code)
agenticos login --email partner@example.com --otp 123456
```

**Options:**

- `--api-key <aosk_...>` — Partner API key (cannot be combined with `--email`)
- `--verify` — Verify the API key immediately against `GET /v2/partners/auth/me`
- `--email <address>` — Partner account email for OTP login
- `--otp <6-digit-code>` — Complete Email OTP verification
- `--api-url <url>` — Override Partner API base URL (default: `https://api-v2.agenticos.hk`)

---

### `agenticos init <slug>`

Scaffold a new specialist directory with a valid `agenticos.specialist.json`, system prompt, progressive skill checklist, and starter evaluation suite.

```bash
agenticos init hk-grant-advisor --name "HK Grant Advisor" --category finance
```

Generated layout:

```text
hk-grant-advisor/
├── AGENTS.md
├── agenticos.specialist.json
├── prompts/
│   └── system.md
├── skills/
│   └── checklist.md
└── evals/
    └── smoke.json
```

**Options:**

- `--dir <path>` — Target directory (defaults to `./<slug>`)
- `--name <display-name>` — Human-readable specialist name
- `--category <category>` — Marketplace category (defaults to `operations`)
- `--currency <ISO>` — 3-letter ISO 4217 currency code for `pricing.currency` (defaults to `USD`; e.g. `USD`, `EUR`, `GBP`, `HKD`, `SGD`)
- `--template <name>` — Starter template: `basic` (default), `tool-api` (Tier 3 read-only `http_get` tool + deterministic mock eval), `canvas-report` (schema-backed `#canvas-schema`/`#canvas-data` zero-CDN interactive Canvas template + deliverable eval), `function-tool` (Tier 2 sandboxed V8 isolate `functions/calculate.js` tool, optional `allowedHosts` for `ctx.fetch`), `mini-app` (Tier 2 self-contained `app/index.html` sidebar Mini-App), or `app-storage` (Tier 2 per-user SQLite `storage/descriptor.json` + `storage/0001-init.json`, bundled `functions/log-item.js` & read-only `functions/summary-stats.js`, and `app/index.html` Mini-App using `window.agenticosCanvas.db` with graceful preview fallback)
- `--force` — Overwrite an existing `agenticos.specialist.json`

New `canvas-report` projects include [independent content review](#independent-review-for-data-driven-canvas). Review checks the requested items before saving. A calculation belongs in `findings`, not in place of a requested action. Print and PDF export stay in the Chat menu.

**Live review is metered.** A clean report uses one additional model call. Check the rubric in `skills/canvas-review.md` before publishing. To use schema validation alone, remove that entry from the manifest’s `skills` list. Existing projects are unchanged.

### `agenticos fn test <name>`

Execute a bundled Tier 2 function either **locally** in an isolated Node VM (matching production `partner-functions.ts` harness semantics: no global `fetch`/`process`, scoped `console` logs, `allowedHosts`-enforced `ctx.fetch`, 5s timeout, 32 KiB JSON output cap) or **remotely** (`--live`) inside the production Cloudflare Dynamic Worker V8 sandbox via `POST /v2/partners/studio/specialists/:id/functions/test`:

```bash
# Run locally (zero network, instant feedback, auto-bundles local relative imports & .ts/.mts)
agenticos fn test calculate_quote --args '{"unitPrice":100,"quantity":4,"discountPct":10}'

# Run remotely against production V8 isolate (with registered host-pinned Partner Secrets)
agenticos fn test get_fx_rate --args '{"base":"USD","to":"EUR"}' --live
```

### `agenticos avatar [set|delete]`

Upload or delete a specialist's raster avatar (`PNG`, `JPEG`, or `WebP`, max 2 MiB; raw SVGs are rejected):

```bash
agenticos avatar set ./assets/avatar.png
agenticos avatar set ./assets/avatar.webp --slug quote-studio --draft
agenticos avatar delete --slug quote-studio
```

### `agenticos widget [get|set|rotate-key]`

Inspect, configure, or rotate public/HMAC credentials on a specialist's embeddable website widget:

```bash
agenticos widget get --slug quote-studio
agenticos widget set --enabled true --origin https://app.example.com --origin https://www.example.com --auth-mode turnstile --daily-token-cap 100000 --position bottom-right --accent-color "#16181d"
agenticos widget rotate-key --public-key
agenticos widget rotate-key --hmac-secret
```

### `agenticos ratings [slug]`

Inspect owner ratings, star distribution, thumbs helpfulness rate, and anonymized buyer feedback:

```bash
agenticos ratings
agenticos ratings quote-studio --json
```

### `agenticos secrets [list|set|delete]`

Manage encrypted, host-pinned outbound API secrets stored in the AgenticOS vault for a specialist. Secrets are AES-GCM encrypted at rest, injected **only** when the request hostname exactly matches `--host` (never on cross-host redirects), and never returned or logged in plaintext.

```bash
# Save or rotate a secret read from an environment variable
agenticos secrets set VENDOR_API_KEY --host api.vendor.example --value-env VENDOR_TOKEN

# Custom header without a prefix
agenticos secrets set VENDOR_KEY --host api.vendor.example --header X-API-Key --prefix "" --value-env VENDOR_KEY

# List masked metadata (name, ****last4, pinned host, header)
agenticos secrets list

# Delete a secret
agenticos secrets delete VENDOR_API_KEY
```

### `agenticos logs [slug]`

Inspect anonymized run reliability, latency percentiles, channel mix, and coarse error categories without exposing consumer identities or raw prompts/outputs:

```bash
agenticos logs
agenticos logs hk-grant-advisor --window 24h --status failed --limit 20
agenticos logs --json
```

### Per-conversation state for Chat functions

Set `"threadState": true` on a sandboxed `functions[]` entry to opt into
per-conversation state for direct Chat tool invocations. Stateful functions
must not declare any `allowedHosts`; they cannot use `ctx.fetch`. An empty
`allowedHosts` array is equivalent to omitting it.

An opted-in handler receives `handler(input, ctx)` with `ctx.thread.state` set
to the previous JSON state, or `null` initially. `ctx.thread.submission` is the
latest verified native form values object only when submitted from that
function's last generated card; otherwise it is `null`. Do not assume it is
present or wrap it in another object.

Return the usual model-facing result plus an optional top-level
`interaction: { state, surface?, message }`. `state` is a replacement JSON
object of at most 4096 UTF-8 bytes, or `null` to clear it. `message` is a
required, nonblank plain-text Chat reply of at most 2000 characters; it is
displayed directly. `surface` is optional and must be an existing
`render_surface` form or table specification. For a single-tool call, Chat
saves the state, displays the reply and any card, and ends the turn. A valid
form submission automatically resumes its originating function with `input = {}`
and the verified values in `ctx.thread.submission`, without calling the model.
Returning no interaction leaves state unchanged and follows normal result
handling; the model can still call `render_surface`, including with quick
choices.

This context and interaction handling apply to normal Chat, including guest
previews, but not widgets, API jobs, CLI function tests, evaluations, Mini-App
calls, or other invocation paths.

### Opt-in `ctx.fetch` in Sandboxed Functions

Declare up to 4 bare public HTTPS hostnames in `allowedHosts` on a function entry inside `agenticos.specialist.json` to enable host-pinned `ctx.fetch(url, init)` inside the V8 isolate (direct `globalOutbound` remains `null`):

```json
{
  "functions": [
    {
      "name": "get_fx_rate",
      "description": "Fetch FX rate from Frankfurter v2 API (api.frankfurter.dev/v2/rates).",
      "entry": "functions/fx.js",
      "allowedHosts": ["api.frankfurter.dev"]
    }
  ]
}
```

Any secret saved via `agenticos secrets set` for a matching `--host` is injected automatically by the host bridge and scrubbed (`[REDACTED]`) from responses. Max 4 subrequests per invocation, `redirect: "manual"`, 32 KiB request body cap, 64 KiB response cap, 5s timeout.

**Zero-config TypeScript & local relative-import bundling:** Function entries may use `.ts`, `.mts`, `.js`, or `.mjs` and import local helper modules using relative paths (for example `import { computeTax } from "./helpers/tax.ts"` or `import rates from "./rates.json"`). `agenticos validate`, `agenticos fn test`, `agenticos dev`, and `agenticos publish` automatically transpile TypeScript and inline local relative imports into a single self-contained ESM bundle (up to **256 KiB per function**, **512 KiB total** across up to 8 functions) before secret scanning and upload — no separate build script required.

### Local Tool Tunnel (`agenticos dev --tunnel`)

Relay tool calls from cloud-backed `agenticos dev` turns back to your local machine without public ngrok exposure:

```bash
# Rewrite all declared http_get endpoints to a local server
agenticos dev --tunnel http://127.0.0.1:3001

# Map individual tools (http_get URL templates or local mcp JSON-RPC endpoints)
agenticos dev --tunnel search_items=http://127.0.0.1:3001/v1/items?q={query}
```

---

### `agenticos tools [name|query]`

Browse the bundled, provider-abstracted Tier 1 Platform Tools catalog offline (zero network or credentials required) — including exact tool names, capability flags, `run_js` eligibility, disabled scopes, parameters, and retail user-wallet token charges. Interactive web directory: [developers.agenticos.hk/tool-library](https://developers.agenticos.hk/tool-library).

```bash
agenticos tools
agenticos tools --metered
agenticos tools --run-js
agenticos tools --capability webBrowsing
agenticos tools web_search
agenticos tools web_search --json
```

**Options:**

- `--metered` — Show only metered tools with user-wallet token charges
- `--run-js` — Show only read-only tools callable inside Code Mode (`run_js`)
- `--capability <key>` — Filter by capability key (e.g. `webBrowsing`, `appStorage`, `connectors`)
- `--search <query>` — Filter by tool name, summary, capability key, or parameter name (same as positional query)
- `--json` — Output machine-readable JSON

### `agenticos validate`

Validate `agenticos.specialist.json` against the strict schema, verify that `promptFile`, `skills`, and `evalsFile` resolve to regular non-symlink files inside the specialist root, validate the eval suite schema, and scan all bundle files for hardcoded secrets or pricing-policy violations.

```bash
agenticos validate --dir ./hk-grant-advisor
```

**Options:**

- `--dir <path>` — Specialist directory or path to `agenticos.specialist.json` (defaults to current working directory)

---

### `agenticos eval`

Execute the specialist's evaluation suite (`evalsFile`) and enforce the configured pass threshold (default `0.9`, i.e., 90%). Runs against the deterministic local specialist responder by default, or against a running HTTP `/chat` endpoint.

```bash
# Run local eval suite
agenticos eval --dir ./hk-grant-advisor

# Override pass threshold (0 to 1)
agenticos eval --threshold 1

# Evaluate a running dev server or staging HTTP /chat endpoint
agenticos eval --endpoint http://127.0.0.1:4310/chat
```

Eval suite format (`evals/smoke.json`):

```json
{
  "passThreshold": 0.9,
  "cases": [
    {
      "id": "identity-and-checklist",
      "name": "Includes specialist identity and structured checklist",
      "input": "Introduce your scope and review checklist for a new client request.",
      "assert": {
        "contains": ["HK Grant Advisor", "Checklist"],
        "notContains": ["TODO", "PLACEHOLDER"],
        "minLength": 40
      }
    }
  ]
}
```

Supported assertion keys per case: `contains`, `notContains`, `regex`, `minLength`, `maxLength` (plus automatic internal pricing-opacity checks on every response).

`agenticos eval` checks text-only cases against a local preview. Cases with tool, surface, Canvas or rubric assertions need a real turn: the preview defers the whole case, including its text assertions. `--endpoint` still checks every supplied reply. Hosted static checks validate the bundle and safety rules without generating a reply. Both report `deferredCaseIds` separately from scored cases. If all cases are deferred, a successful preflight means the suite validated, not that any answer passed.

`agenticos publish --dry-run` reports deferred cases without making a network request. For these suites, save a draft with `agenticos publish --draft` or explicitly request a metered run with `agenticos publish --live --judge` before submission. The judge checks rubrics. Plain publish stops before upload when the local preview deferred cases.

Use `agenticos eval --live` to check generated output. For a data-driven Canvas, text assertions check the reply, title and filled `canvas-data`, not the template code or specialist instructions. A static pass is not a live result.

**Options:**

- `--dir <path>` — Specialist directory (defaults to current working directory)
- `--threshold <0..1>` — Override `passThreshold` from `evalsFile`
- `--endpoint <url>` — Send eval prompts via `POST` to an HTTP `/chat` endpoint

---

### `agenticos dev`

Start a local HTTP and Streamable HTTP MCP development server for testing your specialist with MCP clients, AI SDKs, or `curl`.

```bash
agenticos dev --dir ./hk-grant-advisor --host 127.0.0.1 --port 4310
```

Endpoints exposed:

- `GET /health` — Server status, slug, role ID, and transport metadata (`streamable-http`)
- `POST /chat` — Direct JSON chat endpoint (`{ "message": "...", "threadId"?: "...", "skill"?: "..." }`)
- `POST /mcp` — Streamable HTTP MCP JSON-RPC 2.0 endpoint (protocol `2025-03-26`) exposing `ask`, `run_task`, `list_skills`, SEP-2640 skills (`skills/list`, `skills/get`, `resources/list`, `resources/templates/list`, `resources/read` for `skill://agenticos-specialist-dev/SKILL.md` and local `skill://specialists/<slug>/<skill>/SKILL.md`), and MCP prompts (`prompts/list`, `prompts/get` for `design-specialist` and `review-specialist-bundle`)

**Options:**

- `--dir <path>` — Specialist directory (defaults to current working directory)
- `--host <host>` — Bind host (defaults to `127.0.0.1`)
- `--port <port>` — Bind port (defaults to `4310`; pass `0` for an ephemeral port)

---

### `agenticos publish`

For Marketplace launch, supply the reviewer with the specialist ID, a concrete outcome and three supported tasks in English and Traditional Chinese, and any publisher artwork with permission to use it. The visual review covers the Chat and Marketplace portrait and banner and separate bilingual catalog cards. Submitting a specialist does not authorize advertising or replace your uploaded portrait.

Run `validate` and `eval`, assemble a deterministic canonical JSON bundle with per-file and overall SHA-256 checksums (`bundleSha256`), and upload + submit the specialist to the AgenticOS Partner API (`POST /v2/partners/specialists` followed by `POST /v2/partners/specialists/:id/submit`). Pass `--draft` to save an unpublished Draft without submitting for review.

```bash
# Preview the deterministic bundle and SHA-256 without uploading
agenticos publish --dir ./hk-grant-advisor --dry-run

# Save an unpublished Draft (with live preview URL) without submitting for review
agenticos publish --dir ./hk-grant-advisor --draft

# Publish and submit for marketplace review
agenticos publish --dir ./hk-grant-advisor
```

**Options:**

- `--dir <path>` — Specialist directory (defaults to current working directory)
- `--dry-run` — Validate, eval, and compute `bundleSha256` locally without network requests
- `--draft` — Upload and save as an unpublished Draft without submitting for marketplace review
- `--bump <patch|minor|major>` — Semantic version bump to mint on publish (overrides default auto-patch when content changes)
- `--notes-en <text>` — English release summary (4–240 plain-text chars, no HTML/URLs/secrets)
- `--notes-zh <text>` — Traditional Chinese (`zh-HK`) release summary (4–240 plain-text chars)
- `--highlight-en <text>` — Repeatable English release highlight bullet (up to 6, 2–180 chars each)
- `--highlight-zh <text>` — Repeatable Traditional Chinese (`zh-HK`) release highlight bullet (up to 6)
- `--threshold <0..1>` — Override eval pass threshold for the publish gate
- `--api-url <url>` — Override Partner API base URL
- `--api-key <aosk_...>` — Override stored credentials (or set `AGENTICOS_API_KEY`)

#### Specialist Versioning & Changelog

Every live publish mints an immutable semantic version (`MAJOR.MINOR.PATCH`) and monotonic `#releaseNumber`. You can supply bilingual release notes in three ways (in order of precedence):

1. **CLI flags** on `agenticos publish`:
   ```bash
   agenticos publish --bump minor \
     --notes-en "Added HKD/USD multi-currency quotation export" \
     --highlight-en "Supports multi-currency line items" \
     --highlight-en "Improved tax rounding validation" \
     --notes-zh "新增港幣／美元多幣種報價單匯出功能" \
     --highlight-zh "支援多幣種項目明細" \
     --highlight-zh "優化稅率四捨五入檢查"
   ```
2. **Manifest `releaseNotes`** in `agenticos.specialist.json` (round-tripped on `agenticos pull` for unpublished drafts and validated by `agenticos validate`).
3. **`CHANGELOG.md`** at the specialist root — when neither CLI `--notes-*` flags nor `manifest.releaseNotes` are set, `agenticos publish` extracts the latest non-empty `## ...` section (supporting both standard Keep a Changelog format and `### EN` / `### zh-HK` subheadings).

Release notes are plain text only: `agenticos validate` and `agenticos publish` reject HTML tags (`<`/`>`), Markdown links (`](`), raw `http(s)://` URLs, control characters, and secrets, and warn when only one locale (`en` or `zhHk`) is provided. Run `agenticos status` to inspect the live `v<version> (#<releaseNumber>)` and `Published At` timestamp.

---

### `agenticos preview [create|list|revoke]`

#### Private draft invitations

CLI 0.13.0 adds no-signup invitations. Use `agenticos preview create` for signed-in
testers who use their own Chat credits, or `--guest` to share a saved draft privately:

```bash
agenticos publish --draft
agenticos preview create --guest --label "Client review" --expires 7d \
  --max-testers 5 --max-messages 100 --trial-tokens 100000
agenticos preview list
agenticos preview revoke <link-id>
```

The specialist slug comes from the current directory, or pass `--slug <slug>`.
Guest links open the specialist in Chat without signup. The visitor sees only
that specialist, not their account or other conversations. The URL is a bearer secret: anyone holding it
can use it, so share it privately. Copy the complete URL (including the fragment)
at creation, not from the open tab. Keep `--json` output out of logs.
Revoke the link if it leaks. Saving a changed draft invalidates its guest links.

Guest limits are shared across the link: `--max-testers` allows 1–100 visitors
(default 5), `--max-messages` allows 1–1000 messages (default 100), and
`--trial-tokens` allows 1–1000000 free-trial tokens (default 100000). Admissions
close after the trial allowance is consumed; an already settled charge is not
rejected. The default and maximum expiry is 7 days; `--expires` accepts durations such as
`24h` or `7d`. An active email-verified partner gets one free preview pool
shared by all their specialists and links. Link limits do not grant more tokens.
One turn runs at a time across the pool. An exhausted pool cannot be refilled by
rotating links. Neither visitor trials nor paid wallets are used.
Bundled knowledge and functions are available, but external tools and
credentials are not. Guest visitors cannot access the owner's workspace or
memory and each visitor is isolated. Chat can reconnect and resume a visitor's
conversation in the same tab. Revoking the invitation blocks further access;
the private conversation is scheduled for deletion when the invitation expires.

Omit `--guest` to create the existing signed-in tester link. Guest limits cannot
be supplied without `--guest`; creation options do not apply to list or revoke.

---

### `agenticos pull <slug>`

Download an existing specialist bundle (including its unpublished Draft if present) from `GET /v2/partners/specialists/:slug/bundle?includeCapabilities=1` into a local directory (`agenticos.specialist.json` plus all prompt, skill, knowledge, and eval files).

```bash
agenticos pull hk-grant-advisor
agenticos pull hk-grant-advisor --dir ./hk-grant-advisor --force
```

**Options:**

- `--dir <path>` — Target directory (defaults to `./<slug>`)
- `--force` — Overwrite existing local files
- `--api-url <url>` — Override Partner API base URL
- `--api-key <aosk_...>` — Override stored credentials (or set `AGENTICOS_API_KEY`)

---

Context declarations do not automatically learn from private conversations.
Use the existing reviewed training and publication workflow below for intended
specialist changes; review the proposed material before applying or publishing.

### `agenticos train "<feedback>"`

Send explicit, public or independently sourced feedback—not private chat content—to
the Specialist Trainer, together with local workspace bundle overrides. Save a
proposal and inspect its full before/after changes. Applying the reviewed hash
writes local files only; normal publishing and review still apply.

```bash
agenticos train "Add a concise TVP eligibility checklist" --dir ./my-specialist --save-proposal proposal.json
agenticos train --inspect-proposal proposal.json
agenticos train --dir ./my-specialist --apply-proposal proposal.json --reviewed-sha256 <reviewed-hash>
```

**Options:**

- `--dir <path>` — Specialist directory (defaults to current working directory)
- `--slug <slug>` — Override target specialist slug from `agenticos.specialist.json`
- `--save-proposal <path>` — Save the proposed changes for review
- `--inspect-proposal <path>` — Show the full before/after changes and review hash
- `--apply-proposal <path> --reviewed-sha256 <hash>` — Apply the reviewed proposal to local files only
- `--api-url <url>` — Override Partner API base URL
- `--api-key <aosk_...>` — Override stored credentials (or set `AGENTICOS_API_KEY`)

---

### `agenticos test "<prompt>"`

Run a live cloud test turn against your specialist over Streamable HTTP MCP (`call_specialist` / `get_run_status`). Pass `--draft` to target an unpublished Draft revision (`?draft=1`).

```bash
# Test the active/submitted specialist
agenticos test "What evidence is required for BUD Fund?"

# Test the unpublished Draft revision
agenticos test "Walk me through the updated TVP checklist" --draft
```

**Options:**

- `--dir <path>` — Specialist directory (defaults to current working directory)
- `--slug <roleId>` — Target specialist `roleId` without reading local manifest
- `--thread <threadId>` — Continue an existing conversation thread
- `--draft` — Target the unpublished Draft revision and return a `?draft=1` preview URL
- `--mcp-url <url>` — Override MCP endpoint (defaults to `https://mcp.agenticos.hk/specialists`)
- `--api-url <url>` — Override Partner API base URL
- `--api-key <aosk_...>` — Override stored credentials (or set `AGENTICOS_API_KEY`)

---

### `agenticos earnings`

Query `GET /v2/partners/payouts` for recorded earnings, pending holds, available balance, paid-out totals, per-specialist breakdown and recent payouts. The ledger can span multiple payout policies. `--json` includes split percentages only when the server explicitly returns them.

```bash
agenticos earnings
agenticos earnings --json
```

**Options:**

- `--api-url <url>` — Override Partner API base URL
- `--api-key <aosk_...>` — Override stored credentials (or set `AGENTICOS_API_KEY`)

---

## `agenticos.specialist.json` Manifest Reference

Every specialist is defined by `agenticos.specialist.json` at the root of the specialist directory:

```json
{
  "slug": "hk-grant-advisor",
  "roleId": "hk-grant-advisor",
  "name": "HK Grant Advisor",
  "version": "0.1.0",
  "category": "finance",
  "summary": "Guides Hong Kong SMEs through BUD Fund and TVP eligibility checklists.",
  "promptFile": "prompts/system.md",
  "skills": ["skills/checklist.md"],
  "tools": [],
  "memory": {
    "thread": true,
    "longTerm": true,
    "bundle": true
  },
  "capabilities": {
    "interactiveCanvas": true,
    "actionCards": true
  },
  "pricing": {
    "mode": "per_task",
    "priceCents": 4800,
    "currency": "HKD"
  },
  "evalsFile": "evals/smoke.json"
}
```

### Roles, Identity & Marketplace Listing (`listing`)

- `slug` — Unique lowercase kebab-case identifier (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, 2–64 chars)
- `roleId` — Runtime specialist role identifier in lowercase kebab-case (2–64 chars)
- `name` — Display name (1–120 chars)
- `version` — Optional semantic version (`MAJOR.MINOR.PATCH`)
- `releaseNotes` — Optional bilingual release notes (`{ en?: { summary, highlights? }, zhHk?: { summary, highlights? } }`; summary 4–240 chars, up to 6 highlights of 2–180 chars each; plain text only — no HTML, Markdown links, raw URLs, or secrets)
- `category` — Marketplace category (1–64 chars)
- `summary` — Concise marketplace summary (`<= 200` chars recommended to avoid catalog truncation; max 500 chars)
- `look` — Optional built-in avatar look preset (`operations`, `support`, `content`, `custom`, `reception`, `bookkeeper`, `builder`, `designer`, `tester`, `guard`, `robot`, `whatsapp-cs`)
- `avatar` — Optional relative path to a local PNG/JPEG/WebP avatar (max 2 MiB; uploaded automatically on `publish` and downloaded on `pull`)
- `publisherName` / `publisherUrl` / `sampleShareId` — Optional verified creator attribution (1–80 chars, no emails; public `https://` URL; `sh_...` public snapshot ID)
- `listing.en.sampleShareId` / `listing.zhHk.sampleShareId` — Optional public snapshots for each language. Chat and marketplace links use the matching snapshot or the top-level `sampleShareId` when that language has no override.
- `listing` — Optional marketplace SEO, discovery, and worked-example metadata (preserved losslessly across `publish` and `pull`):

```json
{
  "listing": {
    "searchAliases": ["quote calculator", "b2b pricing"],
    "pairedSlugs": ["invoice-maker"],
    "en": {
      "metaTitle": "Quote Studio — Instant Pricing & Margin Checks",
      "metaDescription": "Compute accurate quotes and PDF summaries in seconds.",
      "outputLabel": "Interactive Quote Canvas",
      "cardLabel": "Quotes",
      "workedExample": {
        "job": "Price a 25-seat annual SaaS renewal with tiered volume discount",
        "prompt": "Build a quote for 25 seats at $49/mo with 15% annual discount.",
        "summary": "Calculated itemized subtotal, volume discount, and net total.",
        "source": "User seat count + bundled pricing calculator function",
        "result": "Itemized A4 quote ready to print or share",
        "exception": "Flags discounts above 30% for manager sign-off",
        "check": "All arithmetic verified by sandboxed function (0 LLM math)"
      },
      "faqs": [
        {
          "q": "Does this require external API keys?",
          "a": "No — all calculations run in bundled Tier 2 functions."
        }
      ]
    },
    "zhHk": {
      "metaTitle": "報價工作室",
      "outputLabel": "互動報價單"
    }
  }
}
```

### Tier 2 Bundled Functions (`functions[]`)

Run deterministic JS/TS logic or host-pinned HTTPS API wrappers directly inside isolated Cloudflare Dynamic Workers (`globalOutbound: null`, zero bindings, 1s CPU / 5s wall-clock cap, max **256 KiB** per compiled function, **512 KiB** total across up to 8 functions):

```json
{
  "functions": [
    {
      "name": "calculate_quote",
      "description": "Compute itemized subtotal, discount, tax, and grand total deterministically.",
      "entry": "functions/calculate.ts",
      "parameters": {
        "type": "object",
        "properties": {
          "unitPrice": { "type": "number" },
          "quantity": { "type": "number" }
        },
        "required": ["unitPrice", "quantity"],
        "additionalProperties": false
      },
      "allowedHosts": ["api.frankfurter.dev"],
      "billing": {
        "mode": "per_call",
        "maxFeeTokens": 2500,
        "defaultFeeTokens": 1000
      }
    }
  ]
}
```

- **Local relative imports:** Split large calculators or datasets across local files (`./helpers/tax.ts`, `./tables.json`); the CLI automatically transpiles and inlines them during `validate`, `fn test`, `dev`, and `publish`.
- **Optional per-call `billing`:** Monetize bundled functions directly from the user's Token Wallet (80% partner share / 20% platform) without spinning up an external CF Worker. Supports `{ mode: "per_call", maxFeeTokens, defaultFeeTokens? }` or shorthand `{ feeTokens: 1000 }`. Failed calls always charge `0`; functions may optionally return `_agenticosFeeTokens` (`0..maxFeeTokens`) to waive/discount on cache hits.

### Tier 2 Bundled Mini-App & Static/WASM Assets (`miniApp` & `miniApp.assets[]`)

#### Mini-App layout and navigation

Chat supplies the only app header: title, Reload, desktop Expand, Close and the switch to an actual Canvas. Start the body with the work. Put the object name or More beside the relevant fields, stage or mode picker, never in a second toolbar.

- **Visual editor** (packaging): keep the object in view. Place appearance controls beside it when wide, below it or in a controls sheet when narrow. Preserve edits on resize.
- **Single task** (invoice): keep fields and line items in one flow. Show the live total once, either in the form or beside the primary action. A printable preview is a result, not another form tab.
- **Tool picker** (QR codes): use one row of named peer modes. If labels do not fit, show a labeled picker with the current mode. Keep each mode’s values when switching.
- **Records** (deposits): after a successful empty read, offer the first useful action, such as Add a deposit. Hide search, empty totals, blank detail panes and disabled comparisons until records exist. Distinguish no matches, loading, unavailable and failed reads from first use. Pair the list with details on wide panels; on phones, Back restores the filter, selected row, scroll and focus.

Keep one primary action per state. Reserve space for any sticky footer. At 390 × 796 CSS pixels, the last essential controls should fit above it. On shorter screens, let the body scroll until the last control and its focus ring are fully visible.

Use steps for ordered work and a labeled More menu for occasional commands. Escape dismisses the innermost menu first and returns focus. Keep costs, review and confirmation visible. A local download or a Chat draft is not a saved Canvas. Show a saved result only after the host confirms one.

Test the panel itself at 360, 390, 768 and 1080 CSS pixels in English and written zh-HK. Use the shared `--field-text` size (16px below 768px, 13px otherwise), 44px touch targets and local scrolling for wide tables. Check keyboard operation, edits across mode changes, close/reopen and export. Test Reload separately: it restarts the frame.

Align adjacent controls even when labels wrap or only one has a hint, using subgrid or equivalent; keep associated hints and errors below controls. Use native labeled select dropdowns, neutral borders, visible focus and single-line controls at least 36px high. Preserve native select arrows and host picker styling: do not use `appearance: none`, duplicate chevrons or JavaScript select menus. Preserve print styles and keep narrow and wide navigation consistent.

For editable work, validate required fields and domain bounds before saving; show actionable localized errors without losing input. Keep new and edit identities separate, detect collisions and stale revisions, and offer recovery without overwriting. Recover matching unsaved drafts after Reload when available; read-only apps do not need storage. Label drafts, local exports and saved results accurately.

#### Bundle files

Ship a rich client-side studio sidebar (`app/index.html`, max 200 KiB HTML) plus optional companion static/WASM assets hosted in R2 (up to **16 files**, **2 MiB per file**, **8 MiB total**; allowlisted extensions: `.js`, `.mjs`, `.wasm`, `.webp`, `.png`, `.jpg`, `.jpeg`, `.svg`, `.json`, `.css`, `.woff2`):

```json
{
  "miniApp": {
    "title": "PDF Studio",
    "titleZh": "PDF 工作室",
    "entry": "app/index.html",
    "autoOpen": true,
    "assets": ["app/assets/engine.wasm", "app/assets/worker.js", "app/assets/logo.webp"]
  }
}
```

Companion assets are uploaded to R2 on `agenticos publish`, downloaded on `agenticos pull`, served publicly (read-only, immutable cache, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: cross-origin`) at `/v2/marketplace/specialists/:slug/assets/:name`, and injected automatically into the sandbox via `window.agenticosCanvas.assets`.

#### `window.agenticosCanvas` Sandbox Bridge API

Inside `/canvas-sandbox.html` (and `agenticos dev`), Mini-Apps and interactive Canvas pages receive `window.agenticosCanvas`:

- `window.agenticosCanvas.locale` — Active UI locale (`"en"` or `"zh-HK"`).
- Optional `window.agenticosCanvas.sessionDraft.get()`, `.set(json)` and `.clear()` — Promises for device-only tab drafts, limited to 256 KiB JSON and host-scoped per signed-in user and role. Do not include attachments. Feature-detect the bridge and handle rejection using memory-only state; never send offline draft data to a server. This is not a saved record.
- `window.agenticosCanvas.assets` — Read-only `{ [filename]: publicUrl }` map of bundled `miniApp.assets[]` (zero external CDN or separate `assets-worker` needed!). Use directly in `<img src>`, `<script src>`, `<link rel="stylesheet">`, or `@font-face`.
- `await window.agenticosCanvas.fetchAsset(name)` — Host-mediated binary loader returning `Promise<ArrayBuffer>` for any declared `miniApp.assets[]` file (ideal for `WebAssembly.instantiate(...)`, Blob Web Workers, and JSON datasets while preserving strict `connect-src 'none'` anti-exfiltration CSP).
- `window.agenticosCanvas.storage` — Host-persisted async key-value store scoped strictly to `(userId, roleId, threadId)` (max 64 KiB total / 64 keys per thread):
  - `await window.agenticosCanvas.storage.get(key)` → stored JSON value or `null`
  - `await window.agenticosCanvas.storage.set(key, value)` → persists across reloads
  - `await window.agenticosCanvas.storage.delete(key)` → removes key
- `window.agenticosCanvas.artifacts` — Host-persisted cross-thread structured records scoped to `(userId, roleId)` when `capabilities.structuredRecords: true` (max 128 KiB JSON per record, opaque to the platform). Supported statuses are `draft`, `reviewed`, and `archived`; store domain-specific statuses in `data`:
  - `await window.agenticosCanvas.artifacts.list(params?)` → `Artifact[]` (`{ kind?, status?, query?, limit? }`, `q` alias accepted, max 500)
  - `await window.agenticosCanvas.artifacts.get(artifactId)` → `Artifact`
  - `await window.agenticosCanvas.artifacts.create(input)` → `Artifact` (`{ kind?, title, summary?, status?, data? }`)
  - `await window.agenticosCanvas.artifacts.patch(artifactId, patch)` → `Artifact` (shallow-merges `data`)
  - `await window.agenticosCanvas.artifacts.delete(artifactId)` → `{ deleted: boolean, id: string }`
- `window.agenticosCanvas.db` — Host-persisted per-user relational SQLite database (`SpecialistDataDO` + `app-storage/v1`, scoped strictly to `(userId, roleId)`) when `capabilities.appStorage: true` and `storage` is declared (authenticated owners only; fail-closed `403` for guest/widget/preview sessions — always fall back gracefully to `window.agenticosCanvas.storage` or in-memory state when `bridge.db` rejects; **zero raw SQL**). Each returned `AppStorageRecord` has shape `{ id, revision, createdAt, updatedAt, values }` — **table columns live on `record.values`, NOT `record.data`**:
  - `await window.agenticosCanvas.db.schema()` → declared tables, columns, indexes, schema version, and database size usage
  - `await window.agenticosCanvas.db.query({ table, filters?, sort?, limit?, cursor?, query? })` → `{ table, records: AppStorageRecord[], total, nextCursor }` (read columns from `record.values`; structured filters `eq`, `contains`, `prefix`, `gte`, `lte`, `in`, `has`; max 100 rows/page; escaped `LIKE` patterns capped at **48 UTF-8 bytes**)
  - `await window.agenticosCanvas.db.aggregate({ table, groupBy?, sums?, filters?, query? })` → `{ table, groups: [{ key, count, sums }], truncated }` (up to 2 `groupBy` columns, 16 `sums`)
  - `await window.agenticosCanvas.db.get({ table, id })` → `{ table, record: AppStorageRecord | null }`
  - `await window.agenticosCanvas.db.create({ table, id?, data })` → `{ table, record: AppStorageRecord }` (creates record with revision `1`)
  - `await window.agenticosCanvas.db.update({ table, id, data, expectedRevision? })` → `{ table, record: AppStorageRecord }` (optional optimistic-concurrency CAS; `revision_conflict` on mismatch)
  - `await window.agenticosCanvas.db.delete({ table, id, expectedRevision? })` → `{ table, record: AppStorageRecord }`
  - `await window.agenticosCanvas.db.batch({ operations })` → atomic multi-op transaction (`create`/`update`/`delete`, up to 100 ops)
  - `await window.agenticosCanvas.db.snapshot()` / `await window.agenticosCanvas.db.reset()` → full JSON export / table reset (local in-memory mock also available automatically in `agenticos dev`)
- `await window.agenticosCanvas.callFunction(name, args)` — Directly invokes one of this specialist's own bundled `functions[]` with **zero LLM round-trip** via authenticated `POST /v2/chat/agents/:roleId/functions/:name` (rate-limited, strictly limited to functions declared on that exact specialist).

### Tier 2 Per-User SQLite Storage (`capabilities.appStorage` & `storage`)

Give your specialist a dedicated, private per-user SQLite database (`SpecialistDataDO` backed by `app-storage/v1`) without deploying an external database or Cloudflare Worker. Every authenticated owner gets an isolated `(userId, roleId)` Durable Object automatically erased on GDPR account deletion.

Scaffold a working relational starter in one command, or inspect the flagship multi-table example (`examples/hk-personal-finance-analyst/`, featuring typed `accounts`, `deposits`, and `transactions` tables + SQL-aggregated `window.agenticosCanvas.db` Mini-App with `bridge.storage` fallback):

```bash
agenticos init my-tracker --name "My Tracker" --template app-storage
```

You can also set, update, or clear a draft specialist's storage bundle over Consumer MCP using `set_specialist_storage`.

1. Enable `capabilities.appStorage: true` and point `storage.descriptor` to `storage/descriptor.json` in `agenticos.specialist.json`:

```json
{
  "capabilities": {
    "appStorage": true
  },
  "storage": {
    "descriptor": "storage/descriptor.json"
  }
}
```

2. Declare `storage/descriptor.json` (`contract: "app-storage/v1"`) and contiguous migration files (`storage/0001-init.json`, `storage/0002-add-status.json`, matching `^storage/[a-z0-9][a-z0-9-]{0,31}\.json$`, each referenced by its exact `sha256:<64 hex>` digest):

```json
{
  "contract": "app-storage/v1",
  "app": "invoice-tracker",
  "schema_version": 1,
  "compatible_schema_versions": [1],
  "default_table": "invoices",
  "record_kind": "invoice",
  "record_search_columns": ["vendor", "notes"],
  "migrations": [
    {
      "version": 1,
      "path": "storage/0001-init.json",
      "sha256": "sha256:<64-lowercase-hex-digest-of-storage/0001-init.json>"
    }
  ]
}
```

Example migration (`storage/0001-init.json`):

```json
{
  "version": 1,
  "operations": [
    {
      "op": "create_table",
      "table": "invoices",
      "columns": [
        { "name": "vendor", "type": "text", "nullable": false, "max_length": 160 },
        { "name": "amount_cents", "type": "integer", "nullable": false },
        {
          "name": "status",
          "type": "text",
          "nullable": false,
          "enum": ["draft", "paid"],
          "default": "draft"
        },
        { "name": "notes", "type": "text", "nullable": true }
      ]
    },
    {
      "op": "create_index",
      "table": "invoices",
      "name": "idx_invoices_status",
      "columns": ["status"],
      "unique": false
    }
  ]
}
```

- **Supported column types:** `text`, `integer`, `real`, `boolean`, `json` (`id`, `context_id`, `revision`, `created_at`, `updated_at` are host-owned and created automatically on every table).
- **Zero raw SQL & 48-byte `LIKE` limit:** All reads and writes go through typed `app-storage/v1` verbs (`schema`, `query`, `aggregate`, `get`, `create`, `update`, `delete`, `batch`). Because Cloudflare Durable Object SQLite enforces a 50-byte limit on `LIKE`/`GLOB` patterns, escaped `contains`, `prefix`, and `query` search patterns (including `%` wildcards) are capped at **48 UTF-8 bytes** (`op: "has"` on JSON tag arrays uses exact matching and stays at 256 bytes).
- **Per-user soft quota & limits:** Soft database quota is **16 MiB per `(userId, roleId)`**, descriptor max **32 KiB**, per-migration max **64 KiB** (**256 KiB** total across up to 128 contiguous migrations), up to **64 tables**, **64 columns/table**, **32 indexes/table**, and **100 operations/batch**. Writes automatically scrub raw credential/secret leaks.
- **Bundled `functions[]` (`ctx.db.*`):** Functions receive `ctx.db.{schema,query,aggregate,get,create,update,delete,batch}` in authenticated owner runs (never in guest/widget/preview). Mark read-only functions `"readOnly": true` in `manifest.functions[]` so they remain callable inside Code Mode (`run_js`) with a read-only DB bridge.
- **LLM & Code Mode (`run_js`) access:** The specialist LLM gets `db_schema`, `db_query`, `db_aggregate`, `db_create`, `db_update`, `db_delete`, and `db_batch` (bulk deletes with `>1` delete in `db_batch` require an explicit inline Approval Card and cannot use standing auto-approval). Inside `run_js` Code Mode, **only read-only** `db_schema`, `db_query`, and `db_aggregate` are exposed — mutating DB calls are never permitted in `run_js`.
- **Local testing:** `agenticos validate` verifies descriptor limits, contiguous versions `1..N`, migration SHA-256 digests, and column/index rules; `agenticos dev` exposes an in-memory `window.agenticosCanvas.db` bridge (including the 48-byte `LIKE` check and atomic `batch` rollback) so you can test Mini-Apps locally before `agenticos publish` / `agenticos pull`.
- `await window.agenticosCanvas.renderMedia(input)` — Declarative async partner-order / binary-artifact render bridge for bundled Mini-Apps (`capabilities.asyncMediaRender: true` + top-level `renderGateway`). Also retains zero-downtime compatibility for legacy `PARTNER_RENDER_HOSTS` (`presenter-v1`) bundles. Other Canvas contexts do not have this bridge.
  - **Declarative manifest config (`async-order-v1` or `presenter-v1`):**
    ```json
    {
      "capabilities": { "asyncMediaRender": true },
      "renderGateway": {
        "protocol": "async-order-v1",
        "baseUrl": "https://render.example.com",
        "secretName": "RENDER_SERVICE",
        "allowedOutputs": {
          "video": { "mime": "video/mp4", "maxBytes": 50331648 },
          "report": { "mime": "application/pdf", "maxBytes": 4194304 }
        }
      }
    }
    ```
    Register a host-pinned Partner Secret matching `secretName` and `baseUrl` host (`agenticos secrets set RENDER_SERVICE --host render.example.com --value-env ...`). `baseUrl` must be a bare public `https://` origin (no private/internal or platform hosts). Global output ceilings enforce `<= 48 MiB` for `video/mp4`/`video/webm` and `<= 4 MiB` for allowed audio, image, PDF, JSON, and text MIME types (`text/html` and `image/svg+xml` are blocked).
  - **`async-order-v1` flow (generic, schema-agnostic):**
    - `{op:"catalog"}` calls `GET /v1/catalog`.
    - `{op:"quote",payload}` calls `POST /v1/orders` with `{op:"quote",payload}` and returns `{orderId, state:"quoted", estimatedTokens, summary?, items?, expiresAt?}`.
    - `{op:"start",orderId}` asks Chat to fetch the authoritative quote and confirm the exact token amount with the user, stores an immutable R2 approval record, and dispatches `POST /v1/orders` with `{op:"start",orderId,estimatedTokens}`.
    - `{op:"status",orderId}` polls `GET /v1/orders/:id`. When `state === "ready"`, the host validates every deliverable in `files: Record<string, { url, sha256, mime, bytes }>` against `allowedOutputs` (or global ceilings), verifies SHA-256 byte-for-byte into private R2 escrow, executes a single idempotent wallet debit, calls `{op:"settle",orderId,tokens}`, writes `paid/{orderId}`, and returns `{state:"paid", files:{[kind]: opaqueFileId}}`.
    - `{op:"file",id}` downloads a paid R2 deliverable as a `Blob` (`GET /v2/chat/agents/:roleId/mini-app/renders/files/:id`).
  - **`presenter-v1` flow (legacy & declarative compat):**
    - `{op:"catalog"}` lists approved hosts and voices; `{op:"sample",id}` returns prerecorded MP3/MP4 samples; `{op:"image",bytes}` uploads a JPEG `ArrayBuffer` up to 2 MiB; `{op:"quote",project}` quotes staged `audio` (`audio1..3`) or `video` (`video`/`cover`/`subtitles`/`clean`) packages; `{op:"start",id}` confirms and dispatches; `{op:"status",id}` settles and returns opaque `files` IDs.
- `await window.agenticosCanvas.mcp.call({ tool, arguments?, idempotencyKey? })` (or `mcp.call(tool, arguments?, { idempotencyKey? })`) — Host-mediated User-OAuth MCP Mini-App bridge declared via top-level `mcpBridge`. Invokes allowlisted MCP tools on the signed-in user's connected OAuth account through `POST /v2/chat/agents/:roleId/mini-app/mcp/call` without exposing raw OAuth tokens to the iframe or LLM:
  ```json
  {
    "mcpBridge": {
      "connectorKey": "loyalty-pos",
      "uiOnly": true,
      "allowedTools": ["execute_tool", "request_action"],
      "maxCallsPerMinute": 60
    }
  }
  ```
  - **`uiOnly: true` (default):** Automatically excludes `connectorKey` tools from the LLM tool list and Code Mode (`run_js`) so sensitive PII or counter writes stay strictly inside the user-driven Mini-App UI.
  - **Fail-closed auth & rate limits:** Rejects unauthenticated (`401`), guest/widget/preview (`403`), undeclared tools (`403 tool_not_allowed`), and per-`(userId, roleId)` rate limits (`maxCallsPerMinute`, default `60`, max `120`). Returns structured error codes (`err.code === "not_connected"` or `"needs_reauth"`) when the user needs to connect or reconnect OAuth.
  - **Local testing:** `agenticos dev` validates `mcpBridge.allowedTools` locally and returns a deterministic dev stub payload.
- `await window.agenticosCanvas.scanQr(opts?)` — Host-mediated QR code scanner modal gated on `capabilities.qrScanner: true` for authenticated Mini-Apps. Opens a lazy-loaded camera (`getUserMedia` + `jsQR`) + manual text-code fallback dialog on the host (never granting camera permissions to the opaque sandbox iframe) and resolves `{ value: string, source: "camera" | "manual" }` (or rejects with `err.code === "cancelled"` on Cancel/Escape). In `agenticos dev`, opens a simulated manual prompt stub.
- `window.agenticosCanvas.sendAction(action, payload?, label?)` — Triggers a chat turn (or prefills the composer when `payload.mode === "prefill"`).
- `window.agenticosCanvas.onHostMessage(handler)` — Receives host events pushed into the Mini-App (buffered if sent before registration), including assistant replies and `{ kind: "artifacts_changed", roleId, at }` notifications after chat turns or draft creation.
 
#### Typed handoffs between Mini-Apps

Handoffs are **review-only drafts**, not instructions to send, save, publish, approve, or overwrite anything. In the HTML `<head>`, declare each offered target/type and each accepted type using exactly this attribute order and double quotes:

```html
<meta name="agenticos-handoff-offer" content="invoice-maker:invoice-draft.v1">
<meta name="agenticos-handoff-accept" content="email-draft.v1">
```

Use at most 12 offers and 12 accepts, with no duplicates or self-targets. Role IDs are lowercase ASCII kebab-case, begin with a letter, and are at most 80 characters; type stems follow the same rules, are at most 64 characters, and end in `.v1`. Do not include whitespace in `content`; other versions are unsupported.

Reserve numeric `Cents` and `Bps` suffixes for integer hundredths. Review shows `unitPriceCents: 125050` as `1250.50` and `taxBps: 875` as `8.75%`; edited values return to the receiver as integers.

Only offer when `host.handoffEnabled === true`, where `host = window.agenticosCanvas`. Handoffs are available only in signed-in published apps, not draft previews or legacy bridges. Otherwise hide or disable the control; do not fall back to a chat submission:

```js
if (host.handoffEnabled === true) {
  host.sendAction("offerHandoff", {
    targetRoleId: "invoice-maker",
    type: "invoice-draft.v1",
    sourceRef: "quote:123",
    fields: { clientName: "Example", currency: "USD", items: [{ description: "Service", quantity: 1, unitPriceCents: 1000 }], taxBps: 0 }
  }, "Review invoice draft");
}
```

The host checks source and target declarations and target availability, presents an editable review, and attaches verified provenance. The receiver registers `host.onHostMessage(handler)` and handles `{ kind: "handoff", id, sourceRoleId, sourceRef, type, fields }` separately from assistant messages. Validate all envelope fields and business-specific constraints locally, display `sourceRoleId` and `sourceRef`, and require an intentional apply action. Preserve unsaved edits and saved drafts, including while initial loading is pending; never render incoming fields as raw HTML.

The serialized offer is limited to 16,384 UTF-8 bytes. `sourceRef` is a nonempty opaque reference matching `/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/`, not a URL or personal data. `fields` contains 1–12 camelCase keys with nonblank strings up to 2,000 characters, nonnegative safe integers, or arrays of 1–25 records with 1–8 string/integer scalar fields each. Text may contain newlines and tabs but no other control characters. Do not include recipient, approval, instruction, action, or status fields. Validate domain rules independently; for example, invoice totals must be recomputed and currency supported. Never infer consent, payment, or approval.

`agenticos validate` checks canonical declarations, limits, self-targeting, and detectable sender/receiver integration. Static checks cannot prove guards, review behavior, payload safety, or business validation: reviewers must exercise both applications, unavailable-host behavior, edited previews, provenance, conflicts, validation failures, and the explicit acceptance boundary. A handoff does not grant authority for any downstream action; the receiving app's normal user approval remains required.


### Private releases

Set `visibility: "private"` and `allowPublicShare: false` in the manifest before creating a private draft. New private and protected specialists default to sharing off. Confirm the saved settings in Studio before release. A draft is not open to the private email allowlist: release it privately for verified members to use it. Do not distribute draft preview links as membership invites.

`pull` preserves the access settings. A subsequent upload cannot change the specialist's audience: omitted settings preserve existing access, and a mismatch returns `409 access_conflict`. Review and change access explicitly in Studio before uploading again.

### Pricing Modes & Revenue Sharing

`pricing` configures your specialist's creator hire fee, which is billed and settled separately from end-user token usage metering:

| Mode          | `priceCents` Rule | Description                                                 |
| ------------- | ----------------- | ----------------------------------------------------------- |
| `tokens_only` | Must be `0`       | No separate hire fee; end users only consume metered tokens |
| `per_task`    | Must be `> 0`     | Fixed fee per completed specialist task                     |
| `per_day`     | Must be `> 0`     | Daily specialist hire pass                                  |
| `per_month`   | Must be `> 0`     | Monthly specialist hire subscription                        |

- `currency` — 3-letter ISO 4217 currency code (e.g., `USD`, `EUR`, `GBP`, `HKD`, `SGD`).
- **Revenue sharing:** Standard terms apply unless an operator disables revenue sharing for a specialist. With sharing off, new pass purchases, AI usage and metered tool calls generate no partner earnings. This does not change customer charges or previously earned amounts. A free pass alone does not disable sharing. The policy is not a manifest setting.

### Grounding specialist answers

Separate stable reference facts, current capabilities, and the user's authorization:

1. Put a small, factual guide such as `knowledge/production-guide.md` in the specialist directory and register it in the manifest: `"knowledge": ["knowledge/production-guide.md"]`. Keep it relevant and maintain it when the facts change. With `memory.bundle` enabled, instruct the specialist to read the reference before relying on it. For the first knowledge item, the runtime call is `read_reference({id: "knowledge:1"})`; the ID corresponds to its position in `knowledge[]`.
2. Use a read-only live capability tool for information that can change. For example, with `capabilities.mediaGeneration: true`, `list_media_models({})` lists currently published media models and their token cost estimates. Do not treat a bundled guide as proof of current support, or a live capability listing as proof of facts it does not provide. If a required lookup fails or is unavailable, say so rather than inventing an answer.
3. For workflows requiring a quote, obtain the actual **itemized, user-specific quote** from the service for the user's selections and quantities, and obtain explicit approval before proceeding. Neither a reference nor a capability listing is a user quote or approval. Avoid irrelevant details and claims not supported by the reference, live result or user input.

Add cases for reference use, current capability lookup, missing information and approval. Save the candidate with `agenticos publish --draft`, then run `agenticos eval --live --judge --trace` and inspect the actual tool calls, their status and results as well as the response and judge result. Hosted live eval checks all saved cases. The CLI blocks live evaluation and submission when an older server returns a partial or inconsistent receipt; update the hosted service before retrying. Authenticated live and dev traces may include transient sanitized tool-result receipts: `complete` and `redacted` include JSON, while `omitted` has no result. A successful live gate requires valid JSON evidence for every actual tool call; omitted or missing evidence blocks it. These receipts are not persisted in the evaluation summary. Use `agenticos dev --cloud` for additional exploration. A local/static pass or a judge score alone does not establish that the right calls were made. Live evaluation uses the hosted service and may be metered.

### Memory, Capabilities, Connectors (`capabilities.connectors[]`) & Tier 3 External Tools (`tools[]`)

- `promptFile` — Primary system prompt Markdown file (relative POSIX path)
- `skills` — Array of progressive skill Markdown playbooks loaded by the specialist runtime
- `knowledge` — Optional array of reference Markdown knowledge files; see [Grounding specialist answers](#grounding-specialist-answers).
- `templates` — Optional array of HTML/CSS/MD deliverable Canvas templates
- `tools` — **Tier 3 only**: external partner-owned HTTPS APIs (`transport: "http_get"`, **read-only `"GET"` only**) or MCP endpoints (`transport: "mcp"`):
  - `name` (required), `description` (required, `<= 300` chars)
  - `endpoint` (HTTPS URL), `transport` (`"http_get"` or `"mcp"`), `method` (`"GET"` only for `http_get`), `requiresConfirmation` (optional boolean — stages an inline Approval Card before executing)
  - `billing` (optional per-call token metering): `{ mode: "per_call", maxFeeTokens: 1..5000000, defaultFeeTokens?: 0..maxFeeTokens }`. Successful responses may return `X-AgenticOS-Tool-Fee-Tokens: <int>` clamped to `0..maxFeeTokens` (charges `0` on errors/timeouts).
  - Note: For user-owned accounts (Gmail, IMAP/SMTP, Google Drive, Facebook Pages, Instagram Business, Meta Ads, Google Search Console, Google Analytics 4), do **not** declare custom endpoints in `tools[]`. Opt in via `capabilities.connectors[]` below.
- `memory` — 3-tier memory toggles matching `ConsumerAgentDO`:
  - `thread`: Per-conversation working memory
  - `longTerm`: Cross-session persistent user/workspace memory
  - `bundle`: Include publisher knowledge and the reference playbook in chat, widgets, reference lookups and evaluations. `false` keeps the files available for editing and export only. Skills, templates and personal memory are independent. Older uploads without the flag retain their references; republish the manifest to apply `false`.
- `capabilities` — **Tier 1** built-in platform capabilities & user-owned connectors:
  - `teamMembers`: Controls who this specialist may ask for help in Chat. Omit it, set `false` or use `[]` for nobody. Set `true` for any eligible hire, or choose up to 100 distinct specialist IDs, e.g. `"teamMembers": ["spec_example_designer"]`. Use actual IDs from Studio, not names or slugs. A full replacement manifest without this field turns it off. The customer must already have hired the helper and confirm each brief and usage estimate. This setting does not enable incoming work, hire anyone or authorize payment.
  - `connectors`: Generic string array of platform Composio/MCP connector keys (e.g. `["gmail", "google_drive", "facebook", "instagram", "meta_ads", "google_search_console", "google_analytics", "imap_smtp"]`). Users connect accounts once in AgenticOS Chat `/tools` and toggle per specialist; specialists never see raw credentials or OAuth tokens, and destructive write actions require locked per-action approval.
  - `memory`: Enable persistent specialist memory (`boolean`)
  - `webBrowsing`: Enable generic Tier 1 `web_search` and SSRF-guarded `fetch_url` tools (`boolean`, opt-in default `false`)
  - `codeMode`: Enable sandboxed `run_js` Code Mode (`boolean`, defaults to `true` when the runtime worker loader is available; set `false` to opt out). Exposes `tools.list()`, `tools.describe()`, `tools.call()`, and `tools.batch()` in a zero-network isolate over read-only specialist `tools`, read-only `functions`, `web_search`/`fetch_url`, `load_skill`, `read_reference`, and built-in read tools while keeping write, approval, surface, and Canvas tools top-level. Supported with full parity in `eval` and Partner Studio live evals.
  - `interactiveCanvas`: Allow interactive HTML/A2UI canvas previews (`boolean`, defaults to `true`)
  - `actionCards`: Allow structured inline action cards in chat (`boolean`, defaults to `true`)
  - `audioCapture`: Enable inline live mic capture & audio file ASR card (`boolean`, defaults to `false`)
  - `mediaGeneration`: Enable image/video generation tools (`boolean`, defaults to `false`)
  - `asyncMediaRender`: Enable the declarative async partner-order / binary-artifact Mini-App render gateway (`boolean`, defaults to `false`; requires top-level `renderGateway` + host-pinned Partner Secret)
  - `qrScanner`: Enable the host-mediated QR scanner modal (`window.agenticosCanvas.scanQr()`) for bundled Mini-Apps in authenticated Chat sessions (`boolean`, defaults to `false`)
  - `websitePublishing`: Allow publishing generated static HTML sites (`boolean`, defaults to `false`)
  - `fileReading`: Controls non-image document/text attachment extraction (`boolean`, defaults to `true` at runtime)
  - `reminders`: Enable scheduled reminders & recurring checks (`boolean`, defaults to `false`)
  - `whatsappInbox`: Enable Consumer Chat Linked WhatsApp inbox tools, pairing card, and public FAQ grounding (`boolean`, defaults to `false`)
  - `whatsappInboxMode`: Linked WhatsApp operating mode (`"full" | "draft_only"`, requires `whatsappInbox: true`). `"draft_only"` forces review-only private DM drafts, blocks group chats, auto-send, rule mutations, and write MCP tools.
  - `whatsappEnquiries`: Enable private WhatsApp enquiry follow-up ledger and reminders (`boolean`, requires `whatsappInbox: true`). Note: free pairing trials (`linked_whatsapp_trial_eligible`) and private venue booking cards (`whatsapp_booking_card_enabled`) are operator-owned D1 policies and cannot be enabled from a partner manifest.
  - `productCards` / `structuredRecords` / `appStorage` / `customSkills`: Optional capability toggles for verified product cards, persistent sidebar records, per-user Specialist DO SQLite (`app-storage/v1` with declarative `storage` descriptor + migrations), and user custom skills
  - _Legacy connector booleans (100% backward-compatible with `capabilities.connectors[]`):_ `email`, `googleDrive`, `socialMedia`, `metaAds`, `searchConsole`, `analytics`
- `evalsFile` — Path to the JSON evaluation suite executed by `eval` and `publish`

### Website actions in embedded chat

`hostActions` is optional. Each entry declares one button, not executable code:

```json
{
  "name": "item.open",
  "label": "View item",
  "description": "Open the selected item on this website.",
  "requiresConfirmation": false,
  "parameters": { "itemId": { "type": "integer", "minimum": 1 } }
}
```

Before inserting the widget script into the page, set `script.agenticosHost = { roleId, actions }`. Use the specialist's exact role ID and a map of named handlers. For example, an `item.open` handler receives `({ itemId }, { requestId, requiresConfirmation })` and returns `{ ok: true, message: "Opening item", minimize: true }` or a promise of that result. Limit the plain-text message to 500 characters without personal information. The widget shows it to the visitor, not to the model.

After a confirmed success, the handler can also return `receipt: { title: "Tea set", detail: "Added × 2", imageUrl: "https://shop.example/tea.png", linkPath: "/cart", linkLabel: "View cart" }`. Use the final confirmed values and a fixed path on the embedding site, not a model-supplied URL. The image is optional and must be HTTPS on that same origin. Keep `message` as the plain-text fallback. Do not include customer details or private links.

The model can call `propose_host_action` with `{ name, arguments }` only in widget chat with action cards enabled and matching page handlers. All declared fields are required; supported types are `integer` (optional inclusive bounds), `boolean` and `string` (up to 256 characters). Pass `{}` when there are no fields. No action runs until the visitor clicks.

The **site**, not the model, must authorize the operation. Resolve IDs locally and never execute code or navigate to arbitrary URLs from arguments. For changes, require `requiresConfirmation: true` in the handler, show the proposed change in a native site dialog, then revalidate before submitting. The widget minimizes for this dialog and reopens on resolution unless `minimize: true` is returned. Use server-side idempotency for operations that must survive retries.

### Visual & Avatar Standards (Option A)

AgenticOS Chat uses a single unified cool-zinc visual system (**Option A**), auto-injected into Canvas and Mini-App iframes via `/canvas-tokens.css` (and injected automatically by `agenticos dev`):

- **Core Tokens:** `--color-paper: #fafafa` (page background), `--color-panel: #ffffff` (cards/sheets), `--color-panel-subtle: #f4f4f5` (table headers/chips), `--color-ink: #18181b` (primary text), `--color-ink-soft: #52525b` (secondary text), `--color-line: #e7e7ea` (hairline borders), `--color-act: #f5b544` (action gold), `--color-green-dark: #0e8a5f`, `--color-amber: #b26b00`. Do not use legacy warm-stone hexes (`#f8f8f5`, `#f6f6f3`, `#faf8f5`, `#f7f6f3`).
- **Responsive & Bilingual:** Support both `en` and `zh-HK` via `window.agenticosCanvas.locale`, stack cleanly at `360px` narrow sidebar panel widths as well as desktop, use `font-variant-numeric: tabular-nums` for numbers, and include `@media print` rules for printable deliverables.
- **Chat Chrome Freeze:** Never duplicate the host titlebar, version picker, share button, chat composer, job history list, or fake platform approval dialogs inside HTML templates or `app/index.html`.
- **Avatar Standard:** Upload a square `512×512` raster PNG or WebP image (`>= 256×256` minimum, max 2 MiB; SVGs are rejected) with a centered subject safe for `26px`, `36px`, and `96px` circular crops and zero embedded text or logos.

### Choosing a Chat surface

The specialist owns the work, not the Chat window. A new specialist should ship through its bundle without a portal change. Choose the smallest surface that lets the user finish the task:

- **Conversation:** answer in text when no interaction is needed. Use `render_surface` for structured input, tables and comparisons, not for platform approvals. Reserve inline Canvas for a compact interactive visual that belongs in the message.
- **Deliverable:** for a report, deck or content pack, enable `capabilities.interactiveCanvas`, list the files in `templates` and use a panel. Prefer a [data-driven template](#data-driven-canvas-templates) for repeatable work. Revise the current artifact instead of republishing a new copy into each turn.
  Chat lists the latest version of each recent panel alongside generated media and signed-in users’ projects in **More → Recent work**, even after New chat. Give each document a descriptive title. Chat uses the specialist’s capabilities to open supported projects and keeps history separate from export availability. Do not depend on a replayed turn, add your own history button or use inline content for a deliverable users need to reopen.
- **Workspace:** for a reusable editor with its own tools or navigation, bundle one Mini-App under `miniApp` (see the Tier 2 sandbox bridge above). A specialist can also publish deliverables. Set `autoOpen` only if opening the editor is the usual first step; the host decides when there is room.

For example, a content planner can declare:

```json
{
  "templates": ["templates/monthly-content-pack.html"],
  "canvas": {
    "defaultDisplay": "panel",
    "theme": "editorial",
    "inlineMaxHeightPx": 420
  }
}
```

`canvas.defaultDisplay` accepts `panel`, `inline` or `auto`; an explicit display on the publish call takes precedence. `inlineMaxHeightPx` is an integer from 220 to 520. `theme` accepts `editorial` or `custom`; optional `tokens` are `accent`, `paper` and `ink` hex colors. These are content settings, not controls over the surrounding Chat UI.

Full projects appear as **Open in Canvas** links. To offer **Preview inline** for a versioned HTML panel, put `<meta name="canvas-preview" content="inline">` first inside `<head>` (after optional UTF-8 charset and viewport tags). Only the latest matching result offers a preview, up to 460px high. Opening Canvas ends the preview; closing Canvas leaves the link. Use `display: "inline"` for short interactions that should run directly in the conversation.

In Chat, `window.agenticosCanvas?.artifact` supplies `{ id, version, inline, canDraft }` when the host provides private storage. Include the ID and version in your `storage` key and save compact JSON at checkpoints, not on animation frames. Handle missing storage and failed requests. Shares and standalone downloads do not provide this private context. Only when `canDraft` is true, a user action can call `agenticosCanvas.sendAction("composer.draft", { text })` with up to 1,000 characters. Chat adds it to the composer for review without sending a turn.

Keep task actions such as **Copy caption** or **Download CSV** next to the work. Do not repeat the host's title bar, version selector, sharing controls, composer or job history. Use the sandbox bridge for supported interactions. A connector enables a tool, not a permanent tab or permission to act. Never simulate a platform approval or a successful receipt inside the content.

**Show the saved version only in the Canvas header.** A single caption or report needs no `v1` badge in its body. In a collection, show a revision number only beside an item that changes independently. Keep before/after text with that item. After an edit, reopen the document from **Recent work** and check that the selected version and content agree.

Test with the panel narrow and wide, with the connector disconnected, and after closing and reopening the work. Make sure a completed result is easy to reopen from the conversation without duplicating the editor there.

### Data-driven Canvas templates

For repeatable pages such as drills, reports or decks, put a complete HTML player in `templates/` and list it in the manifest. Enable `interactiveCanvas`. Include these two exact tags once, with a valid example so the file works in a browser:

```html
<script type="application/json" id="canvas-schema">
  {
    "collection": "sections",
    "schema": {
      "type": "object",
      "additionalProperties": false,
      "required": ["sections"],
      "properties": {
        "sections": {
          "type": "array",
          "minItems": 1,
          "maxItems": 12,
          "items": { "type": "string", "minLength": 1 }
        }
      }
    }
  }
</script>
<script type="application/json" id="canvas-data">
  { "sections": ["Example"] }
</script>
<main></main>
<script>
  const data = JSON.parse(document.getElementById("canvas-data").textContent);
  for (const section of data.sections) {
    const p = document.createElement("p");
    p.textContent = section;
    document.querySelector("main").append(p);
  }
</script>
```

A marked template opts the specialist into **data-only** Canvas publishing. Give each a unique file stem (its `templateId`). Unmarked files remain available as references. Specialists without marked templates retain normal HTML and Markdown publishing. Private image review takes precedence.

Instruct the specialist to call `plan_canvas` with `templateId`, a brief user-facing `outline` and `itemCount`. Chat shows the outline and returns the selected schema to the model, not the player or example. Continue directly with `publish_canvas({title, data})`. For large sets, send the first batch with the other fields, then `title`, `startIndex` (zero-based `nextIndex`) and just the collection in `data`. A `pending` response is not a published page. Repair an invalid item by resending just that item in the collection at its index. Only a complete valid page receives an artifact ID. `read_artifact` and `patch_artifact` work on the JSON, not the player.

Use the [bounded JSON Schema subset](../contracts/src/app-storage-validation.ts) (8 KiB schema, at most 256 items). The root must forbid extra keys and require the named array with an `items` schema. Keep the entire rendered page within 120,000 characters. Render untrusted values as text, not HTML or code. Validation checks shape, not factual accuracy or player behavior. Test each player with real interactions and review the content before sharing.

### Optional results for shared Canvas exercises

For an interactive player that supports reporting, mark its main element `<main data-canvas-results="v1">`. Ordinary shares and standalone downloads keep results local. A signed-in creator can make a separate expiring link for each participant. A private label identifies a link, not the person using it. Anyone with that link can play and submit, so these are practice reports, not verified grades.

When displaying a completed round, offer a summary to the host:

```js
window.agenticosCanvas?.reportResult?.({
  mode: "graded",
  items: [
    { first: "correct", attempts: 1, resolved: true },
    { first: "incorrect", attempts: 2, resolved: true },
    { first: "skipped", attempts: 0, resolved: false },
  ],
});
```

Keep all 1–50 items in original order, including skipped items. Count answered attempts only. On retry, preserve the first outcome and update attempts and resolution. For `mode: "self"`, use `correct` for reviewed and `incorrect` for selected to revisit; neither is a grade. Clear the offer with `window.agenticosCanvas?.reportResult?.(null)` when starting another round. Do not send names, questions or answers.

The host asks the participant before submitting. Only the creator can read submitted summaries. Revoking a link ends access without removing history; deleting it removes its history too. Edits never update existing public snapshots.

For consistent sharing controls, set `language` in `canvas-data` (`zh-HK` or `en`), or set the document’s `lang` attribute. To show questions in the creator’s results, give each entry in the declared `collection` a plain-text `prompt`. The host reads prompts from the matching Canvas version, never from the participant. If prompts are unavailable or the item count differs, results use item numbers.

### Independent review for data-driven Canvas

To opt in, list `skills/canvas-review.md` in the specialist manifest. Write a short rubric describing what makes an item correct, what to preserve and when to withhold it. This reserved skill is for the reviewer, not a tool the author needs to call. Deploy runtime support before publishing a bundle that relies on it.

Chat and Studio live evaluations check complete drafts and template edits before saving them. The selected model receives the rubric, current request text and structured data in a separate call, without tools, conversation history, images or the HTML player. Make items self-contained. Repairs can replace individual items and editable text fields; on a patch, only changed items and fields are eligible. Settings such as scores and enumerated themes are not editable. A repaired draft must pass schema validation and a second review.

A clean draft uses one additional metered call. When the reviewer identifies a specific problem without supplying a correction, the model gets one attempt to fix just the flagged items or fields. Every correction needs fresh approval. A turn can review at most two versions and use at most four review calls in total.

A blocked draft leaves the last saved version intact. Chat distinguishes a content issue (such as ambiguous wording or missing evidence) from a technical failure (such as an incomplete response or an invalid edit). Missing evidence, a refusal without a specific target, or a failed final check stops the review rather than allowing guesses or repeated rewrites. This is a quality check, not a guarantee of correctness. Static CLI evaluations do not run the reviewer.

### Private image reviews in Consumer Chat

For image feedback, enable `interactiveCanvas` and add `"templates": ["templates/image-review.md"]` to the manifest. This reserved file is data, not executable HTML. Its entire contents can be `{"version":1,"locale":"en"}`. Use `zh-HK` for Traditional Chinese controls. Optional `references` maps exact labels to `{ "image": <PNG, JPEG or WebP data URL>, "source": <attribution> }`. Use small, licensed reference images; the complete specialist upload request must fit 512 KiB.

With `imageReview` enabled, the same reserved template can supply a small catalog. Add `benchmark` to a reference to restrict it to that exact `benchmark.label`. Include creator, work, institution, locator and reuse terms in `source`. A supplied comparison image takes precedence. Uncertain items never bind a reference. Guided review returns `referenceSource` for matched benchmark plates: the viewer displays them, but they are not sent as additional model inputs. Do not claim visual inspection of those plates.

In the relevant skill, ask the model to call `publish_image_review` with `title`, zero-based `image`, and `items` in reading order. Each occurrence gets its own `label`, `observation` and `practice`. Repeat the exact same label to compare occurrences; put positions in `observation`. For unclear evidence use `uncertain: true` instead of `practice` and omit any mark. A review covers one image and up to 40 items.

To point out one visible adjustment, include an optional `mark` on the item, for example `"mark": {"kind":"arrow","points":[700,500,700,350]}`. Use `[x1,y1,x2,y2]` in thousandths **within the item's region or box**, measured from its top left before padding. An `arrow` points from current to suggested position, a `guide` connects two alignment points, and a `ring` takes opposite corners of an area to inspect. Explain the suggestion in `practice` so it also works with the mark hidden. The viewer draws the mark only on the selected detail, independently of comparison and grid controls. Do not send SVG, scripts or generated images.

When one sheet contains distinct dark marks on a light background, Chat may supply a second, enlarged image with numbered regions. Check it against the original. Use each `region` ID once on the detail image, including repeated labels. If the crop is unsuitable or unavailable, select the original and give each item a `box` of `[left, top, width, height]` measured in thousandths from the top left. Ask for a closer photo if neither is readable.

For detailed coaching, set `"workflow": "guided"` inside an enabled `imageReview` manifest block. This splits observation and feedback into batches; leave it out for the single-call review above. Guided turns offer only the review step and local skill/reference readers.

Set `imageReview.requiredSkill` to the file stem of a bundled skill, e.g. `"layout"` for `skills/layout.md`, to load it automatically before guided observation. Do not ask the model to load it again. Deploy runtime support before publishing the manifest.

For optional background facts, add `labelNotes` to `templates/image-review.md`, for example `"labelNotes": {"violin": "Four strings, normally tuned G–D–A–E."}`. Deploy support before publishing this field. Each note is plain text (1–240 characters) keyed by an exact label (1–64 characters). Only after all observations are in does the correction step receive a matching `labelNote` for a clear item. Keep variants separate. A note describes the subject in general, not what the photo proves. It does not select a reference or appear automatically on the Canvas.

To enforce reviewed wording rather than merely suggest it, add `rubrics` to the same file **after deploying runtime support**. Each group names exact `labelNotes` keys and up to eight findings. For example:

```json
{
  "version": 1,
  "labelNotes": { "diptych": "Two panels, side by side." },
  "rubrics": [
    {
      "labels": ["diptych"],
      "findings": {
        "compare": {
          "actions": ["keep"],
          "observation": "Compare the inner edges.",
          "practice": "Keep both panel widths while you compare.",
          "check": "Is the gap consistent from top to bottom?"
        },
        "tight": {
          "actions": ["adjust", "widen"],
          "observation": "The inner edges nearly touch.",
          "practice": "Open the gap slightly.",
          "check": "Can you distinguish both edges?"
        }
      }
    }
  ]
}
```

A label can belong to only one group. Include a `keep` option so the reviewer never has to invent a fault. The author defines the findings and allowed actions; the reviewer never sends a finding ID. For each item with `decisions`, copy **one** `action` from the latest receipt, e.g. `{"index":0,"action":"d3"}`. A decision's own action gives text feedback. A `marks` entry's action includes the same finding and a specific measured change. Only pick a mark if both its location and change match the evidence. A finding with no applicable action is omitted. Use `{"index":0,"action":"unclear"}` to withdraw the reading. Codes are scoped to one occurrence and expire on repair or a new batch, including after a label change.

For dark-mark reviews, a finding whose only action is `keep` can opt into `"compareEdges": "left-right"` (compare heights) or `"top-bottom"` (compare horizontal reach). Write its practice and check for that relationship. When the outer ink shows a clear contrast, a separate decision describes it and includes a `focusRing`. Its action circles the measured edge for study, **not** as a proposed change. Verify the contrast against the crop before picking it; the original text-only action remains available. Confirmed repeats of opted-in labels can also show a difference in ink proportions. Neither detector padding nor the reference image is used to judge proportions.

To distinguish similar labels, add `distinctions` to their rubric, e.g. `[{"square":"Four equal sides","rectangle":"Two sides visibly longer"}]`. Each set names two to four exact labels including at least one from this rubric. A label can occur in only one set. After the initial reading, `distinguish` gives contrasting cues. When available, `detailColumn` points to a private enlargement in the last model image (count from 1, left to right). It is not a reference, a new subject or a Canvas asset. Correct a listed alternative with `index`, `action` and `label` in one call. Choose `unclear` if the difference cannot be resolved. Unlisted changes still require a new observation and reassessment.

For components arranged in different directions, set `"layout": "left-right"` on one rubric and `"layout": "top-bottom"` on the other. A distinction set can then span both. An unambiguous low-ink band (`inkSplit`) can rule out an incompatible menu, never identify a label. With `labels` on a decision, include the confirmed `label` from that decision even when retaining the original reading.

In these oriented rubrics, a spacing decision can include `focusGap`: a measured channel between ink edges along the relevant axis. Verify its `layout` and `change` against the crop. Use its `action` only if that is the gap to change. For the same advice without a mark, send the `textOnly` code as `action` when offered. Include `adjust` alongside `widen` or `narrow` to keep that option available.

For a selected `focusGap`, the demo shows arrows indicating which way to change the spacing, not an exact distance. When the finding lists only `adjust` and one of `widen` or `narrow`, the unmarked exercise shows a separate spacing example instead. It does not draw on the photo or count as a marked item.

For measured repeats, `repeat` gives the earlier position and a proportion comparison before choosing the exercise. A repeated text exercise can include an equal-height comparison. Revisions and withdrawals are checked again before saving.

For a rubric with `layout` and a matching `compareEdges` finding, a plain `keep` exercise can include a question about the measured outer edges. It never adds a mark. Spacing advice without a confirmed location invites the learner to compare the original with one change. A complete reviewed summary leads with one exercise, preferring a located adjustment over a text adjustment or a feature to preserve. If the exercise repeats, it can point to the paired comparison.

The Canvas uses the author's note, selected finding and self-check, not free-form observations or comparisons. Arrows retain the measured movement instruction. Unlisted labels still use the ordinary contract below. This controls the wording, not whether the model identified the subject or judged the image correctly.

Use ordinary language in comments, never tool indices. When a guided review contains unclear or unfinished items, the chat summary reports saved counts instead of guessing their identities.

If an observation receipt contains `recheck`, inspect those enlarged columns first. Answer in the next model round; another call in the same response cannot confirm or dismiss a reading. Call `observe_image_review` once more with only `items`, each containing the requested `region`, a newly verified `label` and an `observation` describing visible evidence. Omit anything still unclear; `{"items":[]}` is valid. Do not infer identity from surrounding text. This step uses at most five detected crops and is skipped if there is no room for the image or the extra round. Only confirmed readings enter the correction batches.

1. Call `observe_image_review` with the same image, title and items, but no practice or marks. Describe visible evidence without choosing a target. After reading, `required` lists clear occurrences by zero-based reading index, **not** region ID. For detected dark marks the platform can offer `candidates` for measured ink ends and gaps. These are locations, not errors.
2. Call `publish_image_review` with `corrections` for only the latest `required` list (empty array if none). For items with `decisions`, send `index`, the selected `action` and `label` when required as above. For other items send `index`, one `action` and a visible self-`check`. When the evidence justifies a visual change, copy a complete action from that candidate’s `actions` (including its occurrence-specific suffix). Never construct IDs or reuse them across items. Otherwise use the item's text actions: `adjust` or `keep` with `advice`, or `unclear` with a reason in `check`. Checks and advice allow 240 characters each.
3. Recheck the original region. A switch within `distinguish` uses the new `label` and its decision. For other changes include both `label` and `observation` and follow the refreshed menu if requested. Changing a reading rematches the catalogue. Withdraw an uncertain reading and its reference with `{"index":2,"action":"unclear"}`; add `check` explaining the uncertainty for items without decisions.
4. Follow each receipt. Valid corrections are retained. A rejected item gets at most one repair when later batches still fit. Unresolved items are labelled unfinished, not unclear. Wait for a saved version before reporting success. Only `markedIndices` in the final receipt have visual marks; a comparison overlay is not a correction. A partial review is not a completed review.

For a **stroke end**, compare `inkTrace` (inner point, midpoint, tip in local 0–1000 coordinates) with the original. A short level tail can belong to a curve. Geometry does not specify stroke identity or writing direction. If no candidate matches, use text coaching. Manual boxes get no automatic candidates.

To constrain review to a **specific feature**, an observation may instead supply a single `strokeTarget` such as `centerVerticalBottom` or `bottomDiagonalRight`, or a `spatialTarget`. This disables alternative candidates for that item. Use the actions on the item itself. Uncertain items cannot have targets.

For a **gap**, observe `"spatialTarget":{"kind":"gap","feature":"space between columns","points":[440,200,560,750]}` and choose `widen` or `narrow`. At least one dimension of the gap must be ≤60% of the box. For alignment use `kind:"alignment"` with the guide endpoints and `action:"align"`. The platform draws from the original target. Never send markup, drawings, new coordinates or image URLs in corrections. If the feature cannot be located reliably, observe `{"kind":"unmarked","feature":"spacing"}` and give e.g. `{"index":2,"action":"adjust","advice":"Leave more room between columns.","check":"Is the gap wider than spaces within each column?"}`.

The reader can switch between the original, marks, a suggested demonstration and a comparison overlay when available. Canvas fits the selected reference or repeated occurrence proportionally to the original detail, without warping. Dark-mark reviews tint the comparison ink; other reviews preserve color. The opacity slider changes only the overlay. The reference and its citation remain separate from the suggested drawing.

Chat indicates when it will send the same photos with a follow-up. It can only reuse the exact current review in this browser session. After reload or when viewing an older version, attach the photos again. Choose **New topic** to continue without sending photos. New uploads replace the previous set.

Review uploads are still sent to the selected vision model. They are not published as public Canvas assets. Review documents stay in the user's thread, cannot be shared via a public preview link, and include the selected image when downloaded as HTML. Test with an actual photo in a private preview; `agenticos eval` alone does not check visual accuracy.

### Bundle Integrity & Security

Before packaging or publishing, `@agenticos-stack/cli` enforces:

1. **Path containment:** All paths (`promptFile`, `skills`, `evalsFile`) must be relative POSIX paths without `..`, `.`, empty segments, backslashes, or symlinks.
2. **Deterministic canonicalization:** Manifest keys are recursively sorted and bundled files are sorted by POSIX path to produce a reproducible SHA-256 digest (`bundleSha256`).
3. **Secret & opacity scanning:** Bundles are scanned to block embedded API keys/private keys and internal platform pricing/token-rate details.

### Partner Tool Security & Engineering Best Practices

- **Default to Tier 1 and Tier 2 before deploying any external server:** Use `capabilities.*` + `capabilities.connectors[]` for horizontal platform tools, `miniApp` + `miniApp.assets[]` for client-side studios/WASM tools, and `functions[]` (up to 256 KiB each with local relative imports, optional `allowedHosts` `ctx.fetch`, and optional `billing`) for deterministic calculations, parsers, scoring, or thin API wrappers. Reserve **Tier 3** external Workers/APIs (`tools[]`) strictly for live private backends, inbound webhooks, or heavy server compute.
- **Authenticate every paid or private Tier 3 endpoint:** Enforce fail-closed constant-time Bearer (or header) auth on every Worker or API that calls paid/metered upstreams or touches private data. Pair it with `agenticos secrets set <NAME> --host <exact-host> --value-env <ENV>`, avoid wildcard `Access-Control-Allow-Origin: *`, check auth **before** edge-cache lookups, and keep `/health` public without leaking secrets. For zero-downtime rollouts, register the Partner Secret **before** deploying auth enforcement to a live endpoint.
- **Response size, caching & SSRF:** Keep JSON responses compact and bounded (`<= 14.5 KB`), apply upstream fetch timeouts, validate public HTTP/HTTPS URLs (reject private, loopback, link-local, metadata, and numeric IP literals) when accepting user-supplied URLs, and edge-cache deterministic reads where safe.
- **Manifest & Canvas compatibility:** Keep `tools[].description <= 300` characters and `summary <= 200` characters (to avoid catalog truncation). Use JSON Schema `anyOf` (for example `anyOf: [{ "type": "number" }, { "type": "null" }]`) rather than union type arrays like `["number", "null"]` in Canvas template schemas, and never leak internal pricing or token-rate terms.

---

## Local Streamable HTTP `/mcp` Integration Examples

Start your local specialist server first:

```bash
agenticos dev --dir ./hk-grant-advisor --port 4310
# MCP endpoint: http://127.0.0.1:4310/mcp
```

> **Note:** Cloud-hosted model APIs (OpenAI, xAI Grok) require a publicly reachable HTTPS URL. During local testing, expose port `4310` with a temporary tunnel (for example, `cloudflared tunnel --url http://127.0.0.1:4310`) and replace `https://<your-tunnel-url>/mcp` below.

### Claude (Claude Code & Claude Desktop)

Register the local Streamable HTTP server in Claude Code:

```bash
claude mcp add --transport http hk-grant-advisor http://127.0.0.1:4310/mcp
```

Or add it to your `.mcp.json` / Claude MCP configuration:

```json
{
  "mcpServers": {
    "hk-grant-advisor": {
      "type": "http",
      "url": "http://127.0.0.1:4310/mcp"
    }
  }
}
```

### xAI Grok (Responses API)

Point a remote MCP tool block to your tunneled Streamable HTTP `/mcp` URL:

```bash
curl -sS https://api.x.ai/v1/responses \
  -H "Authorization: Bearer $XAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "grok-4",
    "input": "Use list_skills and ask to summarize HK BUD Fund readiness steps.",
    "tools": [
      {
        "type": "mcp",
        "server_label": "hk-grant-advisor",
        "server_url": "https://<your-tunnel-url>/mcp"
      }
    ]
  }'
```

### OpenAI (Responses API)

Configure an OpenAI `mcp` tool targeting your tunneled Streamable HTTP `/mcp` endpoint:

```bash
curl -sS https://api.openai.com/v1/responses \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5",
    "input": "List the specialist skills and run the onboarding checklist.",
    "tools": [
      {
        "type": "mcp",
        "server_label": "hk-grant-advisor",
        "server_url": "https://<your-tunnel-url>/mcp",
        "require_approval": "never"
      }
    ]
  }'
```

### Raw `curl` / HTTP

Verify health, direct `/chat`, and the full Streamable HTTP MCP JSON-RPC 2.0 handshake:

```bash
# 1. Health check
curl -sS http://127.0.0.1:4310/health

# 2. Direct /chat check
curl -sS -X POST http://127.0.0.1:4310/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"Review my BUD Fund readiness checklist","threadId":"dev-1"}'

# 3. MCP initialize (returns Mcp-Session-Id header)
curl -i -sS -X POST http://127.0.0.1:4310/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-03-26",
      "capabilities": {},
      "clientInfo": { "name": "curl-smoke", "version": "1.0.0" }
    }
  }'

# 4. MCP tools/list
curl -sS -X POST http://127.0.0.1:4310/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

# 5. MCP tools/call (ask)
curl -sS -X POST http://127.0.0.1:4310/mcp \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": {
      "name": "ask",
      "arguments": { "message": "What evidence is required for a BUD Fund application?" }
    }
  }'

# 6. MCP tools/call (run_task)
curl -sS -X POST http://127.0.0.1:4310/mcp \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 4,
    "method": "tools/call",
    "params": {
      "name": "run_task",
      "arguments": {
        "task": "Verify SME application budget",
        "inputs": { "amountHkd": 450000 }
      }
    }
  }'
```

## License

MIT

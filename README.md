# `@agenticos-stack/cli`

Official Partner Developer CLI (`agenticos`) for building, validating, testing, running, and publishing AgenticOS MCP specialists.

- **Package:** `@agenticos-stack/cli`
- **Binary:** `agenticos`
- **Runtime:** Node.js `>=20.0.0`
- **Developer Portal:** [developers.agenticos.hk](https://developers.agenticos.hk)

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

# 2. Scaffold a starter specialist
agenticos init hk-grant-advisor --name "HK Grant Advisor" --category finance
cd hk-grant-advisor

# 3. Validate manifest, contained files, and security rules
agenticos validate

# 4. Run the smoke evaluation suite
agenticos eval

# 5. Start the local HTTP + Streamable HTTP MCP dev server
agenticos dev

# 6. Verify deterministic bundle + SHA-256 checksum, save draft, test live, train, or publish
agenticos publish --dry-run
agenticos publish --draft
agenticos test "Summarize SME BUD Fund readiness" --draft
agenticos train "Make tone more concise and add a TVP check" --apply
agenticos publish

# 7. Pull an existing specialist (including unpublished draft if present)
agenticos pull hk-grant-advisor

# 8. Share a revocable draft preview link with external testers
agenticos preview create --label "Client UAT" --expires 7d --max-testers 5

# 9. Check your 80/20 hire-fee payout summary
agenticos earnings
```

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
- `--force` — Overwrite an existing `agenticos.specialist.json`

---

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
- `POST /mcp` — Streamable HTTP MCP JSON-RPC 2.0 endpoint (protocol `2025-03-26`) exposing `ask`, `run_task`, and `list_skills`

**Options:**

- `--dir <path>` — Specialist directory (defaults to current working directory)
- `--host <host>` — Bind host (defaults to `127.0.0.1`)
- `--port <port>` — Bind port (defaults to `4310`; pass `0` for an ephemeral port)

---

### `agenticos publish`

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
- `--threshold <0..1>` — Override eval pass threshold for the publish gate
- `--api-url <url>` — Override Partner API base URL
- `--api-key <aosk_...>` — Override stored credentials (or set `AGENTICOS_API_KEY`)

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

### `agenticos train "<feedback>"`

Send natural-language coaching feedback—along with your local workspace bundle overrides (prompt, skills, and knowledge)—to the Specialist Trainer (`POST /v2/partners/studio/specialists/:slug/train`). Review proposed patches and re-run with `--apply` to write changes directly to local files.

```bash
# Preview proposed prompt, skill, knowledge, tool, and eval updates
agenticos train "Add a concise TVP eligibility checklist"

# Apply proposed changes directly to local files
agenticos train "Add a concise TVP eligibility checklist" --apply
```

**Options:**

- `--dir <path>` — Specialist directory (defaults to current working directory)
- `--slug <slug>` — Override target specialist slug from `agenticos.specialist.json`
- `--apply` — Write proposed instructions, skills, knowledge, tools, and eval cases to local files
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

### `agenticos preview [create|list|revoke]`

Create, list, or revoke expiring, revocable draft preview links (`https://chat.agenticos.hk/r/<slug>?preview=prv_...`) so external testers can try unpublished drafts or unpublished draft updates without accessing Partner Studio or specialist source files.

```bash
# Create a preview link for the current specialist directory (token shown once)
agenticos preview create --label "Client UAT" --expires 7d --max-testers 5

# Create using an explicit slug and JSON output
agenticos preview --slug hk-grant-advisor --expires 24h --json

# List active, expired, and revoked preview links (never returns raw tokens)
agenticos preview list --slug hk-grant-advisor

# Revoke a preview link immediately (cuts off existing testers)
agenticos preview revoke prvlink_... --slug hk-grant-advisor
```

**Options:**

- `--dir <path>` — Path to specialist directory containing `specialist.json` (defaults to current working directory)
- `--slug <slug>` — Explicit specialist slug (overrides `--dir` manifest lookup)
- `--label <text>` — Optional human-readable label (up to 80 chars, `create` only)
- `--expires <duration>` — Link lifetime such as `24h`, `7d`, `30d`, or integer hours `1`–`720` (default: `7d`, `create` only)
- `--max-testers <n>` — Optional tester cap from `1` to `100` (`create` only)
- `--api-url <url>` — Override Partner API base URL
- `--api-key <aosk_...>` — Override stored credentials (or set `AGENTICOS_API_KEY`)

---

### `agenticos earnings`

Query `GET /v2/partners/payouts` and display your 80/20 hire-fee revenue summary, pending 14-day hold, available balance, paid-out totals, per-specialist breakdown, and recent payouts.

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
  "tools": [
    {
      "name": "ask",
      "description": "Answer domain questions using specialist context and progressive skills"
    },
    {
      "name": "run_task",
      "description": "Execute structured specialist checklists and produce verified summaries"
    }
  ],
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

### Roles & Identity

- `slug` — Unique lowercase kebab-case identifier (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, 2–64 chars)
- `roleId` — Runtime specialist role identifier in lowercase kebab-case (2–64 chars)
- `name` — Display name (1–120 chars)
- `version` — Optional semantic version (`MAJOR.MINOR.PATCH`)
- `category` — Marketplace category (1–64 chars)
- `summary` — Concise marketplace summary (1–500 chars)

### Pricing Modes & 80/20 Payout Split

`pricing` configures your specialist's creator hire fee, which is billed and settled separately from end-user token usage metering:

| Mode          | `priceCents` Rule | Description                                                 |
| ------------- | ----------------- | ----------------------------------------------------------- |
| `tokens_only` | Must be `0`       | No separate hire fee; end users only consume metered tokens |
| `per_task`    | Must be `> 0`     | Fixed fee per completed specialist task                     |
| `per_day`     | Must be `> 0`     | Daily specialist hire pass                                  |
| `per_month`   | Must be `> 0`     | Monthly specialist hire subscription                        |

- `currency` — 3-letter ISO 4217 currency code (e.g., `HKD`, `USD`).
- **80/20 Revenue Split:** Partners receive **80%** of gross hire-fee revenue as net payout, while AgenticOS retains a **20%** platform fee. End-user token metering is handled by the platform and kept strictly opaque in specialist bundles and partner reporting.

### Memory, Skills & Tools

- `promptFile` — Primary system prompt Markdown file (relative POSIX path)
- `skills` — Array of progressive skill Markdown playbooks loaded by the specialist runtime
- `tools` — Array of tool names (strings) or structured objects:
  - `name` (required), `description` (required)
  - `endpoint` (optional URL), `method` (optional `"GET" | "POST" | "PUT" | "DELETE"`), `requiresConfirmation` (optional boolean)
- `memory` — 3-tier memory toggles matching `ConsumerAgentDO`:
  - `thread`: Per-conversation working memory
  - `longTerm`: Cross-session persistent user/workspace memory
  - `bundle`: Shared specialist bundle knowledge context
- `capabilities` — Optional built-in runtime capability toggles (default `interactiveCanvas: true`, `actionCards: true` in `agenticos init`):
  - `memory`: Enable persistent specialist memory (`boolean`)
  - `webBrowsing`: Enable web search/browsing (`boolean`)
  - `interactiveCanvas`: Allow interactive HTML/A2UI canvas previews (`boolean`, defaults to `true` server-side)
  - `actionCards`: Allow structured inline action cards in chat (`boolean`, defaults to `true` server-side)
  - `fileReading`: Enable attached file reading (`boolean`)
- `evalsFile` — Path to the JSON evaluation suite executed by `eval` and `publish`

### Bundle Integrity & Security

Before packaging or publishing, `@agenticos-stack/cli` enforces:

1. **Path containment:** All paths (`promptFile`, `skills`, `evalsFile`) must be relative POSIX paths without `..`, `.`, empty segments, backslashes, or symlinks.
2. **Deterministic canonicalization:** Manifest keys are recursively sorted and bundled files are sorted by POSIX path to produce a reproducible SHA-256 digest (`bundleSha256`).
3. **Secret & opacity scanning:** Bundles are scanned to block embedded API keys/private keys and internal platform pricing/token-rate details.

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

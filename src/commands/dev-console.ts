/**
 * Build the self-contained HTML developer console served by `agenticos dev` at `GET /`.
 * Renders live multi-turn chat, sandboxed Mini-App + Canvas HTML previews (opaque iframes +
 * production `/canvas-sandbox.html` CSP + `window.agenticosCanvas` bridge), Action Cards,
 * SSE hot-reload status, and a structured Tool/Token Trace Inspector.
 */
export function buildDevConsoleHtml(meta: {
  slug: string;
  roleId: string;
  name: string;
  mode: "cloud" | "offline";
  tunnelCount?: number | undefined;
  miniApp?:
    | {
        title: string;
        titleZh?: string | undefined;
        entry: string;
        autoOpen?: boolean | undefined;
      }
    | undefined;
}): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  const safeName = esc(meta.name);
  const safeSlug = esc(meta.slug);
  const safeRole = esc(meta.roleId);
  const initialModeLabel = meta.mode === "cloud" ? "Cloud LLM" : "Local Stub";
  const hasInitialMiniApp = Boolean(meta.miniApp);
  const initialMiniAppTitle = meta.miniApp ? esc(meta.miniApp.title) : "Mini-App";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} — AgenticOS Dev Console</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #fafafa;
      --panel: #ffffff;
      --ink: #18181b;
      --muted: #52525b;
      --line: #e7e7ea;
      --accent: #0e8a5f;
      --accent-soft: #d8f6e8;
      --warn-bg: #fdf2da;
      --warn-line: #f5b544;
      --warn-ink: #b26b00;
      --err: #df1b41;
      --err-bg: #fce8ec;
      --ok: #0e8a5f;
      --ok-bg: #d8f6e8;
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--ink); height: 100vh; display: flex; flex-direction: column; }
    header {
      height: 52px; padding: 0 16px; background: var(--panel); border-bottom: 1px solid var(--line);
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-shrink: 0;
    }
    .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .brand h1 { margin: 0; font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .slug { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); }
    .pill {
      display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600;
      padding: 3px 8px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg);
    }
    .pill.cloud { background: var(--accent-soft); border-color: #b7dfd8; color: var(--accent); }
    .pill.ok { background: var(--ok-bg); border-color: #abefc6; color: var(--ok); }
    .pill.err { background: var(--err-bg); border-color: #fecdca; color: var(--err); }
    .controls { display: flex; align-items: center; gap: 8px; }
    .controls input {
      width: 170px; padding: 5px 8px; font-size: 12px; border: 1px solid var(--line); border-radius: 6px;
      background: #fff; color: var(--ink);
    }
    button {
      cursor: pointer; font-size: 12px; font-weight: 500; padding: 6px 10px; border-radius: 6px;
      border: 1px solid var(--line); background: var(--panel); color: var(--ink);
    }
    button:hover { background: var(--bg); }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:disabled { opacity: 0.6; cursor: wait; }
    main { flex: 1; display: grid; grid-template-columns: 1.05fr 0.95fr; min-height: 0; }
    .pane { display: flex; flex-direction: column; min-height: 0; background: var(--panel); }
    .pane + .pane { border-left: 1px solid var(--line); }
    .messages { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
    .msg { max-width: 92%; padding: 10px 12px; border-radius: 10px; font-size: 13px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
    .msg.user { align-self: flex-end; background: var(--ink); color: #fff; }
    .msg.assistant { align-self: flex-start; background: var(--bg); border: 1px solid var(--line); }
    .msg.error { align-self: flex-start; background: var(--err-bg); border: 1px solid #fecdca; color: var(--err); }
    .meta { font-size: 11px; color: var(--muted); margin-top: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .msg-action-btn { font-size: 11px; padding: 2px 7px; border-radius: 5px; background: var(--panel); color: var(--accent); border: 1px solid #b7dfd8; }
    .surface-card {
      margin-top: 8px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px;
      background: #fff; font-size: 12px;
    }
    .surface-card strong { display: block; margin-bottom: 4px; font-size: 11px; color: var(--accent); text-transform: uppercase; letter-spacing: 0.04em; }
    form.composer { display: flex; gap: 8px; padding: 12px; border-top: 1px solid var(--line); background: var(--panel); }
    form.composer textarea {
      flex: 1; resize: none; height: 42px; padding: 9px 10px; font-size: 13px; line-height: 1.4;
      border: 1px solid var(--line); border-radius: 8px; font-family: inherit;
    }
    .tabs { display: flex; align-items: center; justify-content: space-between; padding: 0 12px; height: 40px; border-bottom: 1px solid var(--line); background: #f4f4f5; gap: 8px; }
    .tab-group { display: flex; gap: 4px; align-items: center; }
    .tab-btn { border: none; background: transparent; padding: 6px 10px; border-radius: 6px; color: var(--muted); }
    .tab-btn.active { background: var(--panel); color: var(--ink); border: 1px solid var(--line); }
    .panel-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .hidden { display: none !important; }
    .banner { padding: 8px 12px; background: var(--warn-bg); border-bottom: 1px solid var(--warn-line); color: var(--warn-ink); font-size: 12px; }
    iframe { flex: 1; width: 100%; border: 0; background: #fff; }
    pre.code { flex: 1; margin: 0; padding: 12px; overflow: auto; font-size: 12px; background: #18181b; color: #f4f4f5; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .trace-scroll { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
    .trace-card { border: 1px solid var(--line); border-radius: 8px; padding: 10px; background: #fafafa; font-size: 12px; }
    .trace-row { display: flex; justify-content: space-between; gap: 8px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; padding: 3px 0; border-bottom: 1px dashed var(--line); }
    .trace-row:last-child { border-bottom: 0; }
    .empty { color: var(--muted); font-size: 13px; padding: 24px; text-align: center; }
    @media (max-width: 900px) { main { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; } .pane + .pane { border-left: 0; border-top: 1px solid var(--line); } }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>${safeName}</h1>
      <span class="slug">${safeSlug} (${safeRole})</span>
      <span id="modePill" class="pill ${meta.mode === "cloud" ? "cloud" : ""}">${initialModeLabel}</span>
      ${hasInitialMiniApp ? `<span id="miniAppPill" class="pill cloud">Mini-App</span>` : ""}
      ${meta.tunnelCount && meta.tunnelCount > 0 ? `<span id="tunnelPill" class="pill ok">Tunnel (${meta.tunnelCount})</span>` : ""}
      <span id="reloadPill" class="pill ok">Live</span>
    </div>
    <div class="controls">
      <input id="modelInput" type="text" placeholder="Model override (optional)" />
      <button id="clearBtn" type="button">Clear</button>
    </div>
  </header>
  <main>
    <section class="pane">
      <div id="messages" class="messages">
        <div class="empty">Send a message to test your local unsaved specialist files. Edit prompts, skills, knowledge, templates, or Mini-App HTML and save — changes hot-reload automatically.</div>
      </div>
      <form id="chatForm" class="composer">
        <textarea id="promptInput" placeholder="Ask your specialist something... (Enter to send, Shift+Enter for newline)"></textarea>
        <button id="sendBtn" class="primary" type="submit">Send</button>
      </form>
    </section>
    <section class="pane">
      <div class="tabs">
        <div class="tab-group">
          <button id="tabMiniApp" class="tab-btn ${hasInitialMiniApp ? "active" : ""}" type="button">${initialMiniAppTitle}</button>
          <button id="tabCanvas" class="tab-btn ${hasInitialMiniApp ? "" : "active"}" type="button">Canvas</button>
          <button id="tabTrace" class="tab-btn" type="button">Trace</button>
        </div>
        <div class="tab-group ${hasInitialMiniApp ? "" : "hidden"}" id="miniAppTools">
          <button id="miniAppLocaleBtn" type="button" title="Toggle window.agenticosCanvas.locale">en</button>
          <button id="reloadMiniAppBtn" type="button">Reload</button>
          <button id="toggleMiniAppSourceBtn" type="button">Source</button>
        </div>
        <div class="tab-group ${hasInitialMiniApp ? "hidden" : ""}" id="canvasTools">
          <button id="toggleSourceBtn" type="button">Source</button>
          <button id="copyBtn" type="button">Copy HTML</button>
        </div>
      </div>
      <div id="reloadBanner" class="banner hidden"></div>
      <div id="miniAppPane" class="panel-body ${hasInitialMiniApp ? "" : "hidden"}">
        <div id="miniAppEmpty" class="empty">No bundled Mini-App declared. Add <code>"miniApp": { "title": "...", "entry": "app/index.html" }</code> in <code>agenticos.specialist.json</code> to preview it live with <code>window.agenticosCanvas</code>.</div>
        <iframe id="miniAppFrame" class="hidden" sandbox="allow-scripts allow-modals allow-downloads" referrerpolicy="no-referrer" title="Mini-App Sandbox Preview"></iframe>
        <pre id="miniAppSource" class="code hidden"></pre>
      </div>
      <div id="canvasPane" class="panel-body ${hasInitialMiniApp ? "hidden" : ""}">
        <div id="warnBanner" class="banner hidden"></div>
        <div id="canvasEmpty" class="empty">No Canvas deliverable yet. When your specialist calls <code>publish_canvas</code>, it renders here in a strict opaque sandbox iframe.</div>
        <iframe id="canvasFrame" class="hidden" sandbox="allow-scripts allow-modals allow-downloads" referrerpolicy="no-referrer" title="Canvas Sandbox Preview"></iframe>
        <pre id="canvasSource" class="code hidden"></pre>
      </div>
      <div id="tracePane" class="panel-body hidden">
        <div id="traceList" class="trace-scroll">
          <div class="empty">Run a turn to inspect model latency, tokens, tool calls, SSRF verdicts, and surfaces.</div>
        </div>
      </div>
    </section>
  </main>
  <script>
    (function () {
      const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline' 'self' 'wasm-unsafe-eval' blob:; worker-src blob:; style-src 'unsafe-inline' 'self'; img-src data: blob: 'self' https:; media-src data: blob: 'self' https:; font-src data: 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";
      const OPTION_A_TOKENS_STYLE = '<style id="agenticos-canvas-tokens">:root{color-scheme:light;--color-paper:#fafafa;--color-paper-2:#f0f0f1;--color-panel:#ffffff;--color-panel-subtle:#f4f4f5;--color-ink:#18181b;--color-ink-soft:#52525b;--color-ink-faint:#71717a;--color-ink-muted:#71717a;--color-line:#e7e7ea;--color-line-strong:#d9d9de;--color-act:#f5b544;--color-act-hover:#e09a2e;--color-act-press:#c9851f;--color-act-ink:#1a1a1a;--color-green:#15b079;--color-green-dark:#0e8a5f;--color-green-soft:#d8f6e8;--color-amber:#b26b00;--color-amber-soft:#fdf2da;--color-red:#df1b41;--color-red-soft:#fce8ec;--paper:var(--color-paper);--surface:var(--color-panel);--ink:var(--color-ink);--muted:var(--color-ink-soft);--line:var(--color-line);--accent:var(--color-act);}</style>';
      const INITIAL_HAS_MINI_APP = ${hasInitialMiniApp ? "true" : "false"};
      const messagesEl = document.getElementById("messages");
      const chatForm = document.getElementById("chatForm");
      const promptInput = document.getElementById("promptInput");
      const modelInput = document.getElementById("modelInput");
      const sendBtn = document.getElementById("sendBtn");
      const clearBtn = document.getElementById("clearBtn");
      const reloadPill = document.getElementById("reloadPill");
      const reloadBanner = document.getElementById("reloadBanner");
      const warnBanner = document.getElementById("warnBanner");
      const miniAppPane = document.getElementById("miniAppPane");
      const miniAppTools = document.getElementById("miniAppTools");
      const miniAppEmpty = document.getElementById("miniAppEmpty");
      const miniAppFrame = document.getElementById("miniAppFrame");
      const miniAppSource = document.getElementById("miniAppSource");
      const miniAppLocaleBtn = document.getElementById("miniAppLocaleBtn");
      const reloadMiniAppBtn = document.getElementById("reloadMiniAppBtn");
      const toggleMiniAppSourceBtn = document.getElementById("toggleMiniAppSourceBtn");
      const canvasEmpty = document.getElementById("canvasEmpty");
      const canvasFrame = document.getElementById("canvasFrame");
      const canvasSource = document.getElementById("canvasSource");
      const canvasPane = document.getElementById("canvasPane");
      const canvasTools = document.getElementById("canvasTools");
      const tracePane = document.getElementById("tracePane");
      const traceList = document.getElementById("traceList");
      const tabMiniApp = document.getElementById("tabMiniApp");
      const tabCanvas = document.getElementById("tabCanvas");
      const tabTrace = document.getElementById("tabTrace");
      const toggleSourceBtn = document.getElementById("toggleSourceBtn");
      const copyBtn = document.getElementById("copyBtn");
      let threadId = "dev-" + Date.now();
      let lastHtml = "";
      let showSource = false;
      let miniAppHtml = "";
      let miniAppMeta = null;
      let showMiniAppSource = false;
      let activeLocale = "en";
      let miniAppNonce = 0;
      let canvasNonce = 0;
      let miniAppToken = "";
      let canvasToken = "";
      let miniAppReady = false;
      let pendingHostMessage = null;
      let turnSeq = 0;
      const devDbState = { rowsByTable: Object.create(null), seq: 0, revision: 1 };

      function devDbError(code, message) {
        const err = new Error(message);
        err.code = code;
        return err;
      }

      function devDbUtf8Bytes(str) {
        return new TextEncoder().encode(String(str)).byteLength;
      }

      function devDbEscapeLike(val) {
        return String(val).replace(/([\\\\%_])/g, "\\\\$1");
      }

      function devDbSchema() {
        const schema = miniAppMeta && miniAppMeta.storageSchema;
        if (!schema) {
          return {
            roleId: ${JSON.stringify(meta.roleId)},
            schemaVersion: 1,
            defaultTable: null,
            revision: devDbState.revision,
            tables: [],
            databaseBytes: devDbUtf8Bytes(JSON.stringify(devDbState.rowsByTable)),
            maxDatabaseBytes: 16 * 1024 * 1024,
          };
        }
        return Object.assign({}, schema, {
          revision: devDbState.revision,
          databaseBytes: devDbUtf8Bytes(JSON.stringify(devDbState.rowsByTable)),
          maxDatabaseBytes: 16 * 1024 * 1024,
        });
      }

      function devDbResolveTable(explicit) {
        const schema = devDbSchema();
        const table = (typeof explicit === "string" && explicit.trim()) ? explicit.trim() : schema.defaultTable;
        if (!table) throw devDbError("unknown_table", "Table name is required.");
        if (schema.tables.length > 0 && !schema.tables.some((t) => t.name === table)) {
          throw devDbError("unknown_table", "Unknown table: " + table);
        }
        if (!devDbState.rowsByTable[table]) devDbState.rowsByTable[table] = [];
        return table;
      }

      function devDbFieldValue(rec, field) {
        if (field === "id") return rec.id;
        if (field === "revision") return rec.revision;
        if (field === "created_at") return rec.createdAt;
        if (field === "updated_at") return rec.updatedAt;
        return rec.values ? rec.values[field] : undefined;
      }

      function devDbFilterRows(table, filters, queryText) {
        const list = (devDbState.rowsByTable[table] || []).slice();
        const activeFilters = Array.isArray(filters) ? filters : [];
        if (activeFilters.length > 32) throw devDbError("invalid_filter", "Too many filters (max 32).");
        for (const f of activeFilters) {
          if (f && (f.op === "contains" || f.op === "prefix")) {
            const pattern = f.op === "contains" ? ("%" + devDbEscapeLike(f.value) + "%") : (devDbEscapeLike(f.value) + "%");
            if (devDbUtf8Bytes(pattern) > 48) {
              throw devDbError("invalid_filter", "Escaped LIKE pattern exceeds 48-byte limit.");
            }
          }
        }
        if (typeof queryText === "string" && queryText.trim()) {
          if (devDbUtf8Bytes("%" + devDbEscapeLike(queryText.trim()) + "%") > 48) {
            throw devDbError("invalid_query", "Escaped search query pattern exceeds 48-byte limit.");
          }
        }
        return list.filter((rec) => {
          for (const f of activeFilters) {
            if (!f || typeof f.field !== "string") continue;
            const v = devDbFieldValue(rec, f.field);
            if (f.op === "eq") { if (v !== f.value) return false; }
            else if (f.op === "contains") { if (typeof v !== "string" || !v.toLowerCase().includes(String(f.value).toLowerCase())) return false; }
            else if (f.op === "prefix") { if (typeof v !== "string" || !v.toLowerCase().startsWith(String(f.value).toLowerCase())) return false; }
            else if (f.op === "gte") { if (v === null || v === undefined || v < f.value) return false; }
            else if (f.op === "lte") { if (v === null || v === undefined || v > f.value) return false; }
            else if (f.op === "in") { if (!Array.isArray(f.value) || !f.value.includes(v)) return false; }
            else if (f.op === "has") { if (!Array.isArray(v) || !v.includes(f.value)) return false; }
          }
          if (typeof queryText === "string" && queryText.trim()) {
            const needle = queryText.trim().toLowerCase();
            const vals = Object.values(rec.values || {});
            const matched = vals.some((val) => typeof val === "string" && val.toLowerCase().includes(needle));
            if (!matched) return false;
          }
          return true;
        });
      }

      function executeDevDbOp(op, req) {
        if (!miniAppMeta || !miniAppMeta.appStorage) {
          throw devDbError("forbidden", "Host database bridge is unavailable (enable capabilities.appStorage and declare storage).");
        }
        const r = req && typeof req === "object" ? req : {};
        if (op === "schema") return devDbSchema();
        if (op === "query") {
          const table = devDbResolveTable(r.table);
          let rows = devDbFilterRows(table, r.filters, r.query);
          const sortField = (r.sort && r.sort.field) || "created_at";
          const dir = r.sort && r.sort.direction === "asc" ? 1 : -1;
          rows.sort((a, b) => {
            const av = devDbFieldValue(a, sortField);
            const bv = devDbFieldValue(b, sortField);
            if (av === bv) return 0;
            if (av === null || av === undefined) return 1;
            if (bv === null || bv === undefined) return -1;
            return av < bv ? -dir : dir;
          });
          const total = rows.length;
          const limit = typeof r.limit === "number" && r.limit >= 1 ? Math.min(100, Math.floor(r.limit)) : 25;
          const offset = typeof r.cursor === "string" && /^\\d+$/.test(r.cursor) ? Number(r.cursor) : 0;
          const page = rows.slice(offset, offset + limit);
          const nextCursor = offset + limit < total ? String(offset + limit) : null;
          return { table, records: page, total, nextCursor };
        }
        if (op === "aggregate") {
          const table = devDbResolveTable(r.table);
          const rows = devDbFilterRows(table, r.filters, r.query);
          const groupBy = Array.isArray(r.groupBy) ? r.groupBy.slice(0, 2) : [];
          const sums = Array.isArray(r.sums) ? r.sums.slice(0, 16) : [];
          const buckets = new Map();
          for (const rec of rows) {
            const keyObj = {};
            for (const g of groupBy) keyObj[g] = devDbFieldValue(rec, g) ?? null;
            const k = JSON.stringify(keyObj);
            let entry = buckets.get(k);
            if (!entry) {
              const initSums = {};
              for (const s of sums) initSums[s] = 0;
              entry = { key: keyObj, count: 0, sums: initSums };
              buckets.set(k, entry);
            }
            entry.count += 1;
            for (const s of sums) {
              const n = devDbFieldValue(rec, s);
              if (typeof n === "number" && Number.isFinite(n)) entry.sums[s] += n;
            }
          }
          return { table, groups: [...buckets.values()], truncated: false };
        }
        if (op === "get") {
          const table = devDbResolveTable(r.table);
          const found = (devDbState.rowsByTable[table] || []).find((x) => x.id === r.id) || null;
          return { table, record: found };
        }
        if (op === "create") {
          const table = devDbResolveTable(r.table);
          const now = Date.now();
          const id = (typeof r.id === "string" && r.id.trim()) ? r.id.trim() : ("dev_rec_" + (++devDbState.seq));
          const list = devDbState.rowsByTable[table];
          if (list.some((x) => x.id === id)) throw devDbError("record_exists", "Record already exists: " + id);
          const rec = { id, revision: 1, createdAt: now, updatedAt: now, values: Object.assign({}, r.data || r.values || {}) };
          list.push(rec);
          devDbState.revision += 1;
          return { table, record: rec };
        }
        if (op === "update") {
          const table = devDbResolveTable(r.table);
          const list = devDbState.rowsByTable[table];
          const idx = list.findIndex((x) => x.id === r.id);
          if (idx === -1) throw devDbError("record_not_found", "Record not found: " + r.id);
          const cur = list[idx];
          if (r.expectedRevision !== undefined && cur.revision !== r.expectedRevision) {
            throw devDbError("revision_conflict", "Expected revision " + r.expectedRevision + " but found " + cur.revision);
          }
          const updated = {
            id: cur.id,
            revision: cur.revision + 1,
            createdAt: cur.createdAt,
            updatedAt: Date.now(),
            values: Object.assign({}, cur.values, r.data || r.values || {}),
          };
          list[idx] = updated;
          devDbState.revision += 1;
          return { table, record: updated };
        }
        if (op === "delete") {
          const table = devDbResolveTable(r.table);
          const list = devDbState.rowsByTable[table];
          const idx = list.findIndex((x) => x.id === r.id);
          if (idx === -1) throw devDbError("record_not_found", "Record not found: " + r.id);
          const cur = list[idx];
          if (r.expectedRevision !== undefined && cur.revision !== r.expectedRevision) {
            throw devDbError("revision_conflict", "Expected revision " + r.expectedRevision + " but found " + cur.revision);
          }
          list.splice(idx, 1);
          devDbState.revision += 1;
          return { table, record: cur };
        }
        if (op === "batch") {
          const ops = Array.isArray(r.operations) ? r.operations : [];
          const backup = JSON.parse(JSON.stringify(devDbState.rowsByTable));
          const backupRev = devDbState.revision;
          try {
            const results = ops.map((item) => {
              const out = executeDevDbOp(item.op, item);
              return Object.assign({ op: item.op }, out);
            });
            return { results };
          } catch (err) {
            devDbState.rowsByTable = Object.assign(Object.create(null), backup);
            devDbState.revision = backupRev;
            throw err;
          }
        }
        if (op === "snapshot") {
          const schema = devDbSchema();
          return {
            version: "app-storage-snapshot/v1",
            schemaVersion: schema.schemaVersion,
            defaultTable: schema.defaultTable,
            tables: schema.tables,
            rows: JSON.parse(JSON.stringify(devDbState.rowsByTable)),
          };
        }
        if (op === "reset") {
          const schema = devDbSchema();
          const cleared = Object.keys(devDbState.rowsByTable);
          devDbState.rowsByTable = Object.create(null);
          devDbState.revision += 1;
          return { reset: true, tablesCleared: cleared, schemaVersion: schema.schemaVersion };
        }
        throw devDbError("unknown_operation", "Unknown database operation: " + String(op));
      }

      function buildSandboxBridgeScript(token, locale, assets, artifactMeta) {
        const safeToken = JSON.stringify(String(token || ""));
        const safeLocale = JSON.stringify(locale === "zh-HK" ? "zh-HK" : "en");
        const safeAssets = JSON.stringify(assets && typeof assets === "object" ? assets : {});
        const safeArtifact = JSON.stringify(
          artifactMeta && typeof artifactMeta === "object"
            ? artifactMeta
            : { id: "dev_artifact", version: 1, inline: false, canDraft: true },
        );
        const closeTag = "</" + "script>";
        return "<script>(function(){"
          + "var token=" + safeToken + ";"
          + "var activeLocale=" + safeLocale + ";"
          + "var activeAssets=Object.freeze(" + safeAssets + ");"
          + "var activeArtifact=Object.freeze(" + safeArtifact + ");"
          + "var hostListeners=[];"
          + "var pendingHostMessages=[];"
          + "var reqSeq=0;"
          + "var pendingStorage=Object.create(null);"
          + "var pendingDb=Object.create(null);"
          + "var pendingFn=Object.create(null);"
          + "var pendingAsset=Object.create(null);"
          + "var pendingMedia=Object.create(null);"
          + "var pendingMcp=Object.create(null);"
          + "var pendingQr=Object.create(null);"
          + "var pendingCopy=Object.create(null);"
          + "function sendAction(action,actionPayload,label){"
          + "if(typeof action!=='string')return;"
          + "var cleanAction=action.trim();"
          + "if(!/^[a-zA-Z0-9_.:-]{1,80}$/.test(cleanAction))return;"
          + "var cleanLabel=typeof label==='string'?label.trim().slice(0,140):undefined;"
          + "var safePayload=undefined;"
          + "if(actionPayload&&typeof actionPayload==='object'&&!Array.isArray(actionPayload)){"
          + "try{if(JSON.stringify(actionPayload).length<=16384){safePayload=actionPayload;}}catch(e){}"
          + "}"
          + "if(window.parent&&window.parent!==window){"
          + "var msg={type:'agenticos:canvas-action',token:token,action:cleanAction};"
          + "if(cleanLabel)msg.label=cleanLabel;"
          + "if(safePayload)msg.payload=safePayload;"
          + "window.parent.postMessage(msg,'*');"
          + "}"
          + "}"
          + "function reportResult(result){"
          + "if(window.parent&&window.parent!==window){"
          + "window.parent.postMessage({type:'agenticos:canvas-result',token:token,result:result},'*');"
          + "}"
          + "}"
          + "function copyText(text){"
          + "if(typeof text!=='string'||!text.length||text.length>200000)return Promise.resolve(false);"
          + "return new Promise(function(resolve){"
          + "var reqId='cp_'+(++reqSeq);"
          + "pendingCopy[reqId]=resolve;"
          + "window.parent.postMessage({type:'agenticos:canvas-copy',token:token,requestId:reqId,text:text},'*');"
          + "});"
          + "}"
          + "function renderMedia(input){"
          + "return new Promise(function(resolve,reject){"
          + "if(!window.parent||window.parent===window){reject(new Error('Host media bridge is unavailable.'));return;}"
          + "var reqId='md_'+(++reqSeq);"
          + "pendingMedia[reqId]={resolve:resolve,reject:reject};"
          + "window.parent.postMessage({type:'agenticos:canvas-media',token:token,requestId:reqId,input:input},'*');"
          + "});"
          + "}"
          + "function sendStorage(op,key,value){"
          + "return new Promise(function(resolve,reject){"
          + "if(typeof key!=='string'||!/^[a-zA-Z0-9_.:-]{1,128}$/.test(key.trim())){reject(new Error('Invalid storage key.'));return;}"
          + "var reqId='st_'+(++reqSeq);"
          + "pendingStorage[reqId]={resolve:resolve,reject:reject,op:op};"
          + "var msg={type:'agenticos:canvas-storage',token:token,requestId:reqId,op:op,key:key.trim()};"
          + "if(op==='set')msg.value=value===undefined?null:value;"
          + "window.parent.postMessage(msg,'*');"
          + "});"
          + "}"
          + "var storageApi=Object.freeze({get:function(k){return sendStorage('get',k);},set:function(k,v){return sendStorage('set',k,v);},delete:function(k){return sendStorage('delete',k);}});"
          + "var devArtifacts=[];var devArtifactSeq=1;"
          + "var artifactsApi=Object.freeze({"
          + "list:function(p){var out=devArtifacts.slice();if(p&&p.kind)out=out.filter(function(r){return r.kind===p.kind;});if(p&&p.status)out=out.filter(function(r){return r.status===p.status;});var rawQ=p&&(p.query||p.q);if(rawQ){var q=String(rawQ).toLowerCase();out=out.filter(function(r){return (r.title+' '+r.summary).toLowerCase().indexOf(q)!==-1;});}return Promise.resolve(out);},"
          + "get:function(id){var r=devArtifacts.find(function(x){return x.id===id;});return r?Promise.resolve(r):Promise.reject(new Error('Not found'));},"
          + "create:function(inp){var now=Date.now();var rec={id:'dev_art_'+(devArtifactSeq++),roleId:'dev',kind:(inp&&inp.kind)||'record',title:(inp&&inp.title)||'Untitled',summary:(inp&&inp.summary)||'',status:(inp&&inp.status)||'draft',data:(inp&&inp.data)||{},version:1,createdAt:now,updatedAt:now};devArtifacts.unshift(rec);return Promise.resolve(rec);},"
          + "patch:function(id,patch){var r=devArtifacts.find(function(x){return x.id===id;});if(!r)return Promise.reject(new Error('Not found'));if(patch&&patch.title)r.title=patch.title;if(patch&&patch.summary!==undefined)r.summary=patch.summary;if(patch&&patch.status)r.status=patch.status;if(patch&&patch.data)r.data=Object.assign({},r.data,patch.data);r.version+=1;r.updatedAt=Date.now();return Promise.resolve(r);},"
          + "delete:function(id){var i=devArtifacts.findIndex(function(x){return x.id===id;});if(i===-1)return Promise.resolve({deleted:false,id:id});devArtifacts.splice(i,1);return Promise.resolve({deleted:true,id:id});}"
          + "});"
          + "function sendDb(op,req){"
          + "return new Promise(function(resolve,reject){"
          + "var reqId='db_'+(++reqSeq);"
          + "pendingDb[reqId]={resolve:resolve,reject:reject};"
          + "var msg={type:'agenticos:canvas-db',token:token,requestId:reqId,op:op};"
          + "if(req!==undefined)msg.req=req;"
          + "window.parent.postMessage(msg,'*');"
          + "});"
          + "}"
          + "var dbApi=Object.freeze({"
          + "schema:function(){return sendDb('schema');},"
          + "query:function(r,o){return sendDb('query',typeof r==='string'?Object.assign({table:r},o&&typeof o==='object'?o:{}):(r&&typeof r==='object'?r:{}));},"
          + "aggregate:function(r,o){return sendDb('aggregate',typeof r==='string'?Object.assign({table:r},o&&typeof o==='object'?o:{}):(r&&typeof r==='object'?r:{}));},"
          + "get:function(r,id){return sendDb('get',typeof r==='string'?{table:r,id:id}:r);},"
          + "create:function(r,d){return sendDb('create',typeof r==='string'?{table:r,data:d}:r);},"
          + "update:function(r,id,d,rev){return sendDb('update',typeof r==='string'?Object.assign({table:r,id:id,data:d},rev!==undefined?{expectedRevision:rev}:{}):r);},"
          + "delete:function(r,id,rev){return sendDb('delete',typeof r==='string'?Object.assign({table:r,id:id},rev!==undefined?{expectedRevision:rev}:{}):r);},"
          + "batch:function(r){return sendDb('batch',Array.isArray(r)?{operations:r}:r);},"
          + "snapshot:function(){return sendDb('snapshot');},"
          + "reset:function(){return sendDb('reset');}"
          + "});"
          + "function callFunction(name,args){"
          + "return new Promise(function(resolve,reject){"
          + "if(typeof name!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(name.trim())){reject(new Error('Invalid function name.'));return;}"
          + "var reqId='fn_'+(++reqSeq);"
          + "pendingFn[reqId]={resolve:resolve,reject:reject};"
          + "window.parent.postMessage({type:'agenticos:canvas-call-function',token:token,requestId:reqId,name:name.trim(),args:args&&typeof args==='object'&&!Array.isArray(args)?args:{}},'*');"
          + "});"
          + "}"
          + "function fetchAsset(name){"
          + "return new Promise(function(resolve,reject){"
          + "if(typeof name!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(name.trim())||name.indexOf('..')!==-1){reject(new Error('Invalid asset name.'));return;}"
          + "var clean=name.trim();"
          + "if(!Object.prototype.hasOwnProperty.call(activeAssets,clean)){reject(new Error('Asset not declared on this Mini-App.'));return;}"
          + "var reqId='as_'+(++reqSeq);"
          + "pendingAsset[reqId]={resolve:resolve,reject:reject};"
          + "window.parent.postMessage({type:'agenticos:canvas-fetch-asset',token:token,requestId:reqId,name:clean},'*');"
          + "});"
          + "}"
          + "function callMcp(toolOrReq,args,opts){"
          + "return new Promise(function(resolve,reject){"
          + "if(!window.parent||window.parent===window){reject(new Error('Host MCP bridge is unavailable.'));return;}"
          + "var reqObj=typeof toolOrReq==='string'?{tool:toolOrReq,arguments:args,idempotencyKey:opts&&opts.idempotencyKey}:(toolOrReq&&typeof toolOrReq==='object'&&!Array.isArray(toolOrReq)?toolOrReq:null);"
          + "if(!reqObj||typeof reqObj.tool!=='string'||!/^[a-zA-Z0-9._:-]{1,80}$/.test(reqObj.tool.trim())){reject(new Error('Invalid MCP tool name.'));return;}"
          + "var reqId='mc_'+(++reqSeq);"
          + "pendingMcp[reqId]={resolve:resolve,reject:reject};"
          + "var msg={type:'agenticos:canvas-mcp',token:token,requestId:reqId,tool:reqObj.tool.trim()};"
          + "if(reqObj.arguments&&typeof reqObj.arguments==='object'&&!Array.isArray(reqObj.arguments))msg.arguments=reqObj.arguments;"
          + "if(typeof reqObj.idempotencyKey==='string'&&reqObj.idempotencyKey.trim())msg.idempotencyKey=reqObj.idempotencyKey.trim().slice(0,128);"
          + "window.parent.postMessage(msg,'*');"
          + "});"
          + "}"
          + "var mcpApi=Object.freeze({call:callMcp});"
          + "function scanQr(opts){"
          + "return new Promise(function(resolve,reject){"
          + "if(!window.parent||window.parent===window){reject(new Error('Host QR scanner bridge is unavailable.'));return;}"
          + "var reqId='qr_'+(++reqSeq);"
          + "pendingQr[reqId]={resolve:resolve,reject:reject};"
          + "var msg={type:'agenticos:canvas-qr',token:token,requestId:reqId};"
          + "if(opts&&typeof opts==='object'&&!Array.isArray(opts))msg.req=opts;"
          + "window.parent.postMessage(msg,'*');"
          + "});"
          + "}"
          + "function onHostMessage(fn){"
          + "if(typeof fn!=='function')return function(){};"
          + "hostListeners.push(fn);"
          + "if(pendingHostMessages.length>0){"
          + "var queued=pendingHostMessages.splice(0,pendingHostMessages.length);"
          + "for(var i=0;i<queued.length;i++){try{fn(queued[i]);}catch(e){}}"
          + "}"
          + "return function(){var idx=hostListeners.indexOf(fn);if(idx!==-1)hostListeners.splice(idx,1);};"
          + "}"
          + "window.agenticosCanvas={sendAction:sendAction,copyText:copyText,reportResult:reportResult,renderMedia:renderMedia,onHostMessage:onHostMessage,locale:activeLocale,artifact:activeArtifact,assets:activeAssets,fetchAsset:fetchAsset,storage:storageApi,artifacts:artifactsApi,db:dbApi,mcp:mcpApi,scanQr:scanQr,callFunction:callFunction};"
          + "window.addEventListener('message',function(event){"
          + "if(event.source!==window.parent)return;"
          + "var payload=event.data;"
          + "if(!payload||payload.token!==token)return;"
          + "if(payload.type==='agenticos:canvas-print'){try{window.print();}catch(e){}return;}"
          + "if(payload.type==='agenticos:canvas-storage-result'&&pendingStorage[payload.requestId]){"
          + "var p=pendingStorage[payload.requestId];delete pendingStorage[payload.requestId];"
          + "if(payload.ok)p.resolve(p.op==='get'?(payload.value===undefined?null:payload.value):undefined);else p.reject(new Error(payload.error||'Storage failed'));return;}"
          + "if(payload.type==='agenticos:canvas-db-result'&&pendingDb[payload.requestId]){"
          + "var pd=pendingDb[payload.requestId];delete pendingDb[payload.requestId];"
          + "if(payload.ok)pd.resolve(payload.value===undefined?null:payload.value);else{var de=new Error(payload.error||'Database operation failed');if(typeof payload.code==='string'&&payload.code)de.code=payload.code;pd.reject(de);}return;}"
          + "if(payload.type==='agenticos:canvas-call-function-result'&&pendingFn[payload.requestId]){"
          + "var pf=pendingFn[payload.requestId];delete pendingFn[payload.requestId];"
          + "if(payload.ok)pf.resolve(payload.value===undefined?null:payload.value);else pf.reject(new Error(payload.error||'Function failed'));return;}"
          + "if(payload.type==='agenticos:canvas-fetch-asset-result'&&pendingAsset[payload.requestId]){"
          + "var pa=pendingAsset[payload.requestId];delete pendingAsset[payload.requestId];"
          + "if(payload.ok&&payload.buffer instanceof ArrayBuffer)pa.resolve(payload.buffer);else pa.reject(new Error(payload.error||'Asset fetch failed'));return;}"
          + "if(payload.type==='agenticos:canvas-media-result'&&pendingMedia[payload.requestId]){"
          + "var pm=pendingMedia[payload.requestId];delete pendingMedia[payload.requestId];"
          + "if(payload.ok)pm.resolve(payload.value);else pm.reject(new Error(payload.error||'Media request failed'));return;}"
          + "if(payload.type==='agenticos:canvas-mcp-result'&&pendingMcp[payload.requestId]){"
          + "var pmc=pendingMcp[payload.requestId];delete pendingMcp[payload.requestId];"
          + "if(payload.ok)pmc.resolve(payload.value===undefined?null:payload.value);else{var me=new Error(payload.error||'MCP call failed');if(typeof payload.code==='string'&&payload.code)me.code=payload.code;pmc.reject(me);}return;}"
          + "if(payload.type==='agenticos:canvas-qr-result'&&pendingQr[payload.requestId]){"
          + "var pqr=pendingQr[payload.requestId];delete pendingQr[payload.requestId];"
          + "if(payload.ok)pqr.resolve(payload.value===undefined?null:payload.value);else{var qe=new Error(payload.error||'QR scan failed');if(typeof payload.code==='string'&&payload.code)qe.code=payload.code;pqr.reject(qe);}return;}"
          + "if(payload.type==='agenticos:canvas-copy-result'&&pendingCopy[payload.requestId]){"
          + "var pc=pendingCopy[payload.requestId];delete pendingCopy[payload.requestId];pc(payload.ok===true);return;}"
          + "if(payload.type==='agenticos:host-message'){"
          + "var m=payload.message;"
          + "if(!m||typeof m!=='object'||Array.isArray(m))return;"
          + "if(hostListeners.length>0){for(var i=0;i<hostListeners.length;i++){try{hostListeners[i](m);}catch(e){}}}"
          + "else if(pendingHostMessages.length<5){pendingHostMessages.push(m);}"
          + "}"
          + "});"
          + "document.addEventListener('click',function(ev){"
          + "var target=ev.target;"
          + "if(!target||typeof target.closest!=='function')return;"
          + "var trigger=target.closest('[data-canvas-action]');"
          + "if(!trigger)return;"
          + "var action=trigger.getAttribute('data-canvas-action');"
          + "if(!action)return;"
          + "ev.preventDefault();"
          + "var label=trigger.getAttribute('data-canvas-label')||(trigger.textContent||'').trim().slice(0,120);"
          + "var rawPayload=trigger.getAttribute('data-canvas-payload');"
          + "var parsedPayload=undefined;"
          + "if(rawPayload){try{parsedPayload=JSON.parse(rawPayload);}catch(e){}}"
          + "sendAction(action,parsedPayload,label);"
          + "});"
          + "if(document.documentElement&&!document.documentElement.lang){document.documentElement.lang=activeLocale;}"
          + "window.addEventListener('DOMContentLoaded',function(){"
          + "if(window.parent&&window.parent!==window){window.parent.postMessage({type:'agenticos:canvas-ready',token:token},'*');}"
          + "});"
          + "})();" + closeTag;
      }

      function injectCspAndBridge(html, token, locale, assets, artifactMeta) {
        const meta = '<meta http-equiv="Content-Security-Policy" content="' + SANDBOX_CSP + '" />';
        const bridge = buildSandboxBridgeScript(token, locale, assets, artifactMeta);
        const cleaned = String(html || "").replace(/<meta[^>]*http-equiv=["']?content-security-policy["']?[^>]*>/gi, "");
        if (/<head[^>]*>/i.test(cleaned)) {
          return cleaned.replace(/<head[^>]*>/i, (m) => m + meta + OPTION_A_TOKENS_STYLE + bridge);
        }
        return "<!doctype html><html><head><meta charset=\\"utf-8\\" />" + meta + OPTION_A_TOKENS_STYLE + bridge + "</head><body>" + cleaned + "</body></html>";
      }

      function resolveMiniAppAction(ev) {
        const payload = ev && ev.payload && typeof ev.payload === "object" ? ev.payload : null;
        const mode = payload && payload.mode === "prefill" ? "prefill" : "submit";
        const explicitPrompt = payload && typeof payload.prompt === "string" ? payload.prompt.trim() : "";
        if (explicitPrompt) return { mode, promptText: explicitPrompt };
        let compactPayload = "";
        if (payload) {
          const rest = {};
          for (const k of Object.keys(payload)) {
            if (k !== "mode") rest[k] = payload[k];
          }
          if (Object.keys(rest).length > 0) {
            try {
              const serialized = JSON.stringify(rest);
              if (serialized.length <= 2000) {
                compactPayload = "\\n\\n\`\`\`json\\n" + serialized + "\\n\`\`\`";
              }
            } catch {}
          }
        }
        return { mode, promptText: String(ev.label || ev.action) + compactPayload };
      }

      function postHostMessageToMiniApp(text, source, messageId) {
        const msg = {
          kind: "assistant_reply",
          text: String(text || "").slice(0, 32768),
          messageId: messageId || ("dev_msg_" + (++turnSeq)),
          source: source === "manual" ? "manual" : "auto",
        };
        if (!miniAppHtml || !miniAppToken) return;
        if (!miniAppReady || !miniAppFrame.contentWindow) {
          pendingHostMessage = msg;
          return;
        }
        pendingHostMessage = null;
        miniAppFrame.contentWindow.postMessage(
          { type: "agenticos:host-message", token: miniAppToken, message: msg },
          "*",
        );
      }

      function renderMiniAppFrame() {
        if (!miniAppHtml) {
          miniAppEmpty.classList.remove("hidden");
          miniAppFrame.classList.add("hidden");
          miniAppSource.classList.add("hidden");
          return;
        }
        miniAppEmpty.classList.add("hidden");
        miniAppSource.textContent = miniAppHtml;
        miniAppReady = false;
        miniAppToken = "miniapp-" + (++miniAppNonce) + "-" + Date.now();
        const resolvedAssets = {};
        if (miniAppMeta && miniAppMeta.assets && typeof miniAppMeta.assets === "object") {
          for (const [k, v] of Object.entries(miniAppMeta.assets)) {
            resolvedAssets[k] = typeof v === "string" && v.startsWith("/") ? (window.location.origin + v) : v;
          }
        }
        miniAppFrame.srcdoc = injectCspAndBridge(miniAppHtml, miniAppToken, activeLocale, resolvedAssets, {
          id: "mini_app_" + ${JSON.stringify(meta.slug)},
          version: 1,
          inline: false,
          canDraft: true,
        });
        miniAppFrame.classList.toggle("hidden", showMiniAppSource);
        miniAppSource.classList.toggle("hidden", !showMiniAppSource);
      }

      async function refreshMiniApp() {
        try {
          const res = await fetch("/mini-app");
          if (!res.ok) return;
          const data = await res.json();
          if (data && data.available && data.miniApp && typeof data.miniApp.html === "string") {
            miniAppMeta = data.miniApp;
            miniAppHtml = data.miniApp.html;
            const title = activeLocale === "zh-HK" && data.miniApp.titleZh ? data.miniApp.titleZh : data.miniApp.title;
            tabMiniApp.textContent = title || "Mini-App";
            renderMiniAppFrame();
          } else {
            miniAppMeta = null;
            miniAppHtml = "";
            tabMiniApp.textContent = "Mini-App";
            renderMiniAppFrame();
          }
        } catch {}
      }

      function setTab(which) {
        const isMiniApp = which === "miniapp";
        const isCanvas = which === "canvas";
        const isTrace = which === "trace";
        tabMiniApp.classList.toggle("active", isMiniApp);
        tabCanvas.classList.toggle("active", isCanvas);
        tabTrace.classList.toggle("active", isTrace);
        miniAppPane.classList.toggle("hidden", !isMiniApp);
        miniAppTools.classList.toggle("hidden", !isMiniApp);
        canvasPane.classList.toggle("hidden", !isCanvas);
        canvasTools.classList.toggle("hidden", !isCanvas);
        tracePane.classList.toggle("hidden", !isTrace);
        if (isTrace) void refreshTrace();
      }
      tabMiniApp.addEventListener("click", () => setTab("miniapp"));
      tabCanvas.addEventListener("click", () => setTab("canvas"));
      tabTrace.addEventListener("click", () => setTab("trace"));

      reloadMiniAppBtn.addEventListener("click", () => {
        void refreshMiniApp();
      });

      miniAppLocaleBtn.addEventListener("click", () => {
        activeLocale = activeLocale === "en" ? "zh-HK" : "en";
        miniAppLocaleBtn.textContent = activeLocale;
        if (miniAppMeta) {
          tabMiniApp.textContent = (activeLocale === "zh-HK" && miniAppMeta.titleZh) ? miniAppMeta.titleZh : (miniAppMeta.title || "Mini-App");
        }
        renderMiniAppFrame();
      });

      toggleMiniAppSourceBtn.addEventListener("click", () => {
        showMiniAppSource = !showMiniAppSource;
        toggleMiniAppSourceBtn.textContent = showMiniAppSource ? "Preview" : "Source";
        if (!miniAppHtml) return;
        miniAppFrame.classList.toggle("hidden", showMiniAppSource);
        miniAppSource.classList.toggle("hidden", !showMiniAppSource);
      });

      toggleSourceBtn.addEventListener("click", () => {
        showSource = !showSource;
        toggleSourceBtn.textContent = showSource ? "Preview" : "Source";
        if (!lastHtml) return;
        canvasFrame.classList.toggle("hidden", showSource);
        canvasSource.classList.toggle("hidden", !showSource);
      });

      copyBtn.addEventListener("click", async () => {
        if (!lastHtml) return;
        await navigator.clipboard.writeText(lastHtml);
        copyBtn.textContent = "Copied";
        setTimeout(() => { copyBtn.textContent = "Copy HTML"; }, 1200);
      });

      clearBtn.addEventListener("click", () => {
        threadId = "dev-" + Date.now();
        messagesEl.innerHTML = '<div class="empty">Started a new local dev thread.</div>';
        lastHtml = "";
        canvasEmpty.classList.remove("hidden");
        canvasFrame.classList.add("hidden");
        canvasSource.classList.add("hidden");
        warnBanner.classList.add("hidden");
      });

      function appendMessage(role, text, metaText, surfaces, messageId) {
        const empty = messagesEl.querySelector(".empty");
        if (empty) empty.remove();
        const div = document.createElement("div");
        div.className = "msg " + role;
        const textNode = document.createElement("div");
        textNode.textContent = text || "(empty reply)";
        div.appendChild(textNode);
        if (Array.isArray(surfaces) && surfaces.length > 0) {
          for (const s of surfaces) {
            const card = document.createElement("div");
            card.className = "surface-card";
            const st = document.createElement("strong");
            st.textContent = String(s.kind || "surface") + (s.title ? " · " + s.title : "");
            const body = document.createElement("div");
            body.textContent = String(s.fallbackText || JSON.stringify(s)).slice(0, 320);
            card.appendChild(st);
            card.appendChild(body);
            div.appendChild(card);
          }
        }
        if (metaText || (role === "assistant" && miniAppHtml)) {
          const m = document.createElement("div");
          m.className = "meta";
          const span = document.createElement("span");
          span.textContent = metaText || "";
          m.appendChild(span);
          if (role === "assistant" && miniAppHtml) {
            const sendToAppBtn = document.createElement("button");
            sendToAppBtn.type = "button";
            sendToAppBtn.className = "msg-action-btn";
            sendToAppBtn.textContent = "Send to Mini-App";
            sendToAppBtn.addEventListener("click", () => {
              setTab("miniapp");
              postHostMessageToMiniApp(text || "", "manual", messageId);
            });
            m.appendChild(sendToAppBtn);
          }
          div.appendChild(m);
        }
        messagesEl.appendChild(div);
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }

      async function refreshTrace() {
        try {
          const res = await fetch("/trace");
          const data = await res.json();
          const traces = Array.isArray(data.traces) ? data.traces.slice().reverse() : [];
          if (traces.length === 0) return;
          traceList.innerHTML = "";
          for (const tr of traces) {
            const card = document.createElement("div");
            card.className = "trace-card";
            const hdr = document.createElement("div");
            hdr.className = "trace-row";
            hdr.innerHTML = "<strong>" + String(tr.mode || "offline").toUpperCase() + " · " + String(tr.modelLabel || "stub") + "</strong><span>" + (tr.tokensUsed || 0) + " tok · " + (tr.latencyMs || 0) + "ms</span>";
            card.appendChild(hdr);
            const promptRow = document.createElement("div");
            promptRow.className = "trace-row";
            promptRow.textContent = "Prompt: " + String(tr.prompt || "").slice(0, 140);
            card.appendChild(promptRow);
            if (Array.isArray(tr.toolsCalled) && tr.toolsCalled.length > 0) {
              for (const tc of tr.toolsCalled) {
                const row = document.createElement("div");
                row.className = "trace-row";
                row.textContent = (tc.ok ? "[OK] " : "[ERR] ") + tc.name + " (" + tc.latencyMs + "ms)" + (tc.summary ? " — " + tc.summary : "");
                card.appendChild(row);
              }
            }
            if (Array.isArray(tr.canvasSandboxWarnings) && tr.canvasSandboxWarnings.length > 0) {
              const warn = document.createElement("div");
              warn.className = "trace-row";
              warn.style.color = "var(--warn-ink)";
              warn.textContent = "Sandbox: " + tr.canvasSandboxWarnings.join("; ");
              card.appendChild(warn);
            }
            if (tr.error) {
              const err = document.createElement("div");
              err.className = "trace-row";
              err.style.color = "var(--err)";
              err.textContent = "Error: " + tr.error;
              card.appendChild(err);
            }
            traceList.appendChild(card);
          }
        } catch {}
      }

      async function sendPromptMessage(rawMessage) {
        const message = String(rawMessage || "").trim();
        if (!message) return;
        sendBtn.disabled = true;
        appendMessage("user", message);
        try {
          const payload = { message, threadId };
          const model = modelInput.value.trim();
          if (model) payload.model = model;
          const res = await fetch("/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (!res.ok) {
            appendMessage("error", data.error || ("HTTP " + res.status));
            return;
          }
          const parts = [data.mode || "offline"];
          if (data.modelLabel) parts.push(data.modelLabel);
          if (typeof data.tokensUsed === "number") parts.push(data.tokensUsed + " tok");
          else if (typeof data.estimatedTokens === "number") parts.push("~" + data.estimatedTokens + " tok");
          if (typeof data.latencyMs === "number") parts.push(data.latencyMs + "ms");
          if (Array.isArray(data.toolsCalled) && data.toolsCalled.length > 0) {
            parts.push(data.toolsCalled.length + " tool(s)");
          }
          const messageId = "dev_msg_" + (++turnSeq);
          appendMessage("assistant", data.reply || "", parts.join(" · "), data.surfacePayloads, messageId);
          if (miniAppHtml && data.reply) {
            postHostMessageToMiniApp(data.reply, "auto", messageId);
          }

          if (data.artifact && typeof data.artifact.html === "string" && data.artifact.html.trim()) {
            lastHtml = data.artifact.html;
            canvasEmpty.classList.add("hidden");
            canvasSource.textContent = lastHtml;
            canvasToken = "canvas-" + (++canvasNonce) + "-" + Date.now();
            canvasFrame.srcdoc = injectCspAndBridge(lastHtml, canvasToken, activeLocale, undefined, {
              id: typeof data.artifact.id === "string" && data.artifact.id ? data.artifact.id : ("dev_canvas_" + canvasNonce),
              version: typeof data.artifact.version === "number" && data.artifact.version > 0 ? data.artifact.version : 1,
              inline: false,
              canDraft: true,
            });
            canvasFrame.classList.toggle("hidden", showSource);
            canvasSource.classList.toggle("hidden", !showSource);
            if (Array.isArray(data.canvasSandboxWarnings) && data.canvasSandboxWarnings.length > 0) {
              warnBanner.textContent = data.canvasSandboxWarnings.join(" ");
              warnBanner.classList.remove("hidden");
            } else {
              warnBanner.classList.add("hidden");
            }
          }
          void refreshTrace();
        } catch (err) {
          appendMessage("error", err && err.message ? err.message : String(err));
        } finally {
          sendBtn.disabled = false;
          promptInput.focus();
        }
      }

      window.addEventListener("message", (event) => {
        const data = event.data;
        if (!data || typeof data !== "object") return;
        const fromMiniApp = Boolean(miniAppFrame.contentWindow && event.source === miniAppFrame.contentWindow && data.token === miniAppToken);
        const fromCanvas = Boolean(canvasFrame.contentWindow && event.source === canvasFrame.contentWindow && data.token === canvasToken);
        if (!fromMiniApp && !fromCanvas) return;

        if (fromMiniApp && data.type === "agenticos:canvas-ready") {
          miniAppReady = true;
          if (pendingHostMessage) {
            const queued = pendingHostMessage;
            pendingHostMessage = null;
            miniAppFrame.contentWindow.postMessage(
              { type: "agenticos:host-message", token: miniAppToken, message: queued },
              "*",
            );
          }
          return;
        }

        if (data.type === "agenticos:canvas-storage" && typeof data.requestId === "string" && typeof data.key === "string") {
          const storagePrefix = "agenticos.dev.storage." + ${JSON.stringify(meta.slug)} + "." + threadId + ".";
          const replyTarget = fromMiniApp ? miniAppFrame.contentWindow : canvasFrame.contentWindow;
          const replyToken = fromMiniApp ? miniAppToken : canvasToken;
          try {
            if (data.op === "get") {
              const rawVal = window.localStorage.getItem(storagePrefix + data.key);
              replyTarget.postMessage({ type: "agenticos:canvas-storage-result", token: replyToken, requestId: data.requestId, ok: true, value: rawVal === null ? null : JSON.parse(rawVal) }, "*");
            } else if (data.op === "set") {
              window.localStorage.setItem(storagePrefix + data.key, JSON.stringify(data.value === undefined ? null : data.value));
              replyTarget.postMessage({ type: "agenticos:canvas-storage-result", token: replyToken, requestId: data.requestId, ok: true }, "*");
            } else if (data.op === "delete") {
              window.localStorage.removeItem(storagePrefix + data.key);
              replyTarget.postMessage({ type: "agenticos:canvas-storage-result", token: replyToken, requestId: data.requestId, ok: true }, "*");
            }
          } catch (err) {
            replyTarget.postMessage({ type: "agenticos:canvas-storage-result", token: replyToken, requestId: data.requestId, ok: false, error: err && err.message ? err.message : "Storage error" }, "*");
          }
          return;
        }

        if (data.type === "agenticos:canvas-db" && typeof data.requestId === "string" && typeof data.op === "string") {
          const replyTarget = fromMiniApp ? miniAppFrame.contentWindow : canvasFrame.contentWindow;
          const replyToken = fromMiniApp ? miniAppToken : canvasToken;
          try {
            const value = executeDevDbOp(data.op, data.req);
            replyTarget.postMessage({ type: "agenticos:canvas-db-result", token: replyToken, requestId: data.requestId, ok: true, value }, "*");
          } catch (err) {
            replyTarget.postMessage({
              type: "agenticos:canvas-db-result",
              token: replyToken,
              requestId: data.requestId,
              ok: false,
              error: err && err.message ? err.message : "Database error",
              ...(err && typeof err.code === "string" ? { code: err.code } : {}),
            }, "*");
          }
          return;
        }

        if (data.type === "agenticos:canvas-call-function" && typeof data.requestId === "string" && typeof data.name === "string") {
          const replyTarget = fromMiniApp ? miniAppFrame.contentWindow : canvasFrame.contentWindow;
          const replyToken = fromMiniApp ? miniAppToken : canvasToken;
          void fetch("/mini-app/functions/" + encodeURIComponent(data.name), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ args: data.args && typeof data.args === "object" ? data.args : {} }),
          })
            .then((r) => r.json())
            .then((res) => {
              replyTarget.postMessage(
                res && res.ok
                  ? { type: "agenticos:canvas-call-function-result", token: replyToken, requestId: data.requestId, ok: true, value: res.value }
                  : { type: "agenticos:canvas-call-function-result", token: replyToken, requestId: data.requestId, ok: false, error: (res && res.error) || "Function call failed" },
                "*",
              );
            })
            .catch((err) => {
              replyTarget.postMessage(
                { type: "agenticos:canvas-call-function-result", token: replyToken, requestId: data.requestId, ok: false, error: err && err.message ? err.message : "Function call failed" },
                "*",
              );
            });
          return;
        }

        if (data.type === "agenticos:canvas-fetch-asset" && typeof data.requestId === "string" && typeof data.name === "string") {
          const replyTarget = fromMiniApp ? miniAppFrame.contentWindow : canvasFrame.contentWindow;
          const replyToken = fromMiniApp ? miniAppToken : canvasToken;
          const assetMap = miniAppMeta && miniAppMeta.assets && typeof miniAppMeta.assets === "object" ? miniAppMeta.assets : null;
          if (!assetMap || !Object.prototype.hasOwnProperty.call(assetMap, data.name)) {
            replyTarget.postMessage({ type: "agenticos:canvas-fetch-asset-result", token: replyToken, requestId: data.requestId, ok: false, error: "Asset not declared on this Mini-App." }, "*");
            return;
          }
          void fetch(assetMap[data.name])
            .then((r) => {
              if (!r.ok) throw new Error("HTTP " + r.status);
              return r.arrayBuffer();
            })
            .then((buffer) => {
              replyTarget.postMessage({ type: "agenticos:canvas-fetch-asset-result", token: replyToken, requestId: data.requestId, ok: true, buffer }, "*");
            })
            .catch((err) => {
              replyTarget.postMessage({ type: "agenticos:canvas-fetch-asset-result", token: replyToken, requestId: data.requestId, ok: false, error: err && err.message ? err.message : "Asset fetch failed" }, "*");
            });
          return;
        }

        if (data.type === "agenticos:canvas-media" && typeof data.requestId === "string") {
          const replyTarget = fromMiniApp ? miniAppFrame.contentWindow : canvasFrame.contentWindow;
          const replyToken = fromMiniApp ? miniAppToken : canvasToken;
          replyTarget.postMessage(
            {
              type: "agenticos:canvas-media-result",
              token: replyToken,
              requestId: data.requestId,
              ok: false,
              error: "Host media bridge is unavailable in local dev preview; test private media render pilots in Chat.",
            },
            "*",
          );
          return;
        }

        if (data.type === "agenticos:canvas-mcp" && typeof data.requestId === "string" && typeof data.tool === "string") {
          const replyTarget = fromMiniApp ? miniAppFrame.contentWindow : canvasFrame.contentWindow;
          const replyToken = fromMiniApp ? miniAppToken : canvasToken;
          const cfg = miniAppMeta && miniAppMeta.mcpBridge;
          if (!cfg || !Array.isArray(cfg.allowedTools)) {
            replyTarget.postMessage({
              type: "agenticos:canvas-mcp-result",
              token: replyToken,
              requestId: data.requestId,
              ok: false,
              code: "mcp_bridge_disabled",
              error: 'Mini-App MCP bridge is not declared in agenticos.specialist.json ("mcpBridge").',
            }, "*");
            return;
          }
          if (!cfg.allowedTools.includes(data.tool)) {
            replyTarget.postMessage({
              type: "agenticos:canvas-mcp-result",
              token: replyToken,
              requestId: data.requestId,
              ok: false,
              code: "tool_not_allowed",
              error: 'Tool "' + data.tool + '" is not in mcpBridge.allowedTools.',
            }, "*");
            return;
          }
          replyTarget.postMessage({
            type: "agenticos:canvas-mcp-result",
            token: replyToken,
            requestId: data.requestId,
            ok: true,
            value: {
              ok: true,
              isError: false,
              textPayload: JSON.stringify({
                devStub: true,
                connectorKey: cfg.connectorKey,
                tool: data.tool,
                arguments: data.arguments || {},
              }),
              summary: "Local dev MCP bridge stub (" + cfg.connectorKey + "/" + data.tool + ")",
              structuredContent: {
                devStub: true,
                connectorKey: cfg.connectorKey,
                tool: data.tool,
                arguments: data.arguments || {},
              },
              latencyMs: 1,
            },
          }, "*");
          return;
        }

        if (data.type === "agenticos:canvas-qr" && typeof data.requestId === "string") {
          const replyTarget = fromMiniApp ? miniAppFrame.contentWindow : canvasFrame.contentWindow;
          const replyToken = fromMiniApp ? miniAppToken : canvasToken;
          if (!miniAppMeta || miniAppMeta.qrScanner !== true) {
            replyTarget.postMessage({
              type: "agenticos:canvas-qr-result",
              token: replyToken,
              requestId: data.requestId,
              ok: false,
              code: "qr_scanner_disabled",
              error: 'Host QR scanner is not enabled (set capabilities.qrScanner: true in agenticos.specialist.json).',
            }, "*");
            return;
          }
          const promptLabel = (data.req && typeof data.req.prompt === "string" && data.req.prompt.trim())
            ? data.req.prompt.trim()
            : "Enter simulated QR code value (dev console stub):";
          const entered = typeof window.prompt === "function" ? window.prompt(promptLabel, "") : null;
          if (entered === null || !entered.trim()) {
            replyTarget.postMessage({
              type: "agenticos:canvas-qr-result",
              token: replyToken,
              requestId: data.requestId,
              ok: false,
              code: "cancelled",
              error: "QR scan cancelled.",
            }, "*");
            return;
          }
          replyTarget.postMessage({
            type: "agenticos:canvas-qr-result",
            token: replyToken,
            requestId: data.requestId,
            ok: true,
            value: { value: entered.trim(), source: "manual" },
          }, "*");
          return;
        }

        if (data.type === "agenticos:canvas-copy" && typeof data.requestId === "string" && typeof data.text === "string") {
          const replyTarget = fromMiniApp ? miniAppFrame.contentWindow : canvasFrame.contentWindow;
          const replyToken = fromMiniApp ? miniAppToken : canvasToken;
          void navigator.clipboard
            .writeText(data.text)
            .then(() => {
              replyTarget.postMessage({ type: "agenticos:canvas-copy-result", token: replyToken, requestId: data.requestId, ok: true }, "*");
            })
            .catch(() => {
              replyTarget.postMessage({ type: "agenticos:canvas-copy-result", token: replyToken, requestId: data.requestId, ok: false }, "*");
            });
          return;
        }

        if (data.type === "agenticos:canvas-result") {
          if (data.result && typeof data.result === "object") {
            warnBanner.textContent = "Canvas result reported (" + String(data.result.mode || "graded") + "): " + JSON.stringify(data.result).slice(0, 220);
            warnBanner.classList.remove("hidden");
          } else {
            warnBanner.classList.add("hidden");
          }
          return;
        }

        if (data.type === "agenticos:canvas-action" && typeof data.action === "string") {
          const cleanAction = data.action.trim();
          if (!/^[a-zA-Z0-9_.:-]{1,80}$/.test(cleanAction)) return;
          const cleanLabel = typeof data.label === "string" && data.label.trim() ? data.label.trim().slice(0, 140) : undefined;
          const safePayload = data.payload && typeof data.payload === "object" && !Array.isArray(data.payload) ? data.payload : undefined;
          if (cleanAction === "composer.draft" && safePayload && typeof safePayload.text === "string") {
            promptInput.value = safePayload.text.slice(0, 1000);
            promptInput.focus();
            return;
          }
          const resolved = resolveMiniAppAction({ action: cleanAction, label: cleanLabel, payload: safePayload });
          if (resolved.mode === "prefill") {
            promptInput.value = resolved.promptText;
            promptInput.focus();
          } else if (!sendBtn.disabled) {
            void sendPromptMessage(resolved.promptText);
          }
        }
      });

      chatForm.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const message = promptInput.value.trim();
        if (!message) return;
        promptInput.value = "";
        await sendPromptMessage(message);
      });

      promptInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.shiftKey) {
          ev.preventDefault();
          chatForm.requestSubmit();
        }
      });

      try {
        const es = new EventSource("/events");
        es.addEventListener("reload", (ev) => {
          try {
            const info = JSON.parse(ev.data);
            if (info.ok) {
              reloadPill.className = "pill ok";
              reloadPill.textContent = "Reloaded #" + info.reloadCount;
              reloadBanner.classList.add("hidden");
              void refreshMiniApp();
            } else {
              reloadPill.className = "pill err";
              reloadPill.textContent = "Reload error";
              reloadBanner.textContent = "Reload failed (keeping last good bundle): " + (info.error || "unknown error");
              reloadBanner.classList.remove("hidden");
            }
          } catch {}
        });
      } catch {}

      void refreshMiniApp();
    })();
  </script>
</body>
</html>`;
}

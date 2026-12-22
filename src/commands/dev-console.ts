/**
 * Build the self-contained HTML developer console served by `agenticos dev` at `GET /`.
 * Renders live multi-turn chat, sandboxed Canvas HTML preview (opaque iframe + strict CSP),
 * Action Cards, SSE hot-reload status, and a structured Tool/Token Trace Inspector.
 */
export function buildDevConsoleHtml(meta: {
  slug: string;
  roleId: string;
  name: string;
  mode: "cloud" | "offline";
  tunnelCount?: number | undefined;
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

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} — AgenticOS Dev Console</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f6f3;
      --panel: #ffffff;
      --ink: #16181d;
      --muted: #666c75;
      --line: #e2e4e9;
      --accent: #0f766e;
      --accent-soft: #e6f4f1;
      --warn-bg: #fff8e6;
      --warn-line: #f0cf7b;
      --warn-ink: #7a5200;
      --err: #b42318;
      --err-bg: #fef3f2;
      --ok: #067647;
      --ok-bg: #ecfdf3;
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
    .meta { font-size: 11px; color: var(--muted); margin-top: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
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
    .tabs { display: flex; align-items: center; justify-content: space-between; padding: 0 12px; height: 40px; border-bottom: 1px solid var(--line); background: #fafaf8; }
    .tab-group { display: flex; gap: 4px; }
    .tab-btn { border: none; background: transparent; padding: 6px 10px; border-radius: 6px; color: var(--muted); }
    .tab-btn.active { background: var(--panel); color: var(--ink); border: 1px solid var(--line); }
    .panel-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .hidden { display: none !important; }
    .banner { padding: 8px 12px; background: var(--warn-bg); border-bottom: 1px solid var(--warn-line); color: var(--warn-ink); font-size: 12px; }
    iframe { flex: 1; width: 100%; border: 0; background: #fff; }
    pre.code { flex: 1; margin: 0; padding: 12px; overflow: auto; font-size: 12px; background: #16181d; color: #e6edf3; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .trace-scroll { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
    .trace-card { border: 1px solid var(--line); border-radius: 8px; padding: 10px; background: #fafaf8; font-size: 12px; }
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
        <div class="empty">Send a message to test your local unsaved specialist files. Edit prompts, skills, knowledge, or templates and save — changes hot-reload automatically.</div>
      </div>
      <form id="chatForm" class="composer">
        <textarea id="promptInput" placeholder="Ask your specialist something... (Enter to send, Shift+Enter for newline)"></textarea>
        <button id="sendBtn" class="primary" type="submit">Send</button>
      </form>
    </section>
    <section class="pane">
      <div class="tabs">
        <div class="tab-group">
          <button id="tabCanvas" class="tab-btn active" type="button">Canvas</button>
          <button id="tabTrace" class="tab-btn" type="button">Trace</button>
        </div>
        <div class="tab-group" id="canvasTools">
          <button id="toggleSourceBtn" type="button">Source</button>
          <button id="copyBtn" type="button">Copy HTML</button>
        </div>
      </div>
      <div id="reloadBanner" class="banner hidden"></div>
      <div id="canvasPane" class="panel-body">
        <div id="warnBanner" class="banner hidden"></div>
        <div id="canvasEmpty" class="empty">No Canvas deliverable yet. When your specialist calls <code>publish_canvas</code>, it renders here in a strict opaque sandbox iframe.</div>
        <iframe id="canvasFrame" class="hidden" sandbox="allow-scripts" referrerpolicy="no-referrer" title="Canvas Sandbox Preview"></iframe>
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
      const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline' https://cdn.tailwindcss.com https://unpkg.com https://cdn.jsdelivr.net; style-src 'unsafe-inline' https:; img-src data: blob: https:; media-src data: blob: https:; font-src data: https:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";
      const messagesEl = document.getElementById("messages");
      const chatForm = document.getElementById("chatForm");
      const promptInput = document.getElementById("promptInput");
      const modelInput = document.getElementById("modelInput");
      const sendBtn = document.getElementById("sendBtn");
      const clearBtn = document.getElementById("clearBtn");
      const reloadPill = document.getElementById("reloadPill");
      const reloadBanner = document.getElementById("reloadBanner");
      const warnBanner = document.getElementById("warnBanner");
      const canvasEmpty = document.getElementById("canvasEmpty");
      const canvasFrame = document.getElementById("canvasFrame");
      const canvasSource = document.getElementById("canvasSource");
      const canvasPane = document.getElementById("canvasPane");
      const canvasTools = document.getElementById("canvasTools");
      const tracePane = document.getElementById("tracePane");
      const traceList = document.getElementById("traceList");
      const tabCanvas = document.getElementById("tabCanvas");
      const tabTrace = document.getElementById("tabTrace");
      const toggleSourceBtn = document.getElementById("toggleSourceBtn");
      const copyBtn = document.getElementById("copyBtn");
      let threadId = "dev-" + Date.now();
      let lastHtml = "";
      let showSource = false;

      function injectCsp(html) {
        const meta = '<meta http-equiv="Content-Security-Policy" content="' + SANDBOX_CSP + '" />';
        const cleaned = String(html || "").replace(/<meta[^>]*http-equiv=["']?content-security-policy["']?[^>]*>/gi, "");
        if (/<head[^>]*>/i.test(cleaned)) {
          return cleaned.replace(/<head[^>]*>/i, (m) => m + meta);
        }
        return "<!doctype html><html><head><meta charset=\\"utf-8\\" />" + meta + "</head><body>" + cleaned + "</body></html>";
      }

      function setTab(which) {
        const isCanvas = which === "canvas";
        tabCanvas.classList.toggle("active", isCanvas);
        tabTrace.classList.toggle("active", !isCanvas);
        canvasPane.classList.toggle("hidden", !isCanvas);
        canvasTools.classList.toggle("hidden", !isCanvas);
        tracePane.classList.toggle("hidden", isCanvas);
        if (!isCanvas) void refreshTrace();
      }
      tabCanvas.addEventListener("click", () => setTab("canvas"));
      tabTrace.addEventListener("click", () => setTab("trace"));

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

      function appendMessage(role, text, metaText, surfaces) {
        const empty = messagesEl.querySelector(".empty");
        if (empty) empty.remove();
        const div = document.createElement("div");
        div.className = "msg " + role;
        div.textContent = text || "(empty reply)";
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
        if (metaText) {
          const m = document.createElement("div");
          m.className = "meta";
          m.textContent = metaText;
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

      chatForm.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const message = promptInput.value.trim();
        if (!message) return;
        promptInput.value = "";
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
          appendMessage("assistant", data.reply || "", parts.join(" · "), data.surfacePayloads);

          if (data.artifact && typeof data.artifact.html === "string" && data.artifact.html.trim()) {
            lastHtml = data.artifact.html;
            canvasEmpty.classList.add("hidden");
            canvasSource.textContent = lastHtml;
            canvasFrame.srcdoc = injectCsp(lastHtml);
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
            } else {
              reloadPill.className = "pill err";
              reloadPill.textContent = "Reload error";
              reloadBanner.textContent = "Reload failed (keeping last good bundle): " + (info.error || "unknown error");
              reloadBanner.classList.remove("hidden");
            }
          } catch {}
        });
      } catch {}
    })();
  </script>
</body>
</html>`;
}

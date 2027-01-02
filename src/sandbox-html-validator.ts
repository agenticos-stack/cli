/**
 * Pure, zero-import static validator for sandboxed Canvas HTML templates and
 * bundled Mini-App HTML files.
 *
 * Mirrored byte-identically into `packages/partner-cli/src/sandbox-html-validator.ts`
 * so CLI, Partner API, and Consumer MCP enforce the exact same sandbox rules.
 */

export interface SandboxHtmlDiagnostic {
  level: "error" | "warning";
  code: string;
  message: string;
}

export interface SandboxHtmlValidationResult {
  errors: SandboxHtmlDiagnostic[];
  warnings: SandboxHtmlDiagnostic[];
}

export type SandboxHtmlKind = "template" | "mini-app";

export const SANDBOX_TEMPLATE_MAX_CHARS = 120_000;
export const SANDBOX_SCHEMA_MAX_BYTES = 8_192;
export const SANDBOX_SCHEMA_MAX_ITEMS = 256;

const EXTERNAL_URL_RE = /^(?:https?:)?\/\/[a-z0-9]/i;
const FIRST_PARTY_MODULE_RE =
  /^https:\/\/chat\.agenticos\.hk\/canvas-runtime\/three\/0\.170\.0\/(?:build\/three\.module\.js(?:[?#].*)?|examples\/jsm\/)/;
const CSS_EXTERNAL_IMPORT_RE =
  /@import\s+(?:url\(\s*(?:"\s*(?:https?:)?\/\/[^"]*"|'\s*(?:https?:)?\/\/[^']*'|(?:\s*)(?:https?:)?\/\/[^)\s]+)\s*\)|"\s*(?:https?:)?\/\/[^"]*"|'\s*(?:https?:)?\/\/[^']*')/i;
const LEGACY_PALETTE_RE = /(?:#f8f8f5|#f6f6f3|#faf8f5|#f7f6f3)(?![0-9a-f])/gi;
const EXTERNAL_FONT_FACE_RE = /@font-face\s*\{[^}]*\burl\(\s*['"]?\s*(?:https?:)?\/\/[^}]*\}/i;
const RAW_POSTMESSAGE_RE = /(?:\bwindow\s*\.\s*)?\bparent\s*\.\s*postMessage\s*\(/;
const AGENTICOS_MSG_RE = /agenticos:/i;
const INNER_HTML_ASSIGN_RE = /\.innerHTML\s*(?:\+?=)/;
const INLINE_HANDLER_ATTR_RE = /\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const JAVASCRIPT_URL_ATTR_RE =
  /\b(?:href|src|action|formaction)\s*=\s*(?:"\s*javascript:([^"]*)"|'\s*javascript:([^']*)')/gi;

interface ExtractedScript {
  openTag: string;
  body: string;
  id: string | null;
  type: string | null;
  src: string | null;
  isJson: boolean;
}

interface ExtractedStyle {
  body: string;
}

interface ExtractedHtmlParts {
  markup: string;
  scripts: ExtractedScript[];
  styles: ExtractedStyle[];
}

function getHtmlAttr(tag: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i");
  const match = re.exec(tag);
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? "").trim();
}

function stripJsComments(code: string): string {
  let out = "";
  let i = 0;
  const len = code.length;
  let quote: '"' | "'" | "`" | null = null;

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1]! : "";

    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && code[i] !== "\n" && code[i] !== "\r") {
        i += 1;
      }
      out += " ";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(code[i] === "*" && code[i + 1] === "/")) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      out += " ";
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

// Keep offsets for literal property checks. Template literals may contain executable ${...}.
function executableSurface(code: string): string {
  return code.replace(/"(?:[^"\\\r\n]|\\[\s\S])*"|'(?:[^'\\\r\n]|\\[\s\S])*'/g, (text) =>
    " ".repeat(text.length),
  );
}

function stripCssComments(css: string): string {
  let out = "";
  let i = 0;
  const len = css.length;
  let quote: '"' | "'" | null = null;

  while (i < len) {
    const ch = css[i]!;
    const next = i + 1 < len ? css[i + 1]! : "";

    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(css[i] === "*" && css[i + 1] === "/")) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      out += " ";
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i;
  }
  return -1;
}

function extractHtmlParts(html: string): ExtractedHtmlParts {
  const lower = html.toLowerCase();
  const scripts: ExtractedScript[] = [];
  const styles: ExtractedStyle[] = [];
  let markup = "";
  let i = 0;
  const len = html.length;

  while (i < len) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end >= 0 ? end + 3 : len;
      markup += " ";
      continue;
    }

    if (lower.startsWith("<script", i) && (i + 7 >= len || /[\s/>]/.test(lower[i + 7]!))) {
      const tagEnd = findTagEnd(html, i + 7);
      if (tagEnd < 0) {
        markup += html.slice(i);
        break;
      }
      const openTag = html.slice(i, tagEnd + 1);
      const closeMatch = /<\/script\s*>/i.exec(html.slice(tagEnd + 1));
      const bodyStart = tagEnd + 1;
      const bodyEnd = closeMatch ? bodyStart + closeMatch.index : len;
      const body = html.slice(bodyStart, bodyEnd);
      const id = getHtmlAttr(openTag, "id");
      const type = getHtmlAttr(openTag, "type");
      const src = getHtmlAttr(openTag, "src");
      const lowerType = type?.toLowerCase() ?? "";
      const lowerId = id?.toLowerCase() ?? "";
      const isJson =
        lowerType === "application/json" ||
        lowerType === "application/ld+json" ||
        lowerType === "importmap" ||
        lowerType === "speculationrules" ||
        lowerId === "canvas-schema" ||
        lowerId === "canvas-data" ||
        lowerId === "canvas-live" ||
        lowerId === "canvas-live-config";

      scripts.push({ openTag, body, id, type, src, isJson });
      i = closeMatch ? bodyEnd + closeMatch[0].length : len;
      continue;
    }

    if (lower.startsWith("<style", i) && (i + 6 >= len || /[\s/>]/.test(lower[i + 6]!))) {
      const tagEnd = findTagEnd(html, i + 6);
      if (tagEnd < 0) {
        markup += html.slice(i);
        break;
      }
      const closeMatch = /<\/style\s*>/i.exec(html.slice(tagEnd + 1));
      const bodyStart = tagEnd + 1;
      const bodyEnd = closeMatch ? bodyStart + closeMatch.index : len;
      styles.push({ body: html.slice(bodyStart, bodyEnd) });
      i = closeMatch ? bodyEnd + closeMatch[0].length : len;
      continue;
    }

    markup += html[i]!;
    i += 1;
  }

  return { markup, scripts, styles };
}

function findExcessiveMaxItems(value: unknown, seen: WeakSet<object>): number[] {
  if (typeof value !== "object" || value === null) return [];
  if (seen.has(value)) return [];
  seen.add(value);

  const violations: number[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      violations.push(...findExcessiveMaxItems(item, seen));
    }
    return violations;
  }

  for (const [key, entry] of Object.entries(value)) {
    if (
      key === "maxItems" &&
      typeof entry === "number" &&
      Number.isFinite(entry) &&
      entry > SANDBOX_SCHEMA_MAX_ITEMS
    ) {
      violations.push(entry);
    }
    violations.push(...findExcessiveMaxItems(entry, seen));
  }

  return violations;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

// Ignore print-only rules when assessing the screen layout.
function screenCss(css: string): string {
  const printMedia = /@media\s+(?:only\s+)?print\b[^{]*\{/gi;
  let result = "";
  let start = 0;
  for (let match = printMedia.exec(css); match; match = printMedia.exec(css)) {
    result += css.slice(start, match.index);
    let depth = 1;
    let end = printMedia.lastIndex;
    while (end < css.length && depth > 0) {
      if (css[end] === "{") depth++;
      else if (css[end] === "}") depth--;
      end++;
    }
    start = end;
    printMedia.lastIndex = end;
  }
  return result + css.slice(start);
}

function isExternalModuleTarget(target: string): boolean {
  const trimmed = target.trim();
  if (!EXTERNAL_URL_RE.test(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    return !FIRST_PARTY_MODULE_RE.test(url.href) || /%2f|%5c/i.test(url.pathname);
  } catch {
    return true;
  }
}

function hasExternalImportMapTarget(body: string): boolean {
  try {
    const map = JSON.parse(body) as {
      imports?: Record<string, unknown>;
      scopes?: Record<string, Record<string, unknown>>;
    };
    const targets = [
      ...Object.values(map.imports ?? {}),
      ...Object.values(map.scopes ?? {}).flatMap((scope) =>
        scope && typeof scope === "object" ? Object.values(scope) : [],
      ),
    ];
    return targets.some((target) => typeof target === "string" && isExternalModuleTarget(target));
  } catch {
    return false;
  }
}

/** Advisory checks also used for separately bundled Mini-App stylesheets. */
export function validateSandboxCssAdvisories(
  css: string,
  fileLabel?: string,
  includeExternalImports = false,
): SandboxHtmlDiagnostic[] {
  const cleanCss = stripCssComments(css);
  const prefix = fileLabel ? `${fileLabel}: ` : "";
  const warnings: SandboxHtmlDiagnostic[] = [];
  const colors = [
    ...new Set((cleanCss.match(LEGACY_PALETTE_RE) ?? []).map((hex) => hex.toLowerCase())),
  ];
  if (colors.length) {
    warnings.push({
      level: "warning",
      code: "sandbox_legacy_palette",
      message: `${prefix}Legacy palette color (${colors.join(", ")}) detected. Migrate to /canvas-tokens.css variables (--color-paper, --color-panel, --color-ink, --color-line, --color-act) instead.`,
    });
  }
  if (
    EXTERNAL_FONT_FACE_RE.test(cleanCss) ||
    (includeExternalImports && CSS_EXTERNAL_IMPORT_RE.test(cleanCss))
  ) {
    warnings.push({
      level: "warning",
      code: "sandbox_external_font",
      message: `${prefix}External stylesheet or font dependency detected; sandbox CSP may block it. Use system fonts or bundle permitted local font assets instead.`,
    });
  }
  const screen = screenCss(cleanCss);
  if (/\bselect\b[^{}]*\{[^{}]*\bappearance\s*:\s*none\b/i.test(screen)) {
    warnings.push({
      level: "warning",
      code: "sandbox_select_affordance",
      message: `${prefix}Keep native select dropdowns discoverable. Preserve the picker arrow, keyboard focus and touch picker when applying custom styles.`,
    });
  }
  const wideRule = /([^{}]+)\{([^{}]*)\}/g;
  const narrowScreen = /@(?:media|container)\b[^{]*(?:max-width|width\s*<)/i.test(screen);
  for (let match = wideRule.exec(screen); match; match = wideRule.exec(screen)) {
    const declarations = match[2]!;
    const wide =
      /(?:^|;)\s*(?:min-width|width)\s*:\s*(?:(?:[6-9]\d\d|\d{4,})(?:\.\d+)?px|(?:2[01]\d|[3-9]\d\d|\d{4,})(?:\.\d+)?mm|(?:8|9|\d{2,})(?:\.\d+)?in)\b/i.test(
        declarations,
      );
    // Fractional tracks default to min-width:auto. Three unbreakable totals
    // in a single row can overflow even if the report itself is width:100%.
    if (
      !narrowScreen &&
      /grid-template-columns\s*:\s*repeat\(\s*(?:[3-9]|\d{2,})\s*,\s*1fr\s*\)/i.test(declarations)
    ) {
      warnings.push({
        level: "warning",
        code: "sandbox_mobile_grid",
        message: `${prefix}A multi-column grid without a narrow layout can overflow. Stack it on phones or use auto-fit with flexible track widths.`,
      });
      break;
    }
    if (!wide) continue;
    const contained = /(?:^|;)\s*max-width\s*:\s*(?:100%|100vw|min\(|calc\()/i.test(declarations);
    const scrollableTable =
      /\btable\b/i.test(match[1]!) && /overflow(?:-x)?\s*:\s*(?:auto|scroll)/i.test(screen);
    const selector = match[1]!.trim();
    const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const responsiveOverride =
      selector &&
      new RegExp(
        `@media[^{]*(?:max-width|width\\s*<)[^{]*\\{[^}]*${escapedSelector}\\s*\\{[^}]*(?:width|max-width)\\s*:\\s*(?:100%|100vw|auto|min\\()`,
        "i",
      ).test(screen);
    if (!contained && !scrollableTable && !responsiveOverride) {
      warnings.push({
        level: "warning",
        code: "sandbox_mobile_wide_layout",
        message: `${prefix}A fixed wide layout may overflow on mobile. Use responsive widths (for example max-width: 100%) and reserve fixed A4 dimensions for print.`,
      });
      break;
    }
  }
  return warnings;
}

export function validateSandboxHtml(
  html: string,
  kind: SandboxHtmlKind,
  fileLabel?: string,
  roleId?: string,
 ): SandboxHtmlValidationResult {
  const errors: SandboxHtmlDiagnostic[] = [];
  const warnings: SandboxHtmlDiagnostic[] = [];
  const prefix = fileLabel ? `${fileLabel}: ` : "";

  if (kind === "template" && html.length > SANDBOX_TEMPLATE_MAX_CHARS) {
    errors.push({
      level: "error",
      code: "sandbox_template_size",
      message: `${prefix}HTML template length (${html.length.toLocaleString("en-US")} chars) exceeds the ${SANDBOX_TEMPLATE_MAX_CHARS.toLocaleString("en-US")} char sandbox limit.`,
    });
  }

  const { markup, scripts, styles } = extractHtmlParts(html);

  // Build comment-stripped JavaScript surface (executable <script> blocks + inline event handlers).
  const jsChunks: string[] = [];
  for (const script of scripts) {
    if (!script.isJson && script.body.trim().length > 0) {
      jsChunks.push(stripJsComments(script.body));
    }
  }
  INLINE_HANDLER_ATTR_RE.lastIndex = 0;
  for (
    let match = INLINE_HANDLER_ATTR_RE.exec(markup);
    match !== null;
    match = INLINE_HANDLER_ATTR_RE.exec(markup)
  ) {
    const handlerCode = match[1] ?? match[2] ?? match[3] ?? "";
    if (handlerCode.trim().length > 0) {
      jsChunks.push(stripJsComments(handlerCode));
    }
  }
  JAVASCRIPT_URL_ATTR_RE.lastIndex = 0;
  for (
    let match = JAVASCRIPT_URL_ATTR_RE.exec(markup);
    match !== null;
    match = JAVASCRIPT_URL_ATTR_RE.exec(markup)
  ) {
    const handlerCode = match[1] ?? match[2] ?? "";
    if (handlerCode.trim().length > 0) {
      jsChunks.push(stripJsComments(handlerCode));
    }
  }
  if (scripts.length === 0 && !/<[a-z!/]/i.test(markup) && markup.trim().length > 0) {
    jsChunks.push(stripJsComments(markup));
  }
  const jsSurface = jsChunks.join("\n");

  if (kind === "mini-app") {
    const issue = (message: string) => errors.push({
      level: "error",
      code: "sandbox_handoff",
      message: `${prefix}${message}`,
    });
    const head = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i.exec(markup);
    const offers = new Set<string>();
    const accepts = new Set<string>();
    const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
    const validType = (type: string) => {
      const stem = type.endsWith(".v1") ? type.slice(0, -3) : "";
      return stem.length <= 64 && slug.test(stem);
    };
    let offerCount = 0;
    let acceptCount = 0;
    for (const match of markup.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = match[0];
      const name = getHtmlAttr(tag, "name")?.toLowerCase();
      if (name !== "agenticos-handoff-offer" && name !== "agenticos-handoff-accept") continue;
      const offer = name === "agenticos-handoff-offer";
      if (offer) offerCount++; else acceptCount++;
      const parsed = /^<meta\s+name="agenticos-handoff-(offer|accept)"\s+content="([^"]*)"\s*\/?>$/.exec(tag);
      if (!head || match.index! < head.index || match.index! >= head.index + head[0].length || !parsed) {
        issue(`Handoff meta must be in <head> and use canonical syntax: <meta name="${name}" content="...">.`);
        continue;
      }
      const value = parsed[2]!;
      const seen = offer ? offers : accepts;
      if (seen.has(value)) issue(`Duplicate handoff ${offer ? "offer" : "accept"} declaration "${value}".`);
      seen.add(value);
      if (offer) {
        const parts = value.split(":");
        const target = parts[0] ?? "";
        if (parts.length !== 2 || target.length > 80 || !slug.test(target) || !validType(parts[1] ?? "")) {
          issue(`Invalid handoff offer "${value}"; use target-role:type.v1.`);
        } else if (roleId && target === roleId) {
          issue(`Handoff offer "${value}" cannot target the same role.`);
        }
      } else if (!validType(value)) {
        issue(`Invalid handoff accept "${value}"; use type.v1.`);
      }
    }
    if (offerCount > 12 || acceptCount > 12) issue("At most 12 handoff offers and 12 accepts are allowed.");
    const sendOffer = /\bsendAction\s*\(\s*(['"])offerHandoff\1/.test(jsSurface);
    const receives = /\bkind\s*(?:===|==|!==|!=)\s*(['"])handoff\1|(['"])handoff\2\s*(?:===|==|!==|!=)\s*[\w$.]*\bkind\b/.test(jsSurface);
    if (offers.size && (!sendOffer || !/\bhandoffEnabled\s*(?:===|!==)\s*true\b/.test(jsSurface))) {
      issue("Handoff offers require sendAction(\"offerHandoff\", ...) and a handoffEnabled availability guard.");
    }
    if (sendOffer && !offers.size) issue("offerHandoff requires a handoff offer declaration.");
    if (accepts.size && (!/\bonHostMessage\s*\(/.test(jsSurface) || !receives)) {
      issue("Handoff accepts require onHostMessage and handling kind \"handoff\".");
    }
    if (receives && !accepts.size) {
      issue("Handling handoff messages requires a handoff accept declaration.");
    }
  }

  // Literal statuses in direct artifact calls are checkable; dynamic expressions
  // and statuses elsewhere in the application may have different meanings.
  const executable = executableSurface(jsSurface);
  const artifactCall =
    /\bartifacts\s*\.\s*(?:create|patch|list)\s*\(\s*(?:[^,{}();]+,\s*)?\{[^{}]*?\bstatus\s*:/g;
  for (const call of executable.matchAll(artifactCall)) {
    const literalStatus = /^\s*(['"])([\w-]{1,64})\1\s*[,}]/.exec(
      jsSurface.slice(call.index + call[0].length),
    );
    if (literalStatus && !["draft", "reviewed", "archived"].includes(literalStatus[2]!)) {
      warnings.push({
        level: "warning",
        code: "sandbox_artifact_status",
        message: `${prefix}Artifact status "${literalStatus[2]}" is not supported. Use draft, reviewed or archived; keep domain-specific status in data instead.`,
      });
      break;
    }
  }

  if (
    /<(?:input|textarea|select)\b/i.test(markup) &&
    /\b(?:artifacts|db)\s*\.\s*(?:create|patch|update)\s*\(/.test(executable) &&
    !/\b(?:sessionDraft|storage)\s*\.\s*set\s*\(/.test(executable)
  ) {
    warnings.push({
      level: "warning",
      code: "sandbox_mutable_form_review",
      message: `${prefix}Review this editable form: preserve unsaved drafts across reload when available, validate before saving, and keep new records distinct from edits with collision handling. Verify both locales, aligned hints and responsive keyboard navigation manually.`,
    });
  }

  if (
    /<(button|label|option|h[1-6]|span|small)\b[^>]*>\s*(?:JSON|payload|schema|API response|debug|(?:SQLite\s+)?Mode B(?:\s*·\s*\w+)?|app-storage\/v\d+)\s*<\/\1\s*>/i.test(
      markup,
    )
  ) {
    warnings.push({
      level: "warning",
      code: "sandbox_technical_label",
      message: `${prefix}A visible technical UI label was detected. Replace it with a task-oriented label in English and zh-HK, unless the technical term is essential to the user's task.`,
    });
  }

  // Build comment-stripped CSS surface.
  const cssChunks: string[] = styles.map((style) => stripCssComments(style.body));
  const cssSurface = cssChunks.join("\n");

  // 1. Storage / popup APIs (blocked or broken in sandboxed iframes).
  const storageMatches: string[] = [];
  if (/\blocalStorage\b/.test(jsSurface)) storageMatches.push("localStorage");
  if (/\bsessionStorage\b/.test(jsSurface)) storageMatches.push("sessionStorage");
  if (/\bdocument\s*\.\s*cookie\b/.test(jsSurface)) storageMatches.push("document.cookie");
  if (/\bwindow\s*\.\s*open\s*\(/.test(jsSurface)) storageMatches.push("window.open(");
  if (storageMatches.length > 0) {
    errors.push({
      level: "error",
      code: "sandbox_storage_api",
      message: `${prefix}Blocked sandbox browser API (${storageMatches.join(", ")}). For temporary device-only drafts use the optional window.agenticosCanvas.sessionDraft bridge; otherwise use an appropriate host bridge or in-memory state.`,
    });
  }

  // 2. External CDN assets (violates zero-CDN sandbox CSP).
  const externalCdnReasons: string[] = [];
  for (const script of scripts) {
    if (script.src && EXTERNAL_URL_RE.test(script.src)) {
      externalCdnReasons.push(`<script src="${script.src}">`);
    }
    if (script.type?.toLowerCase() === "importmap" && hasExternalImportMapTarget(script.body)) {
      externalCdnReasons.push("external import map target");
    }
    if (script.isJson || !/\b(?:import(?:map)?|export)\b/i.test(script.body)) continue;
    const code = stripJsComments(script.body);
    // Offline viewer generators put an entire document in a JS template
    // literal, escaping the closing script tag so the host parser ignores it.
    if (/\bimportmap\b/i.test(code)) {
      const maps = code.matchAll(
        /<script\b[^>]*\btype\s*=\s*["']?importmap\b[^>]*>([\s\S]*?)<\\\/script\s*>/gi,
      );
      for (const map of maps) {
        if (hasExternalImportMapTarget(map[1]!)) {
          externalCdnReasons.push("external import map target in generated HTML");
          break;
        }
      }
    }
    if (script.type?.toLowerCase() === "module" || /\bimport\s*\(/.test(code)) {
      const surface = code.replace(
        /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`/g,
        (text) => " ".repeat(text.length),
      );
      const imports = code.matchAll(
        /\b(?:import\s*(?:\(\s*|(?:[^;'"`]*?\s+from\s*)?)|export\s+[^;'"`]*?\s+from\s*)["'`]\s*((?:https?:)?\/\/[^"'`]+)["'`]/gi,
      );
      if (
        [...imports].some(
          (match) => /\S/.test(surface[match.index] ?? "") && isExternalModuleTarget(match[1]!),
        )
      ) {
        externalCdnReasons.push("external module import");
      }
    }
  }
  const linkTags = markup.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const href = getHtmlAttr(tag, "href");
    if (href && EXTERNAL_URL_RE.test(href)) {
      externalCdnReasons.push(`<link href="${href}">`);
    }
  }
  if (CSS_EXTERNAL_IMPORT_RE.test(cssSurface) || CSS_EXTERNAL_IMPORT_RE.test(markup)) {
    externalCdnReasons.push("CSS @import from external http(s) URL");
  }
  if (externalCdnReasons.length > 0) {
    errors.push({
      level: "error",
      code: "sandbox_external_cdn",
      message: `${prefix}External CDN dependency blocked by zero-CDN sandbox CSP (${externalCdnReasons.slice(0, 3).join(", ")}). Bundle assets locally or use /canvas-tokens.css.`,
    });
  }

  // 3. Direct network APIs (blocked by connect-src 'none').
  const networkMatches: string[] = [];
  const networkCode = executable;
  if (
    /(?<![.\w$])fetch\s*\(/.test(networkCode) ||
    /\b(?:window|globalThis|self)\s*\.\s*fetch\s*\(/.test(networkCode)
  ) {
    networkMatches.push("fetch(");
  }
  if (/\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?XMLHttpRequest\b/.test(networkCode)) {
    networkMatches.push("new XMLHttpRequest");
  }
  if (/\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?WebSocket\b/.test(networkCode)) {
    networkMatches.push("new WebSocket");
  }
  if (/\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?EventSource\b/.test(networkCode)) {
    networkMatches.push("new EventSource");
  }
  if (networkMatches.length > 0) {
    errors.push({
      level: "error",
      code: "sandbox_network_api",
      message: `${prefix}Direct network API (${networkMatches.join(", ")}) is blocked by sandbox CSP connect-src 'none'. Use window.agenticosCanvas.callFunction(...) or window.agenticosCanvas.fetchAsset(...) instead.`,
    });
  }

  // 4. <script id="canvas-schema" type="application/json"> size & maxItems bounds.
  const schemaScripts = scripts.filter((script) => script.id?.toLowerCase() === "canvas-schema");
  for (const schemaScript of schemaScripts) {
    const bytes = utf8ByteLength(schemaScript.body);
    if (bytes > SANDBOX_SCHEMA_MAX_BYTES) {
      errors.push({
        level: "error",
        code: "sandbox_schema_size",
        message: `${prefix}<script id="canvas-schema"> is ${bytes} UTF-8 bytes, exceeding the ${SANDBOX_SCHEMA_MAX_BYTES}-byte limit.`,
      });
    }

    let excessiveMaxItems: number[] = [];
    try {
      const parsed: unknown = JSON.parse(schemaScript.body);
      excessiveMaxItems = findExcessiveMaxItems(parsed, new WeakSet<object>());
    } catch {
      const regex = /"maxItems"\s*:\s*(\d+)/g;
      for (
        let match = regex.exec(schemaScript.body);
        match !== null;
        match = regex.exec(schemaScript.body)
      ) {
        const num = Number(match[1]);
        if (Number.isFinite(num) && num > SANDBOX_SCHEMA_MAX_ITEMS) {
          excessiveMaxItems.push(num);
        }
      }
    }

    if (excessiveMaxItems.length > 0) {
      errors.push({
        level: "error",
        code: "sandbox_schema_max_items",
        message: `${prefix}<script id="canvas-schema"> declares maxItems (${excessiveMaxItems[0]}) exceeding the ${SANDBOX_SCHEMA_MAX_ITEMS} item limit.`,
      });
    }
  }

  // 5. Warning: raw parent.postMessage referencing agenticos: protocol.
  if (RAW_POSTMESSAGE_RE.test(jsSurface) && AGENTICOS_MSG_RE.test(jsSurface)) {
    warnings.push({
      level: "warning",
      code: "sandbox_raw_postmessage",
      message: `${prefix}Raw parent.postMessage referencing "agenticos:" detected. Prefer the window.agenticosCanvas bridge methods (sendAction, storage, callFunction, onHostMessage).`,
    });
  }

  // 6. Warning: .innerHTML assignment sink.
  if (INNER_HTML_ASSIGN_RE.test(jsSurface)) {
    warnings.push({
      level: "warning",
      code: "sandbox_innerhtml_sink",
      message: `${prefix}Assignment to .innerHTML detected. Escape dynamic values carefully or build DOM nodes using textContent and document.createElement.`,
    });
  }

  // Inspect styles and inline style attributes, without treating script contents as CSS.
  const inlineStyles = [...markup.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map((match) => match[1] ?? match[2] ?? "")
    .join("\n");
  warnings.push(
    ...validateSandboxCssAdvisories(`${cssSurface}\n.inline-style {${inlineStyles}}`, fileLabel),
  );

  const viewportTags = markup.match(/<meta\b[^>]*>/gi) ?? [];
  if (
    viewportTags.some((tag) => {
      if (getHtmlAttr(tag, "name")?.toLowerCase() !== "viewport") return false;
      const content = getHtmlAttr(tag, "content") ?? "";
      return (
        /\buser-scalable\s*=\s*(?:no|0)\b/i.test(content) ||
        /\bmaximum-scale\s*=\s*(?:0(?:\.\d+)?|1(?:\.0+)?)(?=\s*(?:[,;]|$))/i.test(content)
      );
    })
  ) {
    warnings.push({
      level: "warning",
      code: "sandbox_mobile_zoom_lock",
      message: `${prefix}Viewport settings restrict zoom. Remove user-scalable=no and restrictive maximum-scale so mobile users can zoom.`,
    });
  }
  if (!/<table\b/i.test(markup)) return { errors, warnings };
  const screenStyles = screenCss(cssSurface);
  const fixedTable =
    /\btable\b[^{}]*\{[^}]*(?:min-width|width)\s*:\s*(?:[6-9]\d\d|\d{4,})px\b/i.test(screenStyles);
  // A fluid table can still force page-wide scrolling from its cell contents.
  const denseTable =
    !/@(?:media|container)\b[^{]*\bwidth\b/i.test(screenStyles) &&
    /white-space\s*:\s*nowrap/i.test(screenStyles + inlineStyles) &&
    markup.split(/<tr\b/i).some((row) => (row.match(/<t[dh]\b/gi)?.length ?? 0) >= 4);
  if (
    (fixedTable || denseTable) &&
    !/overflow(?:-x)?\s*:\s*(?:auto|scroll)/i.test(screenStyles + inlineStyles)
  ) {
    warnings.push({
      level: "warning",
      code: "sandbox_mobile_table",
      message: `${prefix}A wide table may overflow on mobile. Put it in a width-constrained container with overflow-x: auto, or use a responsive table layout.`,
    });
  }

  return { errors, warnings };
}

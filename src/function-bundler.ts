import { existsSync } from "node:fs";
import { posix } from "node:path";
import vm from "node:vm";
import { CliError, EXIT_CODES } from "./errors.js";
import { readContainedRegularFile, resolveManifestPath } from "./manifest.js";
import { compilePartnerFunctionSource, resolveCompiledFunctionEntry } from "./ts-function.js";

export type BundledPartnerFunction = {
  sourceEntry: string;
  compiledEntry: string;
  code: string;
  transpiled: boolean;
  bundled: boolean;
  importedFiles: Array<{ path: string; content: string }>;
};

type MaskedSpan = {
  start: number;
  end: number;
};

const RELATIVE_RESOLVE_EXTS = [".ts", ".mts", ".mjs", ".js", ".json"] as const;
const MAX_LOCAL_MODULES = 32;
const LOCAL_FN_TIMEOUT_MS = 5_000;
const LOCAL_FN_MAX_OUTPUT_BYTES = 32_768;
const LOCAL_FN_MAX_FETCHES = 4;
const LOCAL_FN_MAX_FETCH_BODY_BYTES = 32_768;
const LOCAL_FN_MAX_FETCH_RESPONSE_BYTES = 65_536;
const ALLOWED_FETCH_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

/**
 * Produce a space-masked copy of JS source where strings, template literal text,
 * and comments are blanked out (preserving exact offsets & newlines) so top-level
 * import/export scanning never matches text inside comments or string literals.
 */
function maskJsNonCode(source: string): string {
  const out = source.split("");
  const len = source.length;
  let i = 0;
  let braceDepth = 0;
  const templateExprDepths: number[] = [];

  const blank = (idx: number) => {
    if (out[idx] !== "\n" && out[idx] !== "\r") out[idx] = " ";
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < len && source[i] !== "\n") {
        blank(i);
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        blank(i);
        i += 1;
      }
      if (i + 1 < len) {
        blank(i);
        blank(i + 1);
        i += 2;
      }
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      blank(i);
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          blank(i);
          if (i + 1 < len) blank(i + 1);
          i += 2;
          continue;
        }
        const cur = source[i]!;
        blank(i);
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }

    // Template literal start or continuation after closing `}` of `${...}`
    if (ch === "`") {
      blank(i);
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          blank(i);
          if (i + 1 < len) blank(i + 1);
          i += 2;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          templateExprDepths.push(braceDepth);
          braceDepth += 1;
          i += 2;
          break;
        }
        const cur = source[i]!;
        blank(i);
        i += 1;
        if (cur === "`") break;
      }
      continue;
    }

    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }

    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (
        templateExprDepths.length > 0 &&
        templateExprDepths[templateExprDepths.length - 1] === braceDepth
      ) {
        templateExprDepths.pop();
        i += 1;
        while (i < len) {
          if (source[i] === "\\") {
            blank(i);
            if (i + 1 < len) blank(i + 1);
            i += 2;
            continue;
          }
          if (source[i] === "$" && source[i + 1] === "{") {
            templateExprDepths.push(braceDepth);
            braceDepth += 1;
            i += 2;
            break;
          }
          const cur = source[i]!;
          blank(i);
          i += 1;
          if (cur === "`") break;
        }
        continue;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  return out.join("");
}

function depthAtOffset(masked: string, offset: number): number {
  let depth = 0;
  for (let i = 0; i < offset; i += 1) {
    const ch = masked[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth = Math.max(0, depth - 1);
  }
  return depth;
}

type ParsedImportDecl = {
  span: MaskedSpan;
  kind: "import" | "reexport_named" | "reexport_star";
  clause: string;
  specifier: string;
  starAs?: string | undefined;
};

function parseTopLevelModuleDecls(source: string): ParsedImportDecl[] {
  const masked = maskJsNonCode(source);
  const decls: ParsedImportDecl[] = [];

  // Match top-level import/export-from statements using masked offsets, reading exact clauses from `source`.
  const pattern =
    /(?:^|[\r\n;])\s*(?:(import)\s+([^;]*?)\s+from\s+(["'][^"']+["'])\s*(?:(?:with|assert)\s*\{[^}]*\})?\s*;?|(import)\s+(["'][^"']+["'])\s*;?|(export)\s+\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s+)?from\s+(["'][^"']+["'])\s*;?|(export)\s+\{([^}]*)\}\s+from\s+(["'][^"']+["'])\s*;?)/g;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    // Find actual keyword index inside match
    const full = match[0];
    const kwOffsetInMatch = full.search(/\b(?:import|export)\b/);
    if (kwOffsetInMatch < 0) continue;
    const start = match.index + kwOffsetInMatch;
    const end = match.index + full.length;

    // Confirm keyword wasn't inside a comment/string and is at top-level depth 0
    const maskedKw = masked.slice(start, start + 6);
    if (maskedKw !== "import" && maskedKw !== "export") continue;
    if (depthAtOffset(masked, start) !== 0) continue;

    if (match[1] === "import" && match[2] && match[3]) {
      decls.push({
        span: { start, end },
        kind: "import",
        clause: match[2].trim(),
        specifier: match[3].slice(1, -1),
      });
    } else if (match[4] === "import" && match[5]) {
      decls.push({
        span: { start, end },
        kind: "import",
        clause: "",
        specifier: match[5].slice(1, -1),
      });
    } else if (match[6] === "export" && match[8]) {
      decls.push({
        span: { start, end },
        kind: "reexport_star",
        clause: "*",
        specifier: match[8].slice(1, -1),
        ...(match[7] ? { starAs: match[7] } : {}),
      });
    } else if (match[9] === "export" && match[10] !== undefined && match[11]) {
      decls.push({
        span: { start, end },
        kind: "reexport_named",
        clause: match[10].trim(),
        specifier: match[11].slice(1, -1),
      });
    }
  }

  return decls;
}

function resolveLocalImportPath(rootDir: string, fromRelPath: string, specifier: string): string {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `External or bare import "${specifier}" in "${fromRelPath}" is not supported in sandboxed functions. Put shared helpers in local relative files (e.g. "./helper.mjs" or "./helper.ts").`,
    );
  }
  const fromDir = posix.dirname(fromRelPath);
  const rawJoined = posix.normalize(posix.join(fromDir, specifier));
  if (rawJoined.startsWith("..") || posix.isAbsolute(rawJoined)) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Import "${specifier}" in "${fromRelPath}" escapes the specialist root directory.`,
    );
  }

  const candidates: string[] = [rawJoined];
  if (/\.js$/i.test(rawJoined)) {
    candidates.push(rawJoined.replace(/\.js$/i, ".ts"));
  } else if (/\.mjs$/i.test(rawJoined)) {
    candidates.push(rawJoined.replace(/\.mjs$/i, ".mts"));
  } else if (!/\.[a-z0-9]+$/i.test(rawJoined)) {
    for (const ext of RELATIVE_RESOLVE_EXTS) {
      candidates.push(`${rawJoined}${ext}`);
    }
    for (const ext of RELATIVE_RESOLVE_EXTS) {
      candidates.push(posix.join(rawJoined, `index${ext}`));
    }
  }

  for (const candidate of candidates) {
    let resolved: string;
    try {
      resolved = resolveManifestPath(rootDir, candidate);
    } catch {
      continue;
    }
    if (existsSync(resolved)) {
      return candidate;
    }
  }

  throw new CliError(
    EXIT_CODES.VALIDATION_ERROR,
    `Cannot resolve local import "${specifier}" from "${fromRelPath}" (checked ${candidates.join(", ")}).`,
  );
}

function rewriteNamedImportBindings(rawList: string): string {
  const parts = rawList
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts
    .map((part) => {
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
      if (asMatch) return `${asMatch[1]}: ${asMatch[2]}`;
      return part;
    })
    .join(", ");
}

function buildImportReplacement(clause: string, varName: string): string {
  if (!clause) return `void ${varName};`;

  // `import * as ns from ...`
  const starOnly = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clause);
  if (starOnly) {
    return `const ${starOnly[1]} = ${varName};`;
  }

  // `import { a, b as c } from ...`
  const namedOnly = /^\{([\s\S]*)\}$/.exec(clause);
  if (namedOnly) {
    return `const { ${rewriteNamedImportBindings(namedOnly[1]!)} } = ${varName};`;
  }

  // `import def, * as ns from ...`
  const defAndStar = /^([A-Za-z_$][\w$]*)\s*,\s*\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clause);
  if (defAndStar) {
    return `const ${defAndStar[1]} = ${varName}.default; const ${defAndStar[2]} = ${varName};`;
  }

  // `import def, { a, b as c } from ...`
  const defAndNamed = /^([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*)\}$/.exec(clause);
  if (defAndNamed) {
    return `const ${defAndNamed[1]} = ${varName}.default; const { ${rewriteNamedImportBindings(defAndNamed[2]!)} } = ${varName};`;
  }

  // `import def from ...`
  if (/^[A-Za-z_$][\w$]*$/.test(clause)) {
    return `const ${clause} = ${varName}.default;`;
  }

  throw new CliError(
    EXIT_CODES.VALIDATION_ERROR,
    `Unsupported import clause "${clause}" in bundled function.`,
  );
}

function extractBindingNamesFromPattern(pattern: string): string[] {
  const names: string[] = [];
  const cleaned = pattern.replace(/=[^,}\]]+/g, "");
  const tokens = cleaned.match(/[A-Za-z_$][\w$]*/g) ?? [];
  for (const tok of tokens) {
    if (!names.includes(tok)) names.push(tok);
  }
  return names;
}

/**
 * Transform a helper module's top-level `export` statements into a clean namespace
 * object returned from an isolated IIFE so multiple helpers never collide on symbols.
 */
function wrapHelperModuleAsIife(
  code: string,
  extraReexports: string[],
  modVarName: string,
): string {
  const exportedEntries: Array<{ exportName: string; localExpr: string }> = [];
  let transformed = code;

  // Replace `export default function [name](...)` / `export default async function ...` / `export default class ...` / `export default <expr>`
  transformed = transformed.replace(
    /(^|[\r\n;]\s*)export\s+default\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/g,
    (_m, lead: string, kind: string, id: string) => {
      exportedEntries.push({ exportName: "default", localExpr: id });
      return `${lead}${kind} ${id}`;
    },
  );
  transformed = transformed.replace(/(^|[\r\n;]\s*)export\s+default\s+/g, (_m, lead: string) => {
    exportedEntries.push({ exportName: "default", localExpr: "__aosDefault" });
    return `${lead}const __aosDefault = `;
  });

  // `export async function foo` / `export function foo` / `export class Foo`
  transformed = transformed.replace(
    /(^|[\r\n;]\s*)export\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/g,
    (_m, lead: string, kind: string, id: string) => {
      exportedEntries.push({ exportName: id, localExpr: id });
      return `${lead}${kind} ${id}`;
    },
  );

  // `export const/let/var x = ...` or destructuring `export const { a, b } = ...`
  transformed = transformed.replace(
    /(^|[\r\n;]\s*)export\s+(const|let|var)\s+(\{[^}]+\}|\[[^\]]+\]|[A-Za-z_$][\w$]*)/g,
    (_m, lead: string, declKind: string, lhs: string) => {
      if (lhs.startsWith("{") || lhs.startsWith("[")) {
        for (const name of extractBindingNamesFromPattern(lhs)) {
          exportedEntries.push({ exportName: name, localExpr: name });
        }
      } else {
        exportedEntries.push({ exportName: lhs, localExpr: lhs });
      }
      return `${lead}${declKind} ${lhs}`;
    },
  );

  // `export { a, b as c }`
  transformed = transformed.replace(
    /(^|[\r\n;]\s*)export\s*\{([^}]+)\}\s*;?/g,
    (_m, lead: string, list: string) => {
      for (const rawPart of list.split(",")) {
        const part = rawPart.trim();
        if (!part) continue;
        const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
        if (asMatch) {
          exportedEntries.push({ exportName: asMatch[2]!, localExpr: asMatch[1]! });
        } else {
          exportedEntries.push({ exportName: part, localExpr: part });
        }
      }
      return lead;
    },
  );

  const assignLines = [
    ...extraReexports,
    ...exportedEntries.map(
      (entry) => `__aosExports[${JSON.stringify(entry.exportName)}] = ${entry.localExpr};`,
    ),
  ];

  return [
    `const ${modVarName} = (() => {`,
    "  const __aosExports = {};",
    transformed,
    ...assignLines.map((line) => `  ${line}`),
    "  return __aosExports;",
    "})();",
  ].join("\n");
}

function applySpans(
  source: string,
  replacements: Array<{ span: MaskedSpan; text: string }>,
): string {
  const sorted = [...replacements].sort((a, b) => b.span.start - a.span.start);
  let out = source;
  for (const item of sorted) {
    out = `${out.slice(0, item.span.start)}${item.text}${out.slice(item.span.end)}`;
  }
  return out;
}

/**
 * Compile and bundle a specialist function entry (`.js`/`.mjs`/`.ts`/`.mts`) with
 * zero-config local relative-import resolution inside `rootDir`.
 * Single-file functions without imports pass through cleanly with zero wrapper overhead.
 */
export function bundlePartnerFunction(
  rootDir: string,
  entryRelPath: string,
): BundledPartnerFunction {
  const rawEntrySource = readContainedRegularFile(rootDir, entryRelPath, "function");
  const compiledEntryObj = compilePartnerFunctionSource(rawEntrySource, entryRelPath);
  const entryDecls = parseTopLevelModuleDecls(compiledEntryObj.code);

  if (entryDecls.length === 0) {
    return {
      sourceEntry: entryRelPath,
      compiledEntry: compiledEntryObj.compiledEntry,
      code: compiledEntryObj.code,
      transpiled: compiledEntryObj.transpiled,
      bundled: false,
      importedFiles: [],
    };
  }

  type LoadedModule = {
    relPath: string;
    rawContent: string;
    compiledCode: string;
    transpiled: boolean;
    isJson: boolean;
    decls: ParsedImportDecl[];
    depPaths: Map<string, string>;
  };

  const modules = new Map<string, LoadedModule>();
  const visiting = new Set<string>();
  const orderedHelpers: string[] = [];

  const visit = (relPath: string, isEntry: boolean) => {
    if (modules.has(relPath)) return;
    if (visiting.has(relPath)) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Circular local import detected involving "${relPath}".`,
      );
    }
    if (modules.size >= MAX_LOCAL_MODULES) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Bundled function "${entryRelPath}" exceeds the maximum of ${MAX_LOCAL_MODULES} local modules.`,
      );
    }
    visiting.add(relPath);

    const isJson = /\.json$/i.test(relPath);
    let rawContent: string;
    let compiledCode: string;
    let transpiled = false;
    if (isEntry) {
      rawContent = rawEntrySource;
      compiledCode = compiledEntryObj.code;
      transpiled = compiledEntryObj.transpiled;
    } else {
      rawContent = readContainedRegularFile(rootDir, relPath, "function helper");
      if (isJson) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawContent);
        } catch (err) {
          throw new CliError(
            EXIT_CODES.VALIDATION_ERROR,
            `Invalid JSON helper "${relPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        compiledCode = `export default ${JSON.stringify(parsedJson)};`;
      } else {
        const compiled = compilePartnerFunctionSource(rawContent, relPath);
        compiledCode = compiled.code;
        transpiled = compiled.transpiled;
      }
    }

    const decls = isJson ? [] : parseTopLevelModuleDecls(compiledCode);
    const depPaths = new Map<string, string>();
    for (const decl of decls) {
      const targetRel = resolveLocalImportPath(rootDir, relPath, decl.specifier);
      depPaths.set(decl.specifier, targetRel);
      visit(targetRel, false);
    }

    visiting.delete(relPath);
    modules.set(relPath, {
      relPath,
      rawContent,
      compiledCode,
      transpiled,
      isJson,
      decls,
      depPaths,
    });
    if (!isEntry) {
      orderedHelpers.push(relPath);
    }
  };

  visit(entryRelPath, true);

  const varByRelPath = new Map<string, string>();
  orderedHelpers.forEach((relPath, idx) => {
    varByRelPath.set(relPath, `__aosMod_${idx}`);
  });

  const emittedChunks: string[] = [];
  for (const helperRel of orderedHelpers) {
    const mod = modules.get(helperRel)!;
    const varName = varByRelPath.get(helperRel)!;
    const replacements: Array<{ span: MaskedSpan; text: string }> = [];
    const extraReexports: string[] = [];

    for (const decl of mod.decls) {
      const depRel = mod.depPaths.get(decl.specifier)!;
      const depVar = varByRelPath.get(depRel)!;
      if (decl.kind === "import") {
        replacements.push({
          span: decl.span,
          text: buildImportReplacement(decl.clause, depVar),
        });
      } else if (decl.kind === "reexport_star") {
        replacements.push({ span: decl.span, text: "" });
        if (decl.starAs) {
          extraReexports.push(`__aosExports[${JSON.stringify(decl.starAs)}] = ${depVar};`);
        } else {
          extraReexports.push(
            `for (const [__k, __v] of Object.entries(${depVar})) { if (__k !== "default") __aosExports[__k] = __v; }`,
          );
        }
      } else if (decl.kind === "reexport_named") {
        replacements.push({ span: decl.span, text: "" });
        for (const rawPart of decl.clause.split(",")) {
          const part = rawPart.trim();
          if (!part) continue;
          const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
          if (asMatch) {
            extraReexports.push(
              `__aosExports[${JSON.stringify(asMatch[2]!)}] = ${depVar}[${JSON.stringify(asMatch[1]!)}];`,
            );
          } else {
            extraReexports.push(
              `__aosExports[${JSON.stringify(part)}] = ${depVar}[${JSON.stringify(part)}];`,
            );
          }
        }
      }
    }

    const rewritten = applySpans(mod.compiledCode, replacements);
    emittedChunks.push(wrapHelperModuleAsIife(rewritten, extraReexports, varName));
  }

  // Rewrite entry module imports while keeping its top-level ESM exports intact!
  const entryMod = modules.get(entryRelPath)!;
  const entryReplacements: Array<{ span: MaskedSpan; text: string }> = [];
  for (const decl of entryMod.decls) {
    const depRel = entryMod.depPaths.get(decl.specifier)!;
    const depVar = varByRelPath.get(depRel)!;
    if (decl.kind === "import") {
      entryReplacements.push({
        span: decl.span,
        text: buildImportReplacement(decl.clause, depVar),
      });
    } else if (decl.kind === "reexport_named") {
      const bindings: string[] = [];
      for (const rawPart of decl.clause.split(",")) {
        const part = rawPart.trim();
        if (!part) continue;
        const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
        if (asMatch) {
          bindings.push(`export const ${asMatch[2]!} = ${depVar}[${JSON.stringify(asMatch[1]!)}];`);
        } else {
          bindings.push(`export const ${part} = ${depVar}[${JSON.stringify(part)}];`);
        }
      }
      entryReplacements.push({ span: decl.span, text: bindings.join(" ") });
    } else if (decl.kind === "reexport_star" && decl.starAs) {
      entryReplacements.push({
        span: decl.span,
        text: `export const ${decl.starAs} = ${depVar};`,
      });
    } else {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Top-level "export * from" in entry "${entryRelPath}" is not supported; import and export named/default functions explicitly.`,
      );
    }
  }

  const rewrittenEntry = applySpans(entryMod.compiledCode, entryReplacements);
  const bundledCode = `${emittedChunks.join("\n\n")}\n\n${rewrittenEntry}`;

  const importedFiles = orderedHelpers.map((relPath) => {
    const mod = modules.get(relPath)!;
    return { path: relPath, content: mod.rawContent };
  });

  return {
    sourceEntry: entryRelPath,
    compiledEntry: resolveCompiledFunctionEntry(entryRelPath),
    code: bundledCode,
    transpiled:
      compiledEntryObj.transpiled || orderedHelpers.some((rel) => modules.get(rel)!.transpiled),
    bundled: true,
    importedFiles,
  };
}

function isLocalPrivateHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!bare) return true;
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare.endsWith(".local") ||
    bare.endsWith(".internal") ||
    bare.endsWith(".localdomain") ||
    bare.endsWith(".lan") ||
    bare === "::1" ||
    bare === "::" ||
    /^fe[89ab][0-9a-f]:/i.test(bare) ||
    /^f[cd][0-9a-f]{2}:/i.test(bare)
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }
  return !bare.includes(".") && !bare.includes(":");
}

export type LocalFunctionRunResult = {
  ok: boolean;
  value?: unknown;
  error?: string | undefined;
  logs: string[];
  latencyMs: number;
};

/**
 * Execute a compiled/bundled partner function inside an isolated Node `vm` context
 * matching production `partner-functions.ts` harness semantics:
 * - No global `fetch`, `process`, `require`, `fs`, or `Buffer`
 * - Scoped `console` capturing up to 20 formatted log lines
 * - Opt-in `ctx.fetch` enforcing `allowedHosts`, HTTPS-only, SSRF private-host guard,
 *   max 4 subrequests, 32 KiB body cap, 64 KiB response cap, 5s timeout, `redirect: "manual"`
 * - Strict 5s execution timeout + JSON-serializable <= 32 KiB return value check.
 */
export async function runPartnerFunctionLocally(options: {
  name: string;
  code: string;
  args: Record<string, unknown>;
  allowedHosts?: readonly string[] | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<LocalFunctionRunResult> {
  const startedAt = Date.now();
  const logs: string[] = [];
  const timeoutMs = Math.max(200, Math.min(options.timeoutMs ?? LOCAL_FN_TIMEOUT_MS, 10_000));

  const formatArg = (item: unknown): string => {
    if (typeof item === "string") return item;
    try {
      return JSON.stringify(item);
    } catch {
      return String(item);
    }
  };
  const pushLog = (level: string, logArgs: unknown[]) => {
    if (logs.length >= 20) return;
    const line = logArgs.map(formatArg).join(" ");
    logs.push(level === "log" ? line : `[${level}] ${line}`);
  };
  const scopedConsole = {
    log: (...logArgs: unknown[]) => pushLog("log", logArgs),
    info: (...logArgs: unknown[]) => pushLog("info", logArgs),
    warn: (...logArgs: unknown[]) => pushLog("warn", logArgs),
    error: (...logArgs: unknown[]) => pushLog("error", logArgs),
    debug: (...logArgs: unknown[]) => pushLog("debug", logArgs),
  };

  const allowedSet = new Set(
    (options.allowedHosts ?? [])
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h && !isLocalPrivateHost(h))
      .slice(0, 4),
  );
  const fetchFn = options.fetchImpl ?? fetch;
  let fetchCount = 0;

  const ctx = {
    fetch: async (
      rawUrl: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      if (allowedSet.size === 0) {
        throw new Error("ctx.fetch is disabled unless allowedHosts is declared on this function.");
      }
      if (fetchCount >= LOCAL_FN_MAX_FETCHES) {
        throw new Error(`ctx.fetch subrequest limit (${LOCAL_FN_MAX_FETCHES}) exceeded.`);
      }
      let parsed: URL;
      try {
        parsed = new URL(String(rawUrl).trim());
      } catch {
        throw new Error("ctx.fetch received a malformed URL.");
      }
      if (parsed.protocol !== "https:") {
        throw new Error("ctx.fetch only allows HTTPS URLs.");
      }
      if (parsed.username || parsed.password || parsed.port) {
        throw new Error("ctx.fetch rejects URLs with credentials or non-default ports.");
      }
      const host = parsed.hostname.toLowerCase();
      if (!allowedSet.has(host) || isLocalPrivateHost(host)) {
        throw new Error(`Host "${host}" is not in allowedHosts.`);
      }
      const method = (init?.method ?? "GET").trim().toUpperCase();
      if (!ALLOWED_FETCH_METHODS.has(method)) {
        throw new Error(`HTTP method "${method}" is not allowed in ctx.fetch.`);
      }
      let body: string | undefined;
      if (init?.body !== undefined) {
        if (method === "GET" || method === "HEAD") {
          throw new Error(`HTTP ${method} requests cannot include a body.`);
        }
        if (typeof init.body !== "string") {
          throw new Error("ctx.fetch body must be a string.");
        }
        if (Buffer.byteLength(init.body, "utf8") > LOCAL_FN_MAX_FETCH_BODY_BYTES) {
          throw new Error(`ctx.fetch body exceeds ${LOCAL_FN_MAX_FETCH_BODY_BYTES} bytes.`);
        }
        body = init.body;
      }
      fetchCount += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("ctx.fetch timed out.")), 5_000);
      let res: Response;
      try {
        res = await fetchFn(parsed.toString(), {
          method,
          ...(init?.headers ? { headers: init.headers } : {}),
          ...(body !== undefined ? { body } : {}),
          redirect: "manual",
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const rawBuf = Buffer.from(await res.arrayBuffer());
      const truncated = rawBuf.byteLength > LOCAL_FN_MAX_FETCH_RESPONSE_BYTES;
      const text = rawBuf.subarray(0, LOCAL_FN_MAX_FETCH_RESPONSE_BYTES).toString("utf8");
      const headersObj: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (
          lower === "set-cookie" ||
          lower === "authorization" ||
          lower === "proxy-authorization" ||
          lower === "www-authenticate"
        ) {
          return;
        }
        headersObj[lower] = v;
      });
      return {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        headers: headersObj,
        truncated,
        text: async () => text,
        json: async () => JSON.parse(text),
      };
    },
  };

  // Convert the already-bundled single-module ESM exports into a plain object inside the VM context.
  const wrappedModule = wrapHelperModuleAsIife(options.code, [], "__aosUserMod");
  const scriptBody = `${wrappedModule}\n__aosUserMod;`;

  const sandboxGlobals: Record<string, unknown> = {
    console: scopedConsole,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    crypto: globalThis.crypto,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    structuredClone: globalThis.structuredClone,
  };
  const context = vm.createContext(sandboxGlobals, {
    codeGeneration: { strings: false, wasm: false },
  });

  let userMod: { default?: unknown; run?: unknown };
  try {
    const script = new vm.Script(scriptBody, { filename: `functions/${options.name}.mjs` });
    userMod = script.runInContext(context, { timeout: timeoutMs }) as {
      default?: unknown;
      run?: unknown;
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      logs,
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const handler =
    typeof userMod?.default === "function"
      ? (userMod.default as (input: unknown, ctx: unknown) => unknown)
      : typeof userMod?.run === "function"
        ? (userMod.run as (input: unknown, ctx: unknown) => unknown)
        : null;
  if (!handler) {
    return {
      ok: false,
      error: "Partner function module must export a default function or named run(input) function.",
      logs,
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const clonedInput = JSON.parse(JSON.stringify(options.args ?? {}));
    const value = await Promise.race([
      Promise.resolve().then(() => handler(clonedInput, ctx)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Partner function exceeded ${timeoutMs}ms timeout.`)),
          timeoutMs,
        );
      }),
    ]);

    let serialized: string;
    try {
      const json = JSON.stringify(value ?? null);
      if (json === undefined) serialized = "null";
      else serialized = json;
    } catch {
      return {
        ok: false,
        error: "Partner function return value must be JSON-serializable.",
        logs,
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    }

    if (Buffer.byteLength(serialized, "utf8") > LOCAL_FN_MAX_OUTPUT_BYTES) {
      return {
        ok: false,
        error: `Partner function output exceeds ${LOCAL_FN_MAX_OUTPUT_BYTES} byte limit.`,
        logs,
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    }

    return {
      ok: true,
      value: JSON.parse(serialized),
      logs,
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      logs,
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

import { createRequire } from "node:module";
import * as nodeModule from "node:module";
import { CliError, EXIT_CODES } from "./errors.js";

export type CompiledPartnerFunction = {
  sourceEntry: string;
  compiledEntry: string;
  code: string;
  transpiled: boolean;
};

type NodeStripFn = (code: string, options?: { mode?: "strip" | "transform" }) => string;

type BunTranspilerCtor = new (options: { loader: "ts" }) => {
  transformSync(code: string): string;
};

type TsModule = {
  transpileModule(
    input: string,
    transpileOptions: { compilerOptions: { target: number; module: number } },
  ): { outputText: string };
};

/** Returns true when a specialist function entry is TypeScript (`.ts` or `.mts`). */
export function isTypeScriptFunctionEntry(entry: string): boolean {
  return /\.(?:ts|mts)$/i.test(entry);
}

/** Maps `.ts` → `.js` and `.mts` → `.mjs`; leaves `.js`/`.mjs` unchanged. */
export function resolveCompiledFunctionEntry(entry: string): string {
  if (/\.mts$/i.test(entry)) return entry.replace(/\.mts$/i, ".mjs");
  if (/\.ts$/i.test(entry)) return entry.replace(/\.ts$/i, ".js");
  return entry;
}

/**
 * Compile a specialist function file from TypeScript (`.ts`/`.mts`) to ESM JavaScript
 * without requiring a separate build step. Passes `.js`/`.mjs` files through unchanged.
 */
export function compilePartnerFunctionSource(
  source: string,
  entryPath: string,
): CompiledPartnerFunction {
  if (!isTypeScriptFunctionEntry(entryPath)) {
    return {
      sourceEntry: entryPath,
      compiledEntry: entryPath,
      code: source,
      transpiled: false,
    };
  }

  const compiledEntry = resolveCompiledFunctionEntry(entryPath);
  let code: string | undefined;

  try {
    const stripFn = (nodeModule as { stripTypeScriptTypes?: NodeStripFn }).stripTypeScriptTypes;
    if (typeof stripFn === "function") {
      try {
        code = stripFn(source, { mode: "strip" });
      } catch (stripErr) {
        const errCode = (stripErr as { code?: string }).code;
        if (errCode === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
          code = stripFn(source, { mode: "transform" });
        } else {
          throw stripErr;
        }
      }
    } else {
      const bunGlobal = (globalThis as { Bun?: { Transpiler?: BunTranspilerCtor } }).Bun;
      if (typeof bunGlobal?.Transpiler === "function") {
        code = new bunGlobal.Transpiler({ loader: "ts" }).transformSync(source);
      } else {
        const req = createRequire(import.meta.url);
        const ts = req("typescript") as TsModule;
        code = ts.transpileModule(source, {
          compilerOptions: {
            // ScriptTarget.ESNext = 99, ModuleKind.ESNext = 99
            target: 99,
            module: 99,
          },
        }).outputText;
      }
    }
  } catch (error) {
    const codeProp = (error as { code?: string }).code;
    if (codeProp === "MODULE_NOT_FOUND") {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Cannot transpile TypeScript function "${entryPath}": requires Node.js >= 22.7, Bun, or local "typescript" package (or compile to .js first).`,
      );
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Failed to transpile TypeScript function "${entryPath}": ${msg}`,
    );
  }

  if (!code || !code.trim()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Compiled function "${entryPath}" produced empty output.`,
    );
  }

  return {
    sourceEntry: entryPath,
    compiledEntry,
    code,
    transpiled: true,
  };
}

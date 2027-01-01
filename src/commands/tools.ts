import {
  PLATFORM_TOOLS_PUBLIC_URL,
  PLATFORM_TOOL_COUNTS,
  PLATFORM_TOOL_GROUPS,
  type PlatformToolDefaultState,
  type PlatformToolEffect,
  type PlatformToolEntry,
  type PlatformToolGroup,
} from "../platform-tools-catalog.js";

/** Options for the offline `agenticos tools` command. */
export type ToolsCommandOptions = {
  query?: string | undefined;
  metered?: boolean | undefined;
  runJs?: boolean | undefined;
  capability?: string | undefined;
};

/** Flattened Tier 1 platform tool or Managed OAuth connector descriptor. */
export type PlatformToolListingItem = PlatformToolEntry & {
  readonly groupId: string;
  readonly groupTitle: string;
  readonly category: PlatformToolGroup["category"];
  readonly capKey: string;
  readonly defaultState: PlatformToolDefaultState;
  readonly isConnector: boolean;
};

/** Result returned by `toolsCommand`. */
export type ToolsCommandResult = {
  url: string;
  counts: typeof PLATFORM_TOOL_COUNTS;
  filters: {
    query: string | null;
    metered: boolean;
    runJs: boolean;
    capability: string | null;
  };
  exactMatch: PlatformToolListingItem | null;
  items: PlatformToolListingItem[];
};

const EFFECT_LABELS: Readonly<Record<PlatformToolEffect, string>> = {
  read: "Read-only",
  write: "Write",
  approval: "Approval card",
  mixed: "Read + Gated Write",
};

const DEFAULT_STATE_LABELS: Readonly<Record<PlatformToolDefaultState, string>> = {
  opt_in: "Opt-in (default off)",
  default_on: "On by default",
  always_on: "Always on",
};

function flattenCatalog(): PlatformToolListingItem[] {
  const out: PlatformToolListingItem[] = [];
  for (const group of PLATFORM_TOOL_GROUPS) {
    for (const item of group.items) {
      out.push({
        ...item,
        groupId: group.id,
        groupTitle: group.title,
        category: group.category,
        capKey: group.capKey,
        defaultState: group.defaultState,
        isConnector: Boolean(group.isConnectors),
      });
    }
  }
  return out;
}

function matchesCapabilityFilter(item: PlatformToolListingItem, rawFilter: string): boolean {
  const needle = rawFilter.trim().toLowerCase().replace(/\[\]$/, "");
  if (!needle) return true;
  const fullKey = item.capKey.toLowerCase();
  const normalizedNeedle = needle.startsWith("capabilities.")
    ? needle.slice("capabilities.".length)
    : needle;
  if (fullKey.includes(needle) || fullKey.includes(normalizedNeedle)) return true;
  if (item.manifestSnippet.toLowerCase().includes(`"${normalizedNeedle}"`)) return true;
  if (
    item.isConnector &&
    (normalizedNeedle === "connectors" || item.name.toLowerCase() === normalizedNeedle)
  ) {
    return true;
  }
  return false;
}

/** Query the bundled Tier 1 Platform Tools catalog offline (zero network or credentials required). */
export function toolsCommand(options: ToolsCommandOptions = {}): ToolsCommandResult {
  const all = flattenCatalog();
  const query = options.query?.trim() || "";
  const metered = Boolean(options.metered);
  const runJs = Boolean(options.runJs);
  const capability = options.capability?.trim() || "";

  let filtered = all;
  if (metered) {
    filtered = filtered.filter((item) => Boolean(item.metered));
  }
  if (runJs) {
    filtered = filtered.filter((item) => item.runJs);
  }
  if (capability) {
    filtered = filtered.filter((item) => matchesCapabilityFilter(item, capability));
  }

  let exactMatch: PlatformToolListingItem | null = null;
  if (query) {
    const q = query.toLowerCase();
    exactMatch = filtered.find((item) => item.name.toLowerCase() === q) ?? null;
    if (exactMatch) {
      filtered = [exactMatch];
    } else {
      filtered = filtered.filter((item) => {
        if (item.name.toLowerCase().includes(q)) return true;
        if (item.summary.toLowerCase().includes(q)) return true;
        if (item.capKey.toLowerCase().includes(q)) return true;
        if (item.groupTitle.toLowerCase().includes(q)) return true;
        if (
          item.params.some(
            (p) => p.name.toLowerCase().includes(q) || p.note.toLowerCase().includes(q),
          )
        ) {
          return true;
        }
        return false;
      });
    }
  }

  return {
    url: PLATFORM_TOOLS_PUBLIC_URL,
    counts: PLATFORM_TOOL_COUNTS,
    filters: {
      query: query || null,
      metered,
      runJs,
      capability: capability || null,
    },
    exactMatch,
    items: filtered,
  };
}

/** Format `toolsCommand` output for human-readable terminal display. */
export function formatToolsOutput(result: ToolsCommandResult): string {
  if (result.exactMatch) {
    const item = result.exactMatch;
    const lines: string[] = [
      `${item.name} — ${EFFECT_LABELS[item.effect]}${item.runJs ? " · run_js" : " · top-level only"}`,
      `Capability: ${item.capKey} (${DEFAULT_STATE_LABELS[item.defaultState]})`,
      `User charge: ${item.chargeLabel ?? "Included"}`,
      "",
      item.summary,
    ];
    if (item.chargeDetail) {
      lines.push("", `Billing: ${item.chargeDetail}`);
    }
    lines.push("", "Parameters:");
    if (item.params.length === 0) {
      lines.push("  (none)");
    } else {
      for (const p of item.params) {
        lines.push(
          `  - ${p.name} (${p.type}, ${p.req ? "required" : "optional"})${p.note ? ` — ${p.note}` : ""}`,
        );
      }
    }
    if (item.disabledScopes && item.disabledScopes.length > 0) {
      lines.push("", `Permanently disabled scopes: ${item.disabledScopes.join(", ")}`);
    }
    if (item.safety.length > 0) {
      lines.push("", "Safety & access model:");
      for (const bullet of item.safety) {
        lines.push(`  - ${bullet}`);
      }
    }
    lines.push("", "agenticos.specialist.json:", item.manifestSnippet);
    if (item.runJsSnippet) {
      lines.push("", "Code Mode (run_js):", item.runJsSnippet);
    }
    lines.push("", `Reference: ${result.url}`);
    return lines.join("\n");
  }

  const lines: string[] = [
    `AgenticOS Platform Tools (${result.counts.builtInTools} built-in tools, ${result.counts.connectors} connectors, ${result.counts.metered} metered, ${result.counts.included} included)`,
    `Interactive directory: ${result.url}`,
    "",
  ];

  if (result.items.length === 0) {
    lines.push("No matching platform tools found.");
    return lines.join("\n");
  }

  const nameWidth = Math.max(12, ...result.items.map((item) => item.name.length));
  const chargeWidth = Math.max(
    8,
    ...result.items.map((item) => (item.chargeLabel ?? "Included").length),
  );
  for (const item of result.items) {
    const charge = item.chargeLabel ?? "Included";
    const runJsTag = item.runJs ? "run_js" : "top-level";
    lines.push(
      `  ${item.name.padEnd(nameWidth)}  ${charge.padEnd(chargeWidth)}  ${runJsTag.padEnd(9)}  ${item.capKey}  — ${item.summary}`,
    );
  }
  lines.push(
    "",
    `Showing ${result.items.length} of ${result.counts.total}. Run \`agenticos tools <name>\` for parameters & snippets.`,
  );
  return lines.join("\n");
}

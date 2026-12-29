import { describe, expect, it } from "vitest";
import { specialistManifestSchema } from "./manifest.js";

const tool = {
  name: "forecast",
  description: "Forecast",
  endpoint: "https://weather.example/forecast",
  transport: "http_get",
};
const manifest = {
  slug: "weather",
  roleId: "weather",
  name: "Weather",
  category: "operations",
  summary: "Forecasts",
  promptFile: "prompt.md",
  skills: [],
  tools: [tool],
  memory: { thread: true, longTerm: true, bundle: true },
  pricing: { mode: "tokens_only", priceCents: 0, currency: "USD" },
  evalsFile: "evals.json",
};
const source = { id: "forecast", tool: "forecast", reuse: "public", ttlSeconds: 300 };

describe("specialist context manifest", () => {
  it("round trips strict context declarations and accepts old manifests", () => {
    expect(specialistManifestSchema.safeParse(manifest).success).toBe(true);
    const context = { memory: { user: "read_write", business: "read" }, sources: [source] };
    expect(specialistManifestSchema.parse({ ...manifest, context }).context).toEqual(context);
  });
  it("rejects unknown, ambiguous, billed, confirmation and non-GET public references", () => {
    for (const tools of [
      [],
      [tool, tool],
      [{ ...tool, billing: { mode: "per_call", maxFeeTokens: 1 } }],
      [{ ...tool, requiresConfirmation: true }],
      [{ ...tool, transport: "mcp" }],
      ["forecast"],
    ]) {
      expect(
        specialistManifestSchema.safeParse({ ...manifest, tools, context: { sources: [source] } })
          .success,
      ).toBe(false);
    }
  });
  it("rejects duplicate sources and private sources with a public TTL", () => {
    for (const sources of [
      [source, source],
      [{ ...source, reuse: "private" }],
      [{ ...source, ttlSeconds: 0 }],
      [{ ...source, extra: true }],
    ]) {
      expect(
        specialistManifestSchema.safeParse({ ...manifest, context: { sources } }).success,
      ).toBe(false);
    }
    expect(
      specialistManifestSchema.safeParse({
        ...manifest,
        context: { sources: [{ id: "private", tool: "forecast", reuse: "private" }] },
      }).success,
    ).toBe(true);
  });

  it("validates declarative WhatsApp inbox capabilities and rejects self-granted operator flags", () => {
    expect(
      specialistManifestSchema.safeParse({
        ...manifest,
        capabilities: {
          whatsappInbox: true,
          whatsappInboxMode: "draft_only",
          whatsappEnquiries: true,
        },
      }).success,
    ).toBe(true);
    expect(
      specialistManifestSchema.safeParse({
        ...manifest,
        capabilities: {
          whatsappInbox: true,
          whatsappInboxMode: "full",
          whatsappEnquiries: false,
        },
      }).success,
    ).toBe(true);

    for (const capabilities of [
      { whatsappInboxMode: "draft_only" },
      { whatsappInbox: false, whatsappInboxMode: "draft_only" },
      { whatsappEnquiries: true },
      { whatsappInbox: false, whatsappEnquiries: true },
      { whatsappInbox: true, whatsappInboxMode: "auto" },
      { whatsappInbox: true, whatsappTrialEligible: true },
      { whatsappInbox: true, whatsappBookingCard: true },
      { whatsappInbox: true, linkedWhatsappTrialEligible: true },
      { whatsappInbox: true, whatsappBookingCardEnabled: true },
    ]) {
      expect(specialistManifestSchema.safeParse({ ...manifest, capabilities }).success).toBe(false);
    }
  });
});

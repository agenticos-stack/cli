import { describe, expect, it } from "vitest";
import { validateSandboxHtml } from "./sandbox-html-validator.js";

const offer = (value: string) => `<meta name="agenticos-handoff-offer" content="${value}">`;
const accept = (value: string) => `<meta name="agenticos-handoff-accept" content="${value}">`;
const sender = `if (host.handoffEnabled === true) host.sendAction("offerHandoff", {});`;
const receiver = `host.onHostMessage(message => { if (message.kind === "handoff") review(message); });`;
const check = (metas: string, script = "", roleId = "source") =>
  validateSandboxHtml(`<html><head>${metas}</head><body><script>${script}</script></body></html>`, "mini-app", "app.html", roleId)
    .errors.filter((error) => error.code === "sandbox_handoff").map((error) => error.message);

describe("typed handoff declarations", () => {
  it("accepts canonical routes and preserves legacy mini apps", () => {
    expect(check(accept("draft.v1").replace(">", " />"), receiver)).toEqual([]);
    expect(check(offer("target:invoice-draft.v1") + accept("email-draft.v1"), sender + receiver)).toEqual([]);
    expect(check("", `host.onHostMessage(m => console.log(m)); host.sendAction("other", {});`)).toEqual([]);
    expect(check(offer(`${"a".repeat(80)}:${"b".repeat(64)}.v1`), sender)).toEqual([]);
  });
  it("rejects malformed, unsupported, duplicate, overlimit and self-targeted routes", () => {
    for (const value of ["Target:draft.v1", "target:draft.v2", "target:draft .v1", "1target:draft.v1", `target:${"a".repeat(65)}.v1`, `${"a".repeat(81)}:draft.v1`, "source:draft.v1", "target:draft.v1:extra"]) {
      expect(check(offer(value), sender), value).not.toEqual([]);
    }
    expect(check(offer("target:draft.v1").repeat(2), sender).join()).toContain("Duplicate");
    expect(check(accept("draft.v1").repeat(2), receiver).join()).toContain("Duplicate");
    expect(check(Array.from({ length: 13 }, (_, i) => offer(`target-${i}:draft.v1`)).join(""), sender).join()).toContain("At most 12");
    expect(check(Array.from({ length: 13 }, (_, i) => accept(`draft-${i}.v1`)).join(""), receiver).join()).toContain("At most 12");
  });
  it("requires exact meta syntax and placement", () => {
    expect(check(`<meta content="draft.v1" name="agenticos-handoff-accept">`, receiver)).not.toEqual([]);
    expect(check(`<meta name='agenticos-handoff-accept' content='draft.v1'>`, receiver)).not.toEqual([]);
    const result = validateSandboxHtml(`<html><head></head><body>${accept("draft.v1")}<script>${receiver}</script></body></html>`, "mini-app");
    expect(result.errors.some((error) => error.code === "sandbox_handoff")).toBe(true);
  });
  it("requires sender and receiver integration in both directions", () => {
    expect(check(offer("target:draft.v1"), sender.replace("host.handoffEnabled === true", "true")).join()).toContain("handoffEnabled");
    expect(check(offer("target:draft.v1"), "host.handoffEnabled === true").join()).toContain("sendAction");
    expect(check("", sender).join()).toContain("offer declaration");
    expect(check(accept("draft.v1"), "host.onHostMessage(() => {});").join()).toContain("handling kind");
    expect(check(accept("draft.v1"), `const kind = "handoff";`).join()).toContain("onHostMessage");
    expect(check("", receiver).join()).toContain("accept declaration");
  });
});

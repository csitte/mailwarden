import { describe, expect, it } from "vitest";
import { checkServerEnv } from "../src/server-env.js";

// Review grok-mailwarden MW02 (11 Dec 2026): these switches were read only when the first client
// connected, so a wrong value surfaced as "Internal server error" after the server said it ran.
describe("checkServerEnv", () => {
  it("passes the defaults", () => {
    expect(() => checkServerEnv({})).not.toThrow();
  });

  it.each([
    [{ MAILWARDEN_CALL_BUDGET: "9" }, /MAILWARDEN_CALL_BUDGET is invalid/],
    [{ MAILWARDEN_CALL_BUDGET: "abc" }, /MAILWARDEN_CALL_BUDGET is invalid/],
    [{ MAILWARDEN_JOURNAL: "yes" }, /MAILWARDEN_JOURNAL is invalid/],
    [{ MAILWARDEN_CONFIRM: "always" }, /MAILWARDEN_CONFIRM is invalid/],
    [{ MAILWARDEN_TOOLS: "bogus" }, /bogus/],
    [{ MAILWARDEN_TOOLS: "read,drafts", MAILWARDEN_DRAFT_CONFIRM: "no" }, /MAILWARDEN_DRAFT_CONFIRM is invalid/],
  ])("stops on %o", (env, message) => {
    expect(() => checkServerEnv(env)).toThrow(message);
  });

  it("reads the draft switches only with the drafts tier, as the tool layer does", () => {
    expect(() => checkServerEnv({ MAILWARDEN_DRAFT_CONFIRM: "no" })).not.toThrow();
  });
});

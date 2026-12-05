import { describe, it, expect } from "vitest";
import {
  authScopesForTiers,
  missingScopes,
  serverInstructions,
  ALL_TIERS,
  DEFAULT_TIERS,
  draftsEnabled,
  GMAIL_READONLY,
  GMAIL_MODIFY,
  GMAIL_MESSAGES_MODIFY,
  GMAIL_LABELS,
  GMAIL_SETTINGS_BASIC,
  grantCanSend,
  type ToolTier,
} from "../src/tiers.js";

const tiers = (...t: ToolTier[]) => new Set(t);

describe("serverInstructions — what a tool-search client reads before it ever lists our tools", () => {
  // The whole input space: every subset of the four tiers (2^4 = 16), the empty set included.
  const everyCombo: ToolTier[][] = Array.from({ length: 1 << ALL_TIERS.length }, (_, mask) =>
    ALL_TIERS.filter((_t, i) => mask & (1 << i)),
  );

  it.each(everyCombo.map((c) => [c.join("+") || "(none)", c] as const))(
    "tiers %s: under 2 KB in BYTES (the text has non-ASCII dashes) and in characters",
    (_n, c) => {
      const s = serverInstructions(tiers(...c));
      expect(Buffer.byteLength(s, "utf8")).toBeLessThan(2048);
      expect(s.length).toBeLessThan(2000);
    },
  );

  it.each(everyCombo.map((c) => [c.join("+") || "(none)", c] as const))(
    "tiers %s: mentions snooze/unsubscribe only with manage, filters only with filters, get_profile only with read",
    (_n, c) => {
      const s = serverInstructions(tiers(...c));
      expect(/snooze/i.test(s)).toBe(c.includes("manage"));
      expect(/unsubscribe/i.test(s)).toBe(c.includes("manage"));
      expect(/Gmail filters/.test(s)).toBe(c.includes("filters"));
      expect(/get_profile/.test(s)).toBe(c.includes("read"));
      expect(/search and read mail/.test(s)).toBe(c.includes("read"));
      expect(/draft/i.test(s)).toBe(c.includes("drafts"));
    },
  );

  it("always states the two invariants an agent must know: no send, no permanent delete", () => {
    for (const t of [tiers(), tiers("read"), tiers(...DEFAULT_TIERS)]) {
      const s = serverInstructions(t);
      expect(s).toMatch(/NO compose\/reply\/forward\/send tools/);
      expect(s).toMatch(/no permanent delete \(trash only\)/);
      expect(s).toMatch(/nothing is cached/);
    }
  });

  it("with the drafts tier, says drafts are saved and still that nothing sends", () => {
    for (const t of [tiers("drafts"), tiers(...ALL_TIERS)]) {
      const s = serverInstructions(t);
      expect(s).not.toMatch(/NO compose/);
      expect(s).toMatch(/nothing here SENDS/);
      expect(s).toMatch(/no send tools/);
      // Forwarding exists as a draft since 0.31.0: the instructions must not tell the model not to look.
      expect(s).not.toMatch(/send\/forward tools/);
      expect(s).toMatch(/forward a mail as a draft/);
      expect(s).toMatch(/forwarded/);
      expect(s).toMatch(/no permanent delete \(trash only\)/);
      expect(s).toMatch(/write reply drafts/);
    }
    expect(serverInstructions(tiers(...DEFAULT_TIERS))).not.toMatch(/draft/i);
  });

  it("advertises only what the enabled tiers can do — a read-only deployment must not promise snooze", () => {
    const readOnly = serverInstructions(tiers("read"));
    expect(readOnly).toMatch(/search and read mail/);
    expect(readOnly).toMatch(/get_profile/);
    expect(readOnly).not.toMatch(/snooze/i); // neither as a job nor as a "use when" trigger
    expect(readOnly).not.toMatch(/Gmail filters/);

    const full = serverInstructions(tiers(...ALL_TIERS));
    expect(full).toMatch(/snooze a thread/);
    expect(full).toMatch(/unsubscribe/);
    expect(full).toMatch(/Gmail filters/);
  });

  it("does not point at get_profile when the read tier (which owns it) is off", () => {
    expect(serverInstructions(tiers("manage"))).not.toMatch(/get_profile/);
    expect(serverInstructions(tiers())).toMatch(/No tools are enabled/);
  });
});

describe("authScopesForTiers", () => {
  it("requests a set that cannot send for the default (read, manage, filters) — gmail.modify until 0.36.0", () => {
    expect(authScopesForTiers(tiers("read", "manage", "filters"))).toEqual([
      GMAIL_READONLY,
      GMAIL_MESSAGES_MODIFY,
      GMAIL_LABELS,
      GMAIL_SETTINGS_BASIC,
    ]);
    expect(grantCanSend(authScopesForTiers(tiers("read", "manage", "filters")))).toBe(false);
  });

  it("drops to read-only for a read-only surface", () => {
    expect(authScopesForTiers(tiers("read"))).toEqual([GMAIL_READONLY]);
  });

  it("uses readonly + messages.modify + labels for manage, never gmail.modify", () => {
    expect(authScopesForTiers(tiers("read", "manage"))).toEqual([GMAIL_READONLY, GMAIL_MESSAGES_MODIFY, GMAIL_LABELS]);
    expect(authScopesForTiers(tiers("manage"))).toEqual([GMAIL_READONLY, GMAIL_MESSAGES_MODIFY, GMAIL_LABELS]);
  });

  it("only the drafts tier asks for a scope that can send", () => {
    for (const t of [["read"], ["manage"], ["filters"], ["read", "manage", "filters"]] as const) {
      expect(grantCanSend(authScopesForTiers(tiers(...t)))).toBe(false);
    }
    expect(grantCanSend(authScopesForTiers(tiers("read", "manage", "drafts")))).toBe(true);
  });

  it("knows every scope Google accepts for sending, not only the one mailwarden asks for", () => {
    for (const s of ["gmail.modify", "gmail.send", "gmail.compose"]) {
      expect(grantCanSend([GMAIL_READONLY, `https://www.googleapis.com/auth/${s}`])).toBe(true);
    }
    expect(grantCanSend(["https://mail.google.com/"])).toBe(true);
    expect(grantCanSend([GMAIL_READONLY, GMAIL_MESSAGES_MODIFY, GMAIL_LABELS, GMAIL_SETTINGS_BASIC])).toBe(false);
  });

  it("lets a gmail.modify token from before 0.36.0 cover the manage tier", () => {
    expect(missingScopes([GMAIL_MODIFY], authScopesForTiers(tiers("read", "manage")))).toEqual([]);
    expect(missingScopes([GMAIL_READONLY, GMAIL_LABELS], authScopesForTiers(tiers("manage")))).toEqual([GMAIL_MESSAGES_MODIFY]);
  });

  it("needs modify for the drafts tier, also without manage — read+drafts loses gmail.readonly", () => {
    expect(authScopesForTiers(tiers("read", "drafts"))).toEqual([GMAIL_MODIFY]);
    expect(authScopesForTiers(tiers("drafts"))).toEqual([GMAIL_MODIFY]);
    expect(authScopesForTiers(tiers(...ALL_TIERS))).toEqual([GMAIL_MODIFY, GMAIL_SETTINGS_BASIC]);
  });

  it("adds settings.basic only for the filters tier, over a readable base", () => {
    // create_filter creates labels and, with applyToExisting, labels existing mail: the manage set.
    expect(authScopesForTiers(tiers("read", "filters"))).toEqual([GMAIL_READONLY, GMAIL_MESSAGES_MODIFY, GMAIL_LABELS, GMAIL_SETTINGS_BASIC]);
    // filters-only still keeps a base read scope so the post-consent smoke test works
    expect(authScopesForTiers(tiers("filters"))).toEqual([GMAIL_READONLY, GMAIL_MESSAGES_MODIFY, GMAIL_LABELS, GMAIL_SETTINGS_BASIC]);
  });
});

describe("missingScopes — capability containment, not string equality", () => {
  it("treats gmail.modify as covering gmail.readonly", () => {
    expect(missingScopes([GMAIL_MODIFY], [GMAIL_READONLY])).toEqual([]);
    expect(missingScopes([GMAIL_MODIFY, GMAIL_SETTINGS_BASIC], [GMAIL_READONLY])).toEqual([]);
  });

  it("does not invent the reverse implication (readonly cannot cover modify)", () => {
    expect(missingScopes([GMAIL_READONLY], [GMAIL_MODIFY])).toEqual([GMAIL_MODIFY]);
  });

  it("reports each genuinely missing scope", () => {
    expect(missingScopes([GMAIL_READONLY], [GMAIL_READONLY, GMAIL_SETTINGS_BASIC])).toEqual([
      GMAIL_SETTINGS_BASIC,
    ]);
    expect(missingScopes([], [GMAIL_MODIFY])).toEqual([GMAIL_MODIFY]);
  });

  it("is satisfied by an exact grant", () => {
    expect(missingScopes([GMAIL_MODIFY, GMAIL_SETTINGS_BASIC], [GMAIL_MODIFY, GMAIL_SETTINGS_BASIC])).toEqual([]);
  });
});

describe("the drafts tier is opt-in only", () => {
  it("is known but not a default tier", () => {
    expect(ALL_TIERS).toContain("drafts");
    expect(DEFAULT_TIERS).not.toContain("drafts");
  });

  it("draftsEnabled is true only when MAILWARDEN_TOOLS names it, and fails closed", () => {
    expect(draftsEnabled({})).toBe(false);
    expect(draftsEnabled({ MAILWARDEN_READONLY: "1" })).toBe(false);
    expect(draftsEnabled({ MAILWARDEN_TOOLS: "read,manage,filters" })).toBe(false);
    expect(draftsEnabled({ MAILWARDEN_TOOLS: "read, Drafts" })).toBe(true);
    // An invalid value stops the server at startup; the egress guard must not read it as "on".
    expect(draftsEnabled({ MAILWARDEN_TOOLS: "drafts,bogus" })).toBe(false);
    expect(draftsEnabled({ MAILWARDEN_TOOLS: "" })).toBe(false);
  });
});

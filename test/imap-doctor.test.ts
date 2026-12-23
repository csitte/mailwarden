import { afterEach, describe, expect, it, vi } from "vitest";
import { applyImapToolDefault, buildImapReport, resolveImapTiers, runImapDoctor, type ImapDoctorInputs } from "../src/imap/doctor.js";
import { fakeImap } from "./imap-fake.js";

describe("IMAP tools default", () => {
  it("takes the read tier when MAILWARDEN_TOOLS is unset, and leaves a set value alone", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(applyImapToolDefault(env)).toBe(true);
    expect([...resolveImapTiers(env)]).toEqual(["read"]);
    const set: NodeJS.ProcessEnv = { MAILWARDEN_TOOLS: "read,manage" };
    expect(applyImapToolDefault(set)).toBe(false);
    expect([...resolveImapTiers(set)]).toEqual(["read", "manage"]);
  });

  it("refuses a tier IMAP does not offer, naming it", () => {
    expect(() => resolveImapTiers({ MAILWARDEN_TOOLS: "read,filters" })).toThrow(/remove filters/);
    // Without the IMAP default, the Gmail default would fail the same way.
    expect(() => resolveImapTiers({})).toThrow(/filters/);
  });
});

const base = (over: Partial<ImapDoctorInputs> = {}): ImapDoctorInputs => ({
  name: "gmx",
  config: { ok: true, host: "imap.example", port: 993, user: "me@example.org", authservId: "example.org" },
  tiers: { ok: true, tiers: new Set(["read", "manage"]), defaulted: false },
  password: { ok: true },
  login: { ok: true, capabilities: ["IMAP4REV1", "MOVE", "LITERAL-"], roles: ["inbox", "archive", "trash", "sent"] },
  ...over,
});
const status = (checks: ReturnType<typeof buildImapReport>) => Object.fromEntries(checks.map((c) => [c.name, c.status]));

describe("IMAP --check report", () => {
  it("is all green for a server that offers what the tools need", () => {
    expect(Object.values(status(buildImapReport(base())))).toEqual(Array(9).fill("ok"));
  });

  it("fails without MOVE only when the manage tier is on", () => {
    const login = { ok: true as const, capabilities: ["IMAP4REV1"], roles: ["inbox"] };
    const manage = status(buildImapReport(base({ login })));
    expect(manage.MOVE).toBe("fail");
    expect(manage["Archive folder"]).toBe("warn");
    expect(manage.Search).toBe("warn");
    const read = status(buildImapReport(base({ login, tiers: { ok: true, tiers: new Set(["read"]), defaulted: true } })));
    expect(read.MOVE).toBe("warn");
    expect(read["Archive folder"]).toBe("ok");
  });

  it("names the setup command for a missing password and a refused login, and skips what it could not try", () => {
    const missing = buildImapReport(base({ password: { ok: false, error: "No password in the keystore" }, login: null }));
    expect(status(missing)).toEqual({ "Account file": "ok", Tools: "ok", Password: "fail", "SPF/DKIM/DMARC": "ok" });
    const refused = buildImapReport(base({ login: { ok: false, error: "NO authentication failed" } }));
    expect(refused.find((c) => c.name === "Login")!.detail).toMatch(/--imap-setup gmx --host imap\.example --user me@example\.org/);
  });

  it("warns that SPF/DKIM/DMARC is not read without an authserv-id", () => {
    const c = buildImapReport(base({ config: { ok: true, host: "imap.example", port: 993, user: "me@example.org" } })).find((x) => x.name === "SPF/DKIM/DMARC")!;
    expect(c.status).toBe("warn");
    expect(c.detail).toMatch(/--authserv-id/);
  });
});

describe("IMAP --check against a server", () => {
  afterEach(() => vi.restoreAllMocks());
  const account = (secret: string) => () => ({
    endpoint: { host: "imap.example", port: 993, user: "me@example.org" },
    credential: async () => ({ kind: "password" as const, secret }),
  });

  it("logs in read-only, reads the folder roles and reports ready", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((s: string) => void lines.push(s));
    const fake = fakeImap({
      folders: [
        { name: "INBOX", attrs: [], messages: [] },
        { name: "Archiv", attrs: ["\\Archive"], messages: [] },
        { name: "Papierkorb", attrs: ["\\Trash"], messages: [] },
      ],
    });
    const env: NodeJS.ProcessEnv = {};
    expect(await runImapDoctor("gmx", env, { connector: fake.connector, load: account("pw") })).toBe(0);
    expect(fake.commands.some((c) => /^(SELECT|EXAMINE|UID|STORE)/.test(c))).toBe(false);
    expect(fake.commands.at(-1)).toBe("LOGOUT");
    const out = lines.join("\n");
    expect(out).toMatch(/Archive folder: found/);
    expect(out).toMatch(/Tools: read \(the default/);
    expect(env.MAILWARDEN_TOOLS).toBe("read");
  });

  it("exits 1 when the server refuses the password", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = fakeImap({ folders: [], password: "right" });
    expect(await runImapDoctor("gmx", { MAILWARDEN_TOOLS: "read" }, { connector: fake.connector, load: account("wrong") })).toBe(1);
  });
});

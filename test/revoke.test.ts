import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { revokeOutcome } from "../src/auth.js";
import { resetFakeKeyStore, type FakeKeyStore } from "./fake-keystore.js";

const mocks = vi.hoisted(() => ({ runConsentFlow: vi.fn() }));
vi.mock("../src/consent.js", () => ({ runConsentFlow: mocks.runConsentFlow }));

describe("revokeOutcome (pure)", () => {
  it("reads 200 as revoked", () => {
    expect(revokeOutcome(200, "{}")).toBe("revoked");
    expect(revokeOutcome(200, "")).toBe("revoked");
  });

  it("reads 400 invalid_token as nothing left at Google", () => {
    expect(revokeOutcome(400, '{"error": "invalid_token", "error_description": "Token expired or revoked"}')).toBe(
      "already-invalid",
    );
  });

  // Anything that proves nothing about the grant keeps the local token: deleting it would leave the
  // user without the one thing that can still revoke a grant that may well stand.
  it.each([
    [400, '{"error": "invalid_request"}'],
    [400, "invalid_token"],
    [400, ""],
    [401, '{"error": "invalid_token"}'],
    [429, '{"error": "rate_limit_exceeded"}'],
    [500, ""],
    [503, '{"error": "invalid_token"}'],
  ])("reads %i %s as failed", (status, body) => {
    expect(revokeOutcome(status, body)).toBe("failed");
  });
});

describe("revokeStoredToken", () => {
  let tmp: string;
  let ks: FakeKeyStore;

  beforeEach(async () => {
    ks = resetFakeKeyStore();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mw-revoke-"));
    await fs.writeFile(
      path.join(tmp, "credentials.json"),
      JSON.stringify({ installed: { client_id: "cid", client_secret: "cs", redirect_uris: ["http://localhost"] } }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
    mocks.runConsentFlow.mockReset();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function fresh(env: Record<string, string> = {}) {
    vi.resetModules();
    vi.stubEnv("MAILWARDEN_DIR", tmp);
    vi.stubEnv("MAILWARDEN_KEYSTORE", "auto");
    vi.stubEnv("MAILWARDEN_ACCOUNT", "");
    vi.stubEnv("MAILWARDEN_TOKEN_PASSPHRASE", "");
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    return await import("../src/auth.js");
  }
  const file = (name = "token.json") => path.join(tmp, name);
  const exists = (p: string) => fs.access(p).then(() => true, () => false);
  const plaintext = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "cs", refresh_token: "rt-secret", ...extra });
  const ok = () => vi.fn(async (_t: string) => ({ status: 200, body: "{}" }));

  it("revokes at Google first, then deletes the file and its keystore key", async () => {
    mocks.runConsentFlow.mockResolvedValue({ refresh_token: "fresh-rt" });
    await (await fresh()).getAuth(true);
    const { keyId } = JSON.parse(await fs.readFile(file(), "utf8"));
    expect(ks.entries.has(keyId)).toBe(true);

    const post = vi.fn(async (_t: string) => {
      // The order is the promise: at the moment Google is asked, nothing local is gone yet.
      expect(await exists(file())).toBe(true);
      expect(ks.entries.has(keyId)).toBe(true);
      return { status: 200, body: "{}" };
    });
    const report = await (await fresh()).revokeStoredToken(post);

    expect(post).toHaveBeenCalledWith("fresh-rt");
    expect(report).toMatchObject({ file: file(), outcome: "revoked", keyRemoved: true });
    expect(await exists(file())).toBe(false);
    expect(ks.entries.has(keyId)).toBe(false);
  });

  it("reports the address recorded with the token", async () => {
    await fs.writeFile(file(), plaintext({ email: "me@example.com" }));
    const report = await (await fresh()).revokeStoredToken(ok());
    expect(report).toEqual({ file: file(), email: "me@example.com", outcome: "revoked", keyRemoved: false, journal: null });
  });

  it("names the change journal it leaves behind", async () => {
    await fs.writeFile(file(), plaintext());
    await fs.writeFile(path.join(tmp, "journal.jsonl"), "");
    const report = await (await fresh()).revokeStoredToken(ok());
    expect(report.journal).toBe(path.join(tmp, "journal.jsonl"));
    expect(await exists(path.join(tmp, "journal.jsonl"))).toBe(true);
  });

  it("deletes the local token when Google says it is already invalid", async () => {
    await fs.writeFile(file(), plaintext());
    const post = vi.fn(async () => ({ status: 400, body: '{"error": "invalid_token"}' }));
    const report = await (await fresh()).revokeStoredToken(post);
    expect(report.outcome).toBe("already-invalid");
    expect(await exists(file())).toBe(false);
  });

  it("revokes the named account's token and leaves the default one alone", async () => {
    await fs.writeFile(file(), plaintext({ refresh_token: "default-rt" }));
    await fs.writeFile(file("token.work.json"), plaintext({ refresh_token: "work-rt" }));
    const post = ok();
    await (await fresh({ MAILWARDEN_ACCOUNT: "work" })).revokeStoredToken(post);
    expect(post).toHaveBeenCalledWith("work-rt");
    expect(await exists(file("token.work.json"))).toBe(false);
    expect(await exists(file())).toBe(true);
  });

  it("opens a passphrase-encrypted token with the passphrase", async () => {
    const auth = await fresh({ MAILWARDEN_TOKEN_PASSPHRASE: "pw" });
    await fs.writeFile(file(), JSON.stringify(auth.encryptToken(plaintext(), "pw")));
    const post = ok();
    await (await fresh({ MAILWARDEN_TOKEN_PASSPHRASE: "pw" })).revokeStoredToken(post);
    expect(post).toHaveBeenCalledWith("rt-secret");
    expect(await exists(file())).toBe(false);
  });

  describe("keeps everything when the revocation did not happen", () => {
    it.each([
      ["Google cannot be reached", async () => Promise.reject(new Error("getaddrinfo ENOTFOUND")), /Could not reach Google/],
      ["Google answers 503", async () => ({ status: 503, body: "" }), /HTTP 503\)/],
      ["Google refuses the request", async () => ({ status: 400, body: '{"error": "invalid_request"}' }), /HTTP 400, invalid_request/],
    ] as const)("%s", async (_n, post, said) => {
      mocks.runConsentFlow.mockResolvedValue({ refresh_token: "fresh-rt" });
      await (await fresh()).getAuth(true);
      const before = await fs.readFile(file(), "utf8");
      const keys = [...ks.entries.keys()];

      const err = await (await fresh()).revokeStoredToken(post).catch((e: unknown) => e);
      expect((err as Error).name).toBe("CliError");
      expect((err as Error).message).toMatch(said);
      expect((err as Error).message).toMatch(/Nothing was deleted/);
      expect((err as Error).message).not.toContain("fresh-rt");
      expect(await fs.readFile(file(), "utf8")).toBe(before);
      expect([...ks.entries.keys()]).toEqual(keys);
    });

    it("does not quote Google's description, only its error code", async () => {
      await fs.writeFile(file(), plaintext());
      const post = async () => ({ status: 400, body: '{"error": "invalid_request", "error_description": "token rt-secret bad"}' });
      const err = (await (await fresh()).revokeStoredToken(post).catch((e: unknown) => e)) as Error;
      expect(err.message).not.toContain("rt-secret");
    });
  });

  it("refuses without a token file, and names the --account form", async () => {
    const post = ok();
    const err = (await (await fresh()).revokeStoredToken(post).catch((e: unknown) => e)) as Error;
    expect((err as Error).name).toBe("CliError");
    expect(err.message).toMatch(/nothing to revoke here \(a named account is revoked with `--revoke --account <name>`\)/);
    expect(post).not.toHaveBeenCalled();
  });

  it("refuses a file without a refresh token and keeps it", async () => {
    await fs.writeFile(file(), JSON.stringify({ type: "authorized_user", client_id: "cid" }));
    const post = ok();
    const err = (await (await fresh()).revokeStoredToken(post).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/holds no refresh token/);
    expect(post).not.toHaveBeenCalled();
    expect(await exists(file())).toBe(true);
  });

  it("refuses a passphrase-encrypted token without the passphrase, before asking Google", async () => {
    const auth = await fresh();
    await fs.writeFile(file(), JSON.stringify(auth.encryptToken(plaintext(), "pw")));
    const post = ok();
    const err = (await (await fresh()).revokeStoredToken(post).catch((e: unknown) => e)) as Error;
    expect((err as Error).name).toBe("CliError");
    expect(err.message).toMatch(/MAILWARDEN_TOKEN_PASSPHRASE is not set/);
    expect(post).not.toHaveBeenCalled();
    expect(await exists(file())).toBe(true);
  });
});

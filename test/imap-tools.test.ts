import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { registerTools } from "../src/tools.js";
import { enterImapMode, leaveDemoModeForTests } from "../src/source.js";

// The tool descriptions are what the model reads: on an IMAP mailbox they must describe what the
// IMAP adapter does, not what Gmail does.
async function descriptions(imap: boolean): Promise<Map<string, string>> {
  vi.stubEnv("MAILWARDEN_TOOLS", "read,manage");
  if (imap) {
    enterImapMode("t", { endpoint: { host: "imap.example", port: 993, user: "me@example.com" }, credential: async () => ({ kind: "password", secret: "x" }) }, true);
  }
  const server = new McpServer({ name: "mailwarden", version: "0.0.0" });
  registerTools(server);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? ""]));
}

afterEach(() => {
  leaveDemoModeForTests();
  vi.unstubAllEnvs();
});

describe("tool descriptions on an IMAP mailbox", () => {
  it("describe the IMAP trash, untrash and authentication report, not Gmail's", async () => {
    const d = await descriptions(true);
    expect(d.get("trash")).toMatch(/provider empties that folder/);
    expect(d.get("trash")).not.toMatch(/30 days/);
    expect(d.get("untrash")).toMatch(/sent folder/);
    expect(d.get("untrash")).not.toMatch(/user labels are preserved/);
    expect(d.get("get_thread")).toMatch(/the mail provider's own report/);
    expect(d.get("get_thread")).not.toMatch(/only Gmail's own report/);
    expect(d.get("get_thread")).toMatch(/no report from the mail provider/);
    expect(d.get("get_thread")).not.toMatch(/report from Gmail/);
  });

  it("keep Gmail's wording on Gmail", async () => {
    const d = await descriptions(false);
    expect(d.get("trash")).toMatch(/30 days, then Gmail deletes it permanently/);
    expect(d.get("untrash")).toMatch(/user labels are preserved/);
    expect(d.get("get_thread")).toMatch(/only Gmail's own report \(`mx\.google\.com`\) is ever read/);
  });
});

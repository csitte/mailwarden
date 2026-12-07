import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { registerTools } from "../src/tools.js";
import { getAuth } from "../src/auth.js";
import { Gmail } from "../src/gmail.js";
import { readJournal, runJournaled, setJournalFile } from "../src/journal.js";

const dirs = vi.hoisted(() => ({ current: "" }));

vi.mock("../src/auth.js", () => ({
  getAuth: vi.fn(),
  hasFilterScope: vi.fn(() => undefined),
  readGrantedScopes: vi.fn(() => undefined),
  activeAccount: vi.fn(() => null),
  get CONFIG_DIR() {
    return dirs.current;
  },
}));

/** A mailbox that remembers: threads of messages with label ids, and a count of every call. */
function mailbox(threads: Record<string, Record<string, string[]>>) {
  const labels = new Map<string, Set<string>>();
  const threadOf = new Map<string, string>();
  for (const [t, msgs] of Object.entries(threads)) {
    for (const [m, l] of Object.entries(msgs)) {
      labels.set(m, new Set(l));
      threadOf.set(m, t);
    }
  }
  const calls: string[] = [];
  const inThread = (t: string) => [...threadOf].filter(([, x]) => x === t).map(([m]) => m);
  const change = (ids: string[], add: string[] = [], remove: string[] = []) => {
    for (const id of ids) {
      const s = labels.get(id);
      if (!s) continue;
      // As Gmail does (measured 5 Dec 2026): moving a message into the trash takes INBOX and SPAM off.
      if (add.includes("TRASH") && !s.has("TRASH")) {
        s.delete("INBOX");
        s.delete("SPAM");
      }
      add.forEach((l) => s.add(l));
      remove.forEach((l) => s.delete(l));
    }
  };
  const api = {
    users: {
      threads: {
        get: async ({ id }: { id: string }) => {
          calls.push(`threads.get ${id}`);
          return { data: { id, messages: inThread(id).map((m) => ({ id: m, threadId: id, labelIds: [...labels.get(m)!] })) } };
        },
        modify: async ({ id, requestBody }: { id: string; requestBody: { addLabelIds: string[]; removeLabelIds: string[] } }) => {
          calls.push(`threads.modify ${id}`);
          change(inThread(id), requestBody.addLabelIds, requestBody.removeLabelIds);
          return { data: {} };
        },
      },
      messages: {
        batchModify: async ({ requestBody }: { requestBody: { ids: string[]; addLabelIds: string[]; removeLabelIds: string[] } }) => {
          calls.push(`messages.batchModify ${requestBody.ids.join(",")}`);
          change(requestBody.ids, requestBody.addLabelIds, requestBody.removeLabelIds);
          return { data: {} };
        },
      },
      labels: {
        list: async () => ({
          data: {
            labels: [
              { id: "INBOX", name: "INBOX", type: "system" },
              { id: "UNREAD", name: "UNREAD", type: "system" },
              { id: "Label_9", name: "Projects", type: "user" },
              { id: "Label_M", name: "MCP/Composed", type: "user" },
            ],
          },
        }),
      },
    },
  };
  return { api, calls, labels: (m: string) => [...labels.get(m)!].sort(), hand: change };
}

async function connect() {
  const server = new McpServer({ name: "mailwarden", version: "0.0.0" });
  registerTools(server);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

const call = async (client: Client, name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent: any; content: any };

beforeEach(() => {
  dirs.current = mkdtempSync(path.join(os.tmpdir(), "mw-undo-since-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  setJournalFile(undefined);
});

describe("journal off (the default)", () => {
  it("registers no undo_since, reads nothing extra and writes no file", async () => {
    const box = mailbox({ t1: { m1: ["INBOX"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain("undo_since");
    await call(client, "archive", { threadId: "t1" });
    expect(box.calls).toEqual(["threads.modify t1"]);
    expect(existsSync(path.join(dirs.current, "journal.jsonl"))).toBe(false);
  });

  it("stops the start on a value that is not 1 or 0", async () => {
    vi.stubEnv("MAILWARDEN_JOURNAL", "yes");
    expect(() => registerTools(new McpServer({ name: "m", version: "0" }))).toThrow(/MAILWARDEN_JOURNAL is invalid/);
  });

  it("is not registered without the manage tier, which has nothing to undo", async () => {
    vi.stubEnv("MAILWARDEN_JOURNAL", "1");
    vi.stubEnv("MAILWARDEN_TOOLS", "read");
    const client = await connect();
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("undo_since");
  });
});

describe("journal on", () => {
  beforeEach(() => vi.stubEnv("MAILWARDEN_JOURNAL", "1"));

  it("records an archive as its exact inverse, ids and labels only", async () => {
    // m2 was already out of the inbox: archiving changed nothing for it, so nothing to undo there.
    const box = mailbox({ t1: { m1: ["INBOX", "UNREAD"], m2: ["Label_9"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "archive", { threadId: "t1" });
    const file = path.join(dirs.current, "journal.jsonl");
    const [e] = readJournal(file);
    expect(e).toMatchObject({ tool: "archive", ops: [{ kind: "labels", add: ["INBOX"], remove: [], messageIds: ["m1"], threadIds: ["t1"] }] });
    expect(readFileSync(file, "utf8")).not.toMatch(/subject|from|snippet/i);
  });

  it("previews without changing anything, then reverts with apply:true", async () => {
    const box = mailbox({ t1: { m1: ["INBOX"] }, t2: { m2: ["INBOX", "UNREAD"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "archive", { threadId: "t1" });
    await call(client, "mark_read", { threadId: "t2" });

    const preview = await call(client, "undo_since", { since: "1h" });
    expect(preview.isError).toBeFalsy();
    expect(preview.structuredContent).toMatchObject({
      applied: false,
      revert: { messages: 2, untrashThreads: 0, trashThreads: 0 },
      changedSinceCount: 0,
    });
    // Newest first, said as what the call did, with label names.
    expect(preview.structuredContent.entries.map((e: any) => [e.tool, e.removed])).toEqual([
      ["mark_read", ["UNREAD"]],
      ["archive", ["INBOX"]],
    ]);
    expect(box.labels("m1")).toEqual([]);

    const done = await call(client, "undo_since", { since: "1h", apply: true });
    expect(done.structuredContent).toMatchObject({ applied: true, submittedMessages: 2, failed: [] });
    expect(box.labels("m1")).toEqual(["INBOX"]);
    expect(box.labels("m2")).toEqual(["INBOX", "UNREAD"]);
    // undo_since's own writes are not recorded.
    expect(readJournal(path.join(dirs.current, "journal.jsonl")).map((e) => e.tool)).toEqual(["archive", "mark_read"]);
  });

  it("leaves alone what was changed by hand since, and is a no-op the second time", async () => {
    const box = mailbox({ t1: { m1: ["INBOX"] }, t2: { m2: ["INBOX"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "archive", { threadId: "t1" });
    await call(client, "archive", { threadId: "t2" });
    box.hand(["m2"], ["INBOX", "Label_9"]); // the user put m2 back and labelled it

    const done = await call(client, "undo_since", { since: "1h", apply: true });
    // m2 is already back in the inbox: nothing to do, and said so rather than called "changed".
    expect(done.structuredContent).toMatchObject({ changedSince: [], alreadyBack: 1, submittedMessages: 1 });
    expect(box.labels("m1")).toEqual(["INBOX"]);
    expect(box.labels("m2")).toEqual(["INBOX", "Label_9"]);

    const again = await call(client, "undo_since", { since: "1h", apply: true });
    expect(again.structuredContent).toMatchObject({
      revert: { messages: 0 },
      submittedMessages: 0,
      changedSinceCount: 0,
      alreadyBack: 2,
    });
  });

  it("takes a trashed thread out of the trash", async () => {
    const box = mailbox({ t1: { m1: ["INBOX"], m2: ["INBOX"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "trash", { threadId: "t1" });
    expect(box.labels("m1")).toContain("TRASH");
    const done = await call(client, "undo_since", { since: "1h", apply: true });
    expect(done.structuredContent).toMatchObject({ revert: { untrashThreads: 1 }, failed: [] });
    expect(box.labels("m1")).toEqual(["INBOX"]);
    // Out of the trash by the TRASH label: the last modify of t1 is the untrash.
    expect(box.calls.filter((c) => c === "threads.modify t1")).toHaveLength(2);
  });

  it("puts INBOX back on a message it takes out of the trash, which the trash took off", async () => {
    const box = mailbox({ t1: { m1: ["INBOX", "UNREAD"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "trash", { threadId: "t1" });
    expect(box.labels("m1")).toEqual(["TRASH", "UNREAD"]);
    const done = await call(client, "undo_since", { since: "1h", apply: true });
    expect(done.structuredContent).toMatchObject({ revert: { untrashThreads: 1, messages: 1 }, failed: [] });
    expect(box.labels("m1")).toEqual(["INBOX", "UNREAD"]);
  });

  it("leaves a message that was in the trash before the trash where it was", async () => {
    const box = mailbox({ t1: { m1: ["TRASH"], m2: ["INBOX"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "trash", { threadId: "t1" });
    const done = await call(client, "undo_since", { since: "1h", apply: true });
    expect(done.structuredContent).toMatchObject({ revert: { untrashThreads: 0, trashThreads: 0 }, failed: [] });
    expect(box.labels("m1")).toEqual(["TRASH"]);
    expect(box.labels("m2")).toEqual(["INBOX"]);
  });

  it("puts a mixed thread back as it was: inbox, spam, and what was in the trash before", async () => {
    // The thread of the --trash-mixed measurement, draft apart.
    const box = mailbox({ t1: { m1: ["INBOX", "UNREAD"], m2: ["SPAM"], m3: ["TRASH"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "trash", { threadId: "t1" });
    expect([box.labels("m1"), box.labels("m2"), box.labels("m3")]).toEqual([["TRASH", "UNREAD"], ["TRASH"], ["TRASH"]]);
    const done = await call(client, "undo_since", { since: "1h", apply: true });
    expect(done.structuredContent).toMatchObject({ failed: [] });
    expect(box.labels("m1")).toEqual(["INBOX", "UNREAD"]);
    expect(box.labels("m2")).toEqual(["SPAM"]);
    expect(box.labels("m3")).toEqual(["TRASH"]);
  });

  it("puts back in the trash only the messages an untrash took out", async () => {
    const box = mailbox({ t1: { m1: ["TRASH"], m2: ["Label_9"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "untrash", { threadId: "t1" });
    expect(box.labels("m1")).toEqual([]);
    const done = await call(client, "undo_since", { since: "1h", apply: true });
    expect(done.structuredContent).toMatchObject({ revert: { trashThreads: 0, messages: 1 }, failed: [] });
    expect(box.labels("m1")).toEqual(["TRASH"]);
    expect(box.labels("m2")).toEqual(["Label_9"]);
  });

  it("goes on past a step it may not take, and names it in failed", async () => {
    // A bulk change took the draft mark off m1 and archived m2; the mark is never set back.
    const box = mailbox({ t1: { m1: [] }, t2: { m2: [] } });
    (getAuth as any).mockResolvedValue(box.api);
    const file = path.join(dirs.current, "journal.jsonl");
    writeFileSync(
      file,
      JSON.stringify({
        at: new Date().toISOString(),
        tool: "bulk_modify",
        ops: [
          { kind: "labels", add: ["Label_M"], remove: [], messageIds: ["m1"], threadIds: ["t1"] },
          { kind: "labels", add: ["INBOX"], remove: [], messageIds: ["m2"], threadIds: ["t2"] },
        ],
      }) + "\n",
    );
    const client = await connect();
    const done = await call(client, "undo_since", { since: "1h", apply: true });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent.failed).toEqual([{ ids: ["m1"], error: expect.stringMatching(/draft/i) }]);
    expect(box.labels("m2")).toEqual(["INBOX"]);
  });

  it("only looks at changes since the given time", async () => {
    const box = mailbox({ t1: { m1: ["INBOX"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    await call(client, "archive", { threadId: "t1" });
    const future = await call(client, "undo_since", { since: new Date(Date.now() + 60_000).toISOString() });
    expect(future.isError).toBe(true);
    const none = await call(client, "undo_since", { since: "0m" });
    expect(none.structuredContent).toMatchObject({ entries: [], revert: { messages: 0 } });
  });

  it("refuses a since it cannot read", async () => {
    (getAuth as any).mockResolvedValue(mailbox({}).api);
    const client = await connect();
    const r = await call(client, "undo_since", { since: "this morning" });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/duration like 90m/);
  });
});

describe("Gmail.batchModifyMessages with the journal", () => {
  it("records the per-message inverse, also when refs carry no thread ids", async () => {
    const box = mailbox({ t1: { m1: ["INBOX"], m2: [] } });
    const file = path.join(dirs.current, "journal.jsonl");
    setJournalFile(file);
    const gmail = new Gmail(box.api as never);
    await runJournaled("undo_bulk_modify", () =>
      gmail.batchModifyMessages([{ id: "m1", threadId: "" }, { id: "m2", threadId: "" }], [], ["INBOX"], { verifyThreads: ["t1"] }),
    );
    expect(readJournal(file)[0].ops).toEqual([{ kind: "labels", add: ["INBOX"], remove: [], messageIds: ["m1"], threadIds: ["t1"] }]);
  });

  it("records a change of more than 500 messages as not undoable, without reading first", async () => {
    const box = mailbox({ t1: { m1: ["INBOX"] } });
    const file = path.join(dirs.current, "journal.jsonl");
    setJournalFile(file);
    const gmail = new Gmail(box.api as never);
    const refs = Array.from({ length: 501 }, (_, i) => ({ id: `x${i}`, threadId: `tx${i}` }));
    await runJournaled("bulk_modify", () => gmail.batchModifyMessages(refs, [], ["INBOX"]));
    expect(box.calls.filter((c) => c.startsWith("threads.get"))).toEqual([]);
    expect(readJournal(file)[0].notRecorded?.[0]).toMatch(/501 messages changed at once/);
  });
});

describe("undo_bulk_modify with the journal", () => {
  it("is recorded, although its steps name threads rather than messages' threads", async () => {
    vi.stubEnv("MAILWARDEN_JOURNAL", "1");
    const box = mailbox({ t1: { m1: [], m2: ["INBOX"] } });
    (getAuth as any).mockResolvedValue(box.api);
    const client = await connect();
    const r = await call(client, "undo_bulk_modify", { steps: [{ add: ["INBOX"], remove: [], messageIds: ["m1"], threadIds: ["t1"] }] });
    expect(r.isError).toBeFalsy();
    const [e] = readJournal(path.join(dirs.current, "journal.jsonl"));
    expect(e).toMatchObject({ tool: "undo_bulk_modify", ops: [{ kind: "labels", add: [], remove: ["INBOX"], messageIds: ["m1"] }] });
    expect(e.notRecorded).toBeUndefined();
  });
});

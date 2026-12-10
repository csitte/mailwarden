import { describe, it, expect, vi, afterEach, type Mock } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { gmail_v1 } from "@googleapis/gmail";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerTools } from "../src/tools.js";
import { getAuth } from "../src/auth.js";
import { Gmail, REACTION_MIME_TYPE, isReaction } from "../src/gmail.js";
import { ToolError } from "../src/cli.js";
import { DRAFT_LABEL, LEGACY_DRAFT_LABEL } from "../src/draft.js";
import { connect, defaultEra } from "./helpers/era-client.js";
import { resetSpentDialogStates } from "../src/dialog.js";

vi.mock("../src/auth.js", async (orig) => ({
  ...(await orig<typeof import("../src/auth.js")>()),
  getAuth: vi.fn(),
  hasFilterScope: vi.fn(() => undefined),
}));

afterEach(() => {
  resetSpentDialogStates();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const MARK = { id: "Label_mark", name: DRAFT_LABEL, type: "user" };
const LEGACY = { id: "Label_legacy", name: LEGACY_DRAFT_LABEL, type: "user" };

/** A mailbox with one thread and the calls a draft makes, recording what was written. */
function draftApi(opts: { labels?: unknown[]; failMark?: boolean; draftLabels?: string[]; threadTo?: string; aliases?: string[] } = {}) {
  const calls = { created: [] as any[], updated: [] as any[], batch: [] as any[], labelCreates: 0 };
  const api: any = {
    users: {
      getProfile: async () => ({ data: { emailAddress: "me@example.com" } }),
      labels: {
        list: async () => ({ data: { labels: opts.labels ?? [MARK] } }),
        create: async (r: any) => (calls.labelCreates++, { data: { id: "Label_new", ...r.requestBody } }),
      },
      threads: {
        get: async () => ({
          data: {
            messages: [
              {
                id: "m1",
                threadId: "t1",
                labelIds: ["INBOX"],
                payload: {
                  headers: [
                    { name: "From", value: "Ann <ann@example.org>" },
                    { name: "To", value: opts.threadTo ?? "me@example.com" },
                    { name: "Subject", value: "=?UTF-8?B?R3LDvMOfZQ==?=" },
                    { name: "Message-ID", value: "<m1@example.org>" },
                  ],
                },
              },
              { id: "d0", threadId: "t1", labelIds: ["DRAFT"], payload: { headers: [{ name: "From", value: "me@example.com" }] } },
            ],
          },
        }),
      },
      messages: {
        batchModify: async (r: any) => {
          if (opts.failMark) throw Object.assign(new Error("boom"), { status: 400 });
          calls.batch.push(r.requestBody);
          return {};
        },
      },
      settings: { sendAs: { list: async () => ({
            data: {
              sendAs: [
                { sendAsEmail: "me@example.com", isPrimary: true },
                ...(opts.aliases ?? []).map((a) => ({ sendAsEmail: a, verificationStatus: "accepted" })),
              ],
            },
          }) } },
      drafts: {
        create: async (r: any) => (calls.created.push(r.requestBody), { data: { id: "r1", message: { id: "dm1", threadId: r.requestBody.message.threadId ?? "tn" } } }),
        update: async (r: any) => (calls.updated.push(r), { data: { id: r.id, message: { id: "dm2", threadId: r.requestBody.message.threadId ?? "tn2" } } }),
        get: async (r: any) => ({
          data: {
            id: r.id,
            message: {
              id: "dm1",
              threadId: "t1",
              labelIds: opts.draftLabels ?? ["DRAFT", MARK.id],
              payload: {
                headers: [
                  { name: "To", value: "ann@example.org" },
                  { name: "Subject", value: "Re: Grüße" },
                  { name: "In-Reply-To", value: "<m1@example.org>" },
                  { name: "References", value: "<m1@example.org>" },
                ],
              },
            },
          },
        }),
      },
    },
  };
  return { api, calls };
}

describe("Gmail — draft calls", () => {
  it("creates without labelIds (Gmail refuses them there) and marks the draft's message afterwards", async () => {
    const { api, calls } = draftApi();
    const ref = await new Gmail(api as gmail_v1.Gmail).createDraft("To: a@example.com\r\n\r\nx", "t1");
    expect(calls.created[0].message.labelIds).toBeUndefined();
    expect(calls.created[0].message.threadId).toBe("t1");
    expect(Buffer.from(calls.created[0].message.raw, "base64url").toString()).toBe("To: a@example.com\r\n\r\nx");
    expect(calls.batch).toEqual([{ ids: ["dm1"], addLabelIds: ["Label_mark"] }]);
    expect(ref).toEqual({ draftId: "r1", messageId: "dm1", threadId: "t1", marked: true });
  });

  it("creates the mark label on first use", async () => {
    const { api, calls } = draftApi({ labels: [] });
    await new Gmail(api as gmail_v1.Gmail).createDraft("x");
    expect(calls.labelCreates).toBe(1);
    expect(calls.batch[0].addLabelIds).toEqual(["Label_new"]);
  });

  it("reports an unmarked draft instead of failing when the mark cannot be set", async () => {
    const { api } = draftApi({ failMark: true });
    const ref = await new Gmail(api as gmail_v1.Gmail).createDraft("x");
    expect(ref.marked).toBe(false);
    expect(ref.draftId).toBe("r1");
  });

  it("does not save a draft twice: a failure after which Gmail may have saved it is not retried", async () => {
    for (const err of [
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
      // Without a code: the general error mapper calls these retryable network errors, so they
      // must not reach it raw from a create.
      Object.assign(new Error("The operation was aborted"), { name: "AbortError" }),
      new Error("request timed out"),
      Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
      // In the backoff's own list; the wider check missed it once (grok-mailwarden L18).
      Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" }),
      Object.assign(new Error("bad gateway"), { status: 502 }),
      Object.assign(new Error("backend"), { status: 500 }),
    ]) {
      let creates = 0;
      const api: any = {
        users: {
          drafts: {
            create: async () => {
              creates++;
              throw err;
            },
          },
        },
      };
      const failure = await new Gmail(api as gmail_v1.Gmail).createDraft("x").catch((e) => e);
      expect(creates).toBe(1);
      expect(failure).toBeInstanceOf(ToolError);
      expect(failure.retryable).toBe(false);
      expect(failure.message).toMatch(/does not say whether Gmail saved it/);
      expect(failure.message).toMatch(/Drafts first/);
    }
  });

  it("retries a create that provably did nothing (refused connection, rate limit)", async () => {
    for (const err of [
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("too many"), { status: 429 }),
    ]) {
      let creates = 0;
      const { api } = draftApi();
      const create = api.users.drafts.create;
      api.users.drafts.create = async (args: unknown) => {
        if (creates++ === 0) throw err;
        return create(args);
      };
      const g = new Gmail(api as gmail_v1.Gmail);
      // The backoff sleeps for real here: one wait of about half a second.
      const ref = await g.createDraft("x");
      expect(creates).toBe(2);
      expect(ref.draftId).toBe("r1");
    }
  }, 10_000);

  it("a refused connection that outlasts its retries fails as a network error, not as 'look in Drafts first'", async () => {
    let creates = 0;
    const err = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const api: any = {
      users: {
        drafts: {
          create: async () => {
            creates++;
            throw err;
          },
        },
      },
    };
    // The backoff sleeps for real here: three waits, under three seconds together.
    const failure = await new Gmail(api as gmail_v1.Gmail).createDraft("x").catch((e) => e);
    expect(creates).toBeGreaterThan(1);
    expect(failure).toBe(err);
  }, 10_000);

  it("updates with the thread passed again and marks the new message id", async () => {
    const { api, calls } = draftApi();
    const ref = await new Gmail(api as gmail_v1.Gmail).updateDraft("r1", "x", "t1");
    expect(calls.updated[0]).toMatchObject({ id: "r1", requestBody: { message: { threadId: "t1" } } });
    expect(calls.batch).toEqual([{ ids: ["dm2"], addLabelIds: ["Label_mark"] }]);
    expect(ref.messageId).toBe("dm2");
  });

  it("knows a draft is its own only by the mark", async () => {
    const own = await new Gmail(draftApi().api).getDraft("r1");
    expect(own).toMatchObject({ ownedByMailwarden: true, trashed: false, subject: "Re: Grüße", inReplyTo: "<m1@example.org>" });
    const foreign = await new Gmail(draftApi({ draftLabels: ["DRAFT"] }).api).getDraft("r1");
    expect(foreign.ownedByMailwarden).toBe(false);
    const noLabel = await new Gmail(draftApi({ labels: [] }).api).getDraft("r1");
    expect(noLabel.ownedByMailwarden).toBe(false);
  });

  it("still owns a draft marked under the name from before 0.31.0, and re-marks it under the new one", async () => {
    const { api, calls } = draftApi({ labels: [MARK, LEGACY], draftLabels: ["DRAFT", LEGACY.id] });
    const g = new Gmail(api as gmail_v1.Gmail);
    expect((await g.getDraft("r1")).ownedByMailwarden).toBe(true);
    await g.updateDraft("r1", "x", "t1");
    expect(calls.batch).toEqual([{ ids: ["dm2"], addLabelIds: ["Label_mark"] }]);
    expect(calls.labelCreates).toBe(0);
  });

  it("the mark is MCP/Composed, and the old name is MCP/Drafts", () => {
    expect(DRAFT_LABEL).toBe("MCP/Composed");
    expect(LEGACY_DRAFT_LABEL).toBe("MCP/Drafts");
  });

  it("answers the newest message that is not a draft, decoding its subject", async () => {
    const { messageId, source } = await new Gmail(draftApi().api).replySource("t1");
    expect(messageId).toBe("m1");
    expect(source).toMatchObject({ from: "Ann <ann@example.org>", subject: "Grüße", messageId: "<m1@example.org>" });
    await expect(new Gmail(draftApi().api).replySource("t1", "nope")).rejects.toThrow(/not part of thread/);
    // Grok review N34: a draft named by id is no answered message either.
    await expect(new Gmail(draftApi().api).replySource("t1", "d0")).rejects.toThrow(/or it is a draft/);
  });

  it("never answers an emoji reaction: the newest real message is the one replied to", async () => {
    const { api } = draftApi();
    let asked: any;
    const reaction = (depth: number) => {
      let part: any = { mimeType: "text/vnd.google.email-reaction+json" };
      for (let i = 0; i < depth; i++) part = { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain" }, part] };
      return part;
    };
    for (const depth of [0, 1, 2]) {
      api.users.threads.get = async (r: any) => {
        asked = r;
        return {
          data: {
            messages: [
              { id: "m1", threadId: "t1", labelIds: ["INBOX"], payload: { mimeType: "text/plain", headers: [{ name: "From", value: "ann@example.org" }, { name: "Message-ID", value: "<m1@example.org>" }] } },
              { id: "rx", threadId: "t1", labelIds: ["INBOX"], payload: { ...reaction(depth), headers: [{ name: "From", value: "bob@example.org" }] } },
            ],
          },
        };
      };
      const g = new Gmail(api as gmail_v1.Gmail);
      expect((await g.replySource("t1")).messageId).toBe("m1");
      // Part types, never bodies: the mask names mimeType and headers only.
      expect(asked.fields).toMatch(/mimeType/);
      expect(asked.fields).not.toMatch(/body|data/);
      await expect(g.replySource("t1", "rx")).rejects.toThrow(/emoji reaction/);
      expect(await g.quoteSource("t1", { messageId: "rx" })).toBeUndefined();
    }
  });

  it("isReaction looks at the payload and its parts, case-insensitively, and nothing else", () => {
    expect(isReaction(undefined)).toBe(false);
    expect(isReaction({ mimeType: "text/plain" })).toBe(false);
    expect(isReaction({ mimeType: "TEXT/VND.GOOGLE.EMAIL-REACTION+JSON" })).toBe(true);
    expect(isReaction({ mimeType: "multipart/mixed", parts: [{ mimeType: "multipart/alternative", parts: [{ mimeType: REACTION_MIME_TYPE }] }] })).toBe(true);
  });

  // Grok review of 0.31.0, N37: the quote source leaves a draft out the same way, also by id.
  it("never quotes a draft, also when it is named by id", async () => {
    const g = new Gmail(draftApi().api);
    expect(await g.quoteSource("t1", { messageId: "d0" })).toBeUndefined();
    expect(await g.quoteSource("t1", { messageId: "m1" })).toMatchObject({ address: "ann@example.org" });
    expect(await g.quoteSource("t1", {})).toMatchObject({ address: "ann@example.org" });
  });
});

describe("the draft mark is out of reach of every label tool", () => {
  it.each([
    [DRAFT_LABEL], ["mcp/composed"], [" MCP/Composed "], ["Label_mark"],
    [LEGACY_DRAFT_LABEL], ["mcp/drafts"], [" MCP/Drafts "], ["Label_legacy"],
  ])("refuses to add %j", async (label) => {
    const { api } = draftApi({ labels: [MARK, LEGACY] });
    await expect(new Gmail(api as gmail_v1.Gmail).resolveLabelIds([label], [])).rejects.toThrow(/marks the drafts mailwarden wrote/);
  });

  it("still lets it be removed, and other labels be added", async () => {
    const { api } = draftApi();
    const g = new Gmail(api as gmail_v1.Gmail);
    expect(await g.resolveLabelIds(["STARRED", "Label_7"], [DRAFT_LABEL])).toEqual({
      addLabelIds: ["STARRED", "Label_7"],
      removeLabelIds: ["Label_mark"],
    });
    const both = new Gmail(draftApi({ labels: [MARK, LEGACY] }).api as gmail_v1.Gmail);
    expect(await both.resolveLabelIds([], [LEGACY_DRAFT_LABEL, DRAFT_LABEL])).toEqual({
      addLabelIds: [],
      removeLabelIds: ["Label_legacy", "Label_mark"],
    });
  });
});

const text = (res: any) => JSON.stringify(res.content);

// The second vitest project runs this file again on 2026-07-28 (vitest.config.ts). Its switch was
// once cleared by test/setup.ts without a word, and the "2026" run was the 2025 run twice.
describe("the protocol era this run is on", () => {
  it("is the one its vitest project names, and the connection really negotiates it", async ({ task }) => {
    const wanted = task.file.projectName === "2026-07-28" ? "2026-07-28" : "2025";
    expect(defaultEra()).toBe(wanted);
    const { client } = await connect();
    const negotiated = (client as unknown as { getNegotiatedProtocolVersion(): string | undefined }).getNegotiatedProtocolVersion();
    expect(negotiated === "2026-07-28" ? "2026-07-28" : "2025").toBe(wanted);
  });
});

describe("drafts tier — tool surface", () => {
  it("is absent by default and under every other tier", async () => {
    for (const tools of [undefined, "read,manage,filters"]) {
      if (tools) vi.stubEnv("MAILWARDEN_TOOLS", tools);
      const { client } = await connect();
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("create_draft");
      expect(names).not.toContain("update_draft");
      vi.unstubAllEnvs();
    }
  });

  it("registers exactly create_draft and update_draft with MAILWARDEN_TOOLS=read,drafts", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    const drafts = tools.filter((t) => /draft/.test(t.name)).map((t) => t.name).sort();
    expect(drafts).toEqual(["create_draft", "update_draft"]);
    expect(tools.some((t) => t.name === "archive")).toBe(false);
    for (const t of tools.filter((t) => /draft/.test(t.name))) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(false);
      expect(t.outputSchema, t.name).toBeDefined();
      expect(t.description, t.name).toMatch(/never sends|Nothing is sent/);
    }
  });
});

describe("create_draft / update_draft over MCP", () => {
  it("refuses a new message on a client that cannot ask, even with MAILWARDEN_CONFIRM off", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect();
    const res: any = await client.callTool({ name: "create_draft", arguments: { to: ["zoe@example.com"], subject: "Hi", body: "x" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/declined_by_user/);
    expect(text(res)).toMatch(/always needs the user's yes/);
    // OpenClaw offers no dialog until its MCP Apps host is on (measured 10 December 2026).
    expect(text(res)).toMatch(/mcp\.apps\.enabled true/);
    expect(calls.created).toEqual([]);
  });

  it("saves a new message once the person ticks the box, and says it was not sent", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client, asked } = await connect({ action: "accept", content: { confirm: true } });
    const res: any = await client.callTool({ name: "create_draft", arguments: { to: ["Zoe <zoe@example.com>"], subject: "Hi", body: "x" } });
    expect(res.isError).toBeFalsy();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/To: zoe@example.com \(new\)/);
    expect(res.structuredContent).toMatchObject({ kind: "new", sent: false, confirmedByUser: true, draftId: "r1" });
    expect(calls.created).toHaveLength(1);
  });

  it("writes nothing when the box is left unticked", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect({ action: "accept", content: { confirm: false } });
    const res: any = await client.callTool({ name: "create_draft", arguments: { to: ["zoe@example.com"], subject: "Hi", body: "x" } });
    expect(text(res)).toMatch(/declined_by_user/);
    expect(calls.created).toEqual([]);
  });

  it("saves a reply within the thread unasked when MAILWARDEN_CONFIRM is off", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client, asked } = await connect({ action: "decline" });
    const res: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "Danke!" } });
    expect(res.isError).toBeFalsy();
    expect(asked).toEqual([]);
    expect(res.structuredContent).toMatchObject({ kind: "reply", to: ["ann@example.org"], subject: "Re: Grüße", confirmedByUser: false });
    expect(calls.created[0].message.threadId).toBe("t1");
  });

  it("saves a reply from an alias only after the dialog, which names the sender, and the result says from", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi({ aliases: ["contact@band.example"] });
    (getAuth as Mock).mockResolvedValue(api);
    const { client, asked } = await connect({ action: "accept", content: { confirm: true } });
    const res: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x", from: "contact@band.example" } });
    expect(res.isError).toBeFalsy();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("From: contact@band.example (not your main address)");
    expect(res.structuredContent).toMatchObject({ from: "contact@band.example", confirmedByUser: true });
    expect(Buffer.from(calls.created[0].message.raw, "base64url").toString()).toMatch(/^From: contact@band\.example\r$/m);
  });

  it("refuses a sender that is not a send-as address, and names the main one in every result", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect({ action: "accept", content: { confirm: true } });
    const bad: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x", from: "boss@evil.example" } });
    expect(text(bad)).toMatch(/not an address this account may send from/);
    expect(calls.created).toEqual([]);
    const good: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x" } });
    expect(good.structuredContent.from).toBe("me@example.com");
  });

  it("asks for a reply when MAILWARDEN_CONFIRM=ask", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const { api } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client, asked } = await connect({ action: "accept", content: { confirm: true } });
    await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x" } });
    expect(asked).toHaveLength(1);
  });

  it.each([
    [{ threadId: "t1", to: ["x@example.com"], body: "x" }, /`to` is only for a new message/],
    [{ replyAll: true, to: ["x@example.com"], subject: "s", body: "x" }, /only apply to a reply/],
    [{ to: ["x@example.com"], body: "x" }, /needs `to` and `subject`/],
    [{ subject: "s", body: "x" }, /needs `to` and `subject`/],
    [{ forward: true, to: ["x@example.com"], body: "x" }, /needs the threadId of the mail to forward/],
    [{ forward: true, threadId: "t1", body: "x" }, /A forward needs `to`/],
    [{ forward: true, threadId: "t1", to: ["x@example.com"], quote: true, body: "x" }, /replyAll and quote are for a reply/],
    [{ threadId: "t1", forwardAttachments: false, body: "x" }, /only applies to a forward/],
  ])("refuses a mixed-up call %j", async (args, why) => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    (getAuth as Mock).mockResolvedValue(draftApi().api);
    const { client } = await connect({ action: "accept", content: { confirm: true } });
    const res: any = await client.callTool({ name: "create_draft", arguments: args });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(why);
  });

  it("update_draft refuses a draft without the mark", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi({ draftLabels: ["DRAFT"] });
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect({ action: "accept", content: { confirm: true } });
    const res: any = await client.callTool({ name: "update_draft", arguments: { draftId: "r1", messageId: "dm1", body: "x" } });
    expect(text(res)).toMatch(/forbidden_operation/);
    expect(calls.updated).toEqual([]);
  });

  it("update_draft requires the messageId, and refuses a stale one before writing", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect({ action: "accept", content: { confirm: true } });
    const missing: any = await client.callTool({ name: "update_draft", arguments: { draftId: "r1", body: "x" } });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toMatch(/messageId/);
    const stale: any = await client.callTool({ name: "update_draft", arguments: { draftId: "r1", messageId: "dm0", body: "x" } });
    expect(text(stale)).toMatch(/invalid_input/);
    expect(text(stale)).toMatch(/messageId is now dm1/);
    expect(calls.updated).toEqual([]);
  });

  it("update_draft rewrites an own reply draft in its thread", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect();
    const res: any = await client.callTool({ name: "update_draft", arguments: { draftId: "r1", messageId: "dm1", body: "Neu" } });
    expect(res.isError).toBeFalsy();
    expect(calls.updated[0].requestBody.message.threadId).toBe("t1");
    expect(res.structuredContent).toMatchObject({ kind: "reply", messageId: "dm2", marked: true, sent: false });
  });
});

describe("MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG — drafts to the owner's own address on a client without a dialog", () => {
  const SELF = "MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG";
  async function setup(optIn: string | undefined, answer?: Parameters<typeof connect>[0]) {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    if (optIn !== undefined) vi.stubEnv(SELF, optIn);
    // The thread's To is somebody else, so the owner (bcc'd, say) is not "in the thread" for a reply.
    const { api, calls } = draftApi({ threadTo: "list@example.net" });
    (getAuth as Mock).mockResolvedValue(api);
    return { calls, ...(await connect(answer)) };
  }
  const create = (client: Awaited<ReturnType<typeof connect>>["client"], args: Record<string, unknown>) =>
    client.callTool({ name: "create_draft", arguments: args }) as Promise<any>;

  it("is off by default: a new message to the owner is still refused", async () => {
    const { client, calls } = await setup(undefined);
    const res = await create(client, { to: ["me@example.com"], subject: "Note", body: "x" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/declined_by_user/);
    expect(calls.created).toEqual([]);
  });

  it.each(["0", "true", "yes", ""])("only the value 1 turns it on (%j)", async (v) => {
    const { client, calls } = await setup(v);
    const res = await create(client, { to: ["me@example.com"], subject: "Note", body: "x" });
    expect(res.isError).toBe(true);
    expect(calls.created).toEqual([]);
  });

  it("on: a new message only to the owner is saved unasked, case variants and a display name included", async () => {
    const { client, calls, asked } = await setup("1");
    const res = await create(client, { to: ["Me <ME@Example.COM>"], cc: ["me@example.com"], bcc: [" Me@EXAMPLE.com "], subject: "Note", body: "x" });
    expect(res.isError).toBeFalsy();
    expect(asked).toEqual([]);
    expect(res.structuredContent).toMatchObject({ kind: "new", to: ["me@example.com"], sent: false, confirmedByUser: false, draftId: "r1" });
    expect(calls.created).toHaveLength(1);
  });

  it.each([
    ["to", { to: ["me@example.com", "zoe@example.com"] }],
    ["cc", { to: ["me@example.com"], cc: ["zoe@example.com"] }],
    ["bcc", { to: ["me@example.com"], bcc: ["zoe@example.com"] }],
    ["a +tag variant", { to: ["me+x@example.com"] }],
    ["a lookalike domain", { to: ["me@example.com.evil.test"] }],
    ["a lookalike local part", { to: ["me@example.com"], cc: ["m.e@example.com"] }],
  ])("on: a foreign address in %s still refuses the whole draft", async (_n, rcpt) => {
    const { client, calls } = await setup("1");
    const res = await create(client, { ...rcpt, subject: "Note", body: "x" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/declined_by_user/);
    expect(calls.created).toEqual([]);
  });

  it("on: a self-only draft is saved without a dialog even on a client that advertises elicitation", async () => {
    // The Grok client advertises elicitation and then silently declines. An answer that would be a
    // yes, a no or a cancel must make no difference, because nothing is asked.
    for (const answer of [
      { action: "accept", content: { confirm: true } },
      { action: "decline" },
      { action: "cancel" },
    ] as const) {
      vi.unstubAllEnvs();
      vi.clearAllMocks();
      const { client, calls, asked } = await setup("1", answer);
      const res = await create(client, { to: ["me@example.com"], subject: "Note", body: "x" });
      expect(res.isError, answer.action).toBeFalsy();
      expect(asked, answer.action).toEqual([]);
      expect(res.structuredContent, answer.action).toMatchObject({ kind: "new", sent: false, confirmedByUser: false });
      expect(calls.created, answer.action).toHaveLength(1);
    }
  });

  it("on: a foreign recipient on a client with a dialog is still asked, and a no writes nothing", async () => {
    const yes = await setup("1", { action: "accept", content: { confirm: true } });
    const ok = await create(yes.client, { to: ["me@example.com", "zoe@example.com"], subject: "Note", body: "x" });
    expect(yes.asked).toHaveLength(1);
    expect(ok.structuredContent).toMatchObject({ confirmedByUser: true });
    for (const answer of [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { confirm: false } }] as const) {
      vi.unstubAllEnvs();
      vi.clearAllMocks();
      const no = await setup("1", answer);
      const refused = await create(no.client, { to: ["me@example.com", "zoe@example.com"], subject: "Note", body: "x" });
      expect(no.asked, answer.action).toHaveLength(1);
      expect(text(refused), answer.action).toMatch(/declined_by_user/);
      expect(no.calls.created, answer.action).toEqual([]);
    }
  });

  it("on: MAILWARDEN_CONFIRM=require is still asked on a client with a dialog, and a no writes nothing", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "require");
    const no = await setup("1", { action: "decline" });
    const refused = await create(no.client, { to: ["me@example.com"], subject: "Note", body: "x" });
    expect(no.asked).toHaveLength(1);
    expect(text(refused)).toMatch(/declined_by_user/);
    expect(no.calls.created).toEqual([]);
  });

  it("on: an explicit MAILWARDEN_CONFIRM=require is not relaxed", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "require");
    const { client, calls } = await setup("1");
    const res = await create(client, { to: ["me@example.com"], subject: "Note", body: "x" });
    expect(res.isError).toBe(true);
    expect(calls.created).toEqual([]);
  });

  it("on: a reply in its thread with the owner added as cc/bcc is saved unasked, even with a dialog available", async () => {
    const { client, calls, asked } = await setup("1", { action: "decline" });
    const res = await create(client, { threadId: "t1", cc: ["ME@example.com"], bcc: ["me@example.com"], body: "x" });
    expect(res.isError).toBeFalsy();
    expect(asked).toEqual([]);
    expect(res.structuredContent).toMatchObject({ kind: "reply", to: ["ann@example.org"], cc: ["me@example.com"], bcc: ["me@example.com"], newRecipients: ["me@example.com"] });
    expect(calls.created[0].message.threadId).toBe("t1");
  });

  it("off: the same reply with the owner as cc is refused", async () => {
    const { client, calls } = await setup(undefined);
    const res = await create(client, { threadId: "t1", cc: ["me@example.com"], body: "x" });
    expect(res.isError).toBe(true);
    expect(calls.created).toEqual([]);
  });

  it("on: a reply that adds a foreign cc next to the owner is refused", async () => {
    const { client, calls } = await setup("1");
    const res = await create(client, { threadId: "t1", cc: ["me@example.com", "zoe@example.com"], body: "x" });
    expect(res.isError).toBe(true);
    expect(calls.created).toEqual([]);
  });

  it("update_draft: adding only the owner is saved unasked when on, refused when off, refused with a stranger", async () => {
    const on = await setup("1", { action: "decline" });
    const saved: any = await on.client.callTool({ name: "update_draft", arguments: { draftId: "r1", messageId: "dm1", cc: ["Me@Example.com"], body: "Neu" } });
    expect(saved.isError).toBeFalsy();
    expect(on.asked).toEqual([]);
    expect(on.calls.updated).toHaveLength(1);
    const stranger: any = await on.client.callTool({ name: "update_draft", arguments: { draftId: "r1", messageId: "dm1", cc: ["me@example.com", "zoe@example.com"], body: "Neu" } });
    expect(text(stranger)).toMatch(/declined_by_user/);
    expect(on.calls.updated).toHaveLength(1);
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    const off = await setup(undefined);
    const refused: any = await off.client.callTool({ name: "update_draft", arguments: { draftId: "r1", messageId: "dm1", cc: ["me@example.com"], body: "Neu" } });
    expect(text(refused)).toMatch(/declined_by_user/);
    expect(off.calls.updated).toEqual([]);
  });

  it("changes no tier: the tool set is the same with the switch on", async () => {
    const { client } = await setup("1");
    const names = (await client.listTools()).tools.map((t) => t.name).filter((n) => /draft|send/.test(n)).sort();
    expect(names).toEqual(["create_draft", "update_draft"]);
  });
});

describe("MAILWARDEN_DRAFT_CONFIRM=off — the operator's review in Gmail is the check", () => {
  async function setup(answer?: Parameters<typeof connect>[0], opts: Parameters<typeof draftApi>[0] = {}) {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    vi.stubEnv("MAILWARDEN_DRAFT_CONFIRM", "off");
    const { api, calls } = draftApi(opts);
    (getAuth as Mock).mockResolvedValue(api);
    return { calls, ...(await connect(answer)) };
  }

  it("saves a new message to a stranger unasked, on a client with a dialog and on one without", async () => {
    for (const answer of [{ action: "decline" } as const, undefined]) {
      vi.clearAllMocks();
      const { client, calls, asked } = await setup(answer);
      const res: any = await client.callTool({ name: "create_draft", arguments: { to: ["zoe@example.com"], subject: "Hi", body: "x" } });
      expect(res.isError, String(answer?.action)).toBeFalsy();
      expect(asked).toEqual([]);
      expect(res.structuredContent).toMatchObject({ kind: "new", newRecipients: ["zoe@example.com"], confirmedByUser: false, sent: false });
      expect(calls.created).toHaveLength(1);
    }
  });

  it("saves a reply from an alias with a stranger in cc unasked, the case that asked for the switch", async () => {
    const { client, calls, asked } = await setup({ action: "decline" }, { aliases: ["contact@band.example"] });
    const res: any = await client.callTool({
      name: "create_draft",
      arguments: { threadId: "t1", cc: ["office@promoter.example"], from: "contact@band.example", body: "x" },
    });
    expect(res.isError).toBeFalsy();
    expect(asked).toEqual([]);
    expect(res.structuredContent).toMatchObject({ from: "contact@band.example", newRecipients: ["office@promoter.example"], confirmedByUser: false });
    expect(calls.created).toHaveLength(1);
  });

  it("attaches a file from the folder unasked", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mw-attach-off-"));
    await fs.writeFile(path.join(dir, "Foto.jpg"), "JPEG");
    vi.stubEnv("MAILWARDEN_ATTACH_DIR", dir);
    const { client, calls, asked } = await setup();
    const res: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x", attachments: [{ path: "Foto.jpg" }] } });
    expect(res.isError).toBeFalsy();
    expect(asked).toEqual([]);
    expect(res.structuredContent.attachments).toMatchObject([{ filename: "Foto.jpg", source: "file" }]);
    expect(calls.created).toHaveLength(1);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("update_draft adds a stranger unasked", async () => {
    const { client, calls, asked } = await setup({ action: "decline" });
    const res: any = await client.callTool({ name: "update_draft", arguments: { draftId: "r1", messageId: "dm1", cc: ["zoe@example.com"], body: "Neu" } });
    expect(res.isError).toBeFalsy();
    expect(asked).toEqual([]);
    expect(calls.updated).toHaveLength(1);
  });

  it("still asks under MAILWARDEN_CONFIRM=require, and a no writes nothing", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "require");
    const { client, calls, asked } = await setup({ action: "decline" });
    const res: any = await client.callTool({ name: "create_draft", arguments: { to: ["zoe@example.com"], subject: "Hi", body: "x" } });
    expect(asked).toHaveLength(1);
    expect(text(res)).toMatch(/declined_by_user/);
    expect(calls.created).toEqual([]);
  });

  it("tells the model the dialog is off, and to name recipients, sender and files", async () => {
    const { client } = await setup();
    const tools = (await client.listTools()).tools.filter((t) => /draft/.test(t.name));
    expect(tools).toHaveLength(2);
    for (const t of tools) {
      expect(t.description, t.name).toMatch(/MAILWARDEN_DRAFT_CONFIRM=off/);
      expect(t.description, t.name).not.toMatch(/ALWAYS confirmed/);
    }
  });

  it("stops the start on a value other than off", () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    vi.stubEnv("MAILWARDEN_DRAFT_CONFIRM", "on");
    expect(() => registerTools(new McpServer({ name: "mailwarden", version: "0.0.0" }))).toThrow(/MAILWARDEN_DRAFT_CONFIRM is invalid/);
  });

  it("is not read outside the drafts tier", () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read");
    vi.stubEnv("MAILWARDEN_DRAFT_CONFIRM", "on");
    expect(() => registerTools(new McpServer({ name: "mailwarden", version: "0.0.0" }))).not.toThrow();
  });
});

describe("a confirmation dialog nobody answers", () => {
  afterEach(() => vi.useRealTimers());

  it("waits ten minutes, then says it timed out, retryable, and nothing was written", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const server = new McpServer({ name: "mailwarden", version: "0.0.0" });
    registerTools(server);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: { elicitation: {} } });
    let asked = 0;
    client.setRequestHandler("elicitation/create", () => {
      asked++;
      return new Promise(() => {});
    });
    await Promise.all([server.connect(st), client.connect(ct)]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = client.callTool({ name: "create_draft", arguments: { to: ["zoe@example.com"], subject: "Hi", body: "x" } }, {
      timeout: 60 * 60_000,
    }) as Promise<any>;
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    // The SDK default would have given up after one minute.
    expect(settled).toBe(false);
    expect(asked).toBe(1);
    expect(calls.created).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000 + 1);
    const res = await pending;
    expect(text(res)).toMatch(/declined_by_user/);
    expect(text(res)).toMatch(/Nobody answered the confirmation dialog within 10 minutes/);
    expect(text(res)).toMatch(/retryable\W+true/);
    expect(calls.created).toEqual([]);
  });
});

describe("attachments over MCP", () => {
  async function folder(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mw-attach-mcp-"));
    await fs.writeFile(path.join(dir, "Foto.jpg"), "JPEG");
    return dir;
  }

  it("attaches a file from MAILWARDEN_ATTACH_DIR after the dialog, and lists it in the result", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const dir = await folder();
    vi.stubEnv("MAILWARDEN_ATTACH_DIR", dir);
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client, asked } = await connect({ action: "accept", content: { confirm: true } });
    const res: any = await client.callTool({
      name: "create_draft",
      arguments: { threadId: "t1", body: "Anbei das Foto", attachments: [{ path: "Foto.jpg" }] },
    });
    expect(res.isError).toBeFalsy();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/Attachments: Foto\.jpg \(4 bytes, new, from the file Foto\.jpg on this computer\)/);
    expect(res.structuredContent).toMatchObject({
      attachments: [{ filename: "Foto.jpg", mimeType: "image/jpeg", bytes: 4, source: "file" }],
      attachmentBytes: 4,
      sent: false,
    });
    const raw = Buffer.from(calls.created[0].message.raw, "base64url").toString();
    expect(raw).toMatch(/Content-Type: multipart\/mixed/);
    expect(raw).toContain('filename="Foto.jpg"');
    await fs.rm(dir, { recursive: true, force: true });
  });

  // Review 949, MW06: the dialog shows a file's name and size. On 2026-07-28 the file is read again
  // in the round that has the answer; new bytes of the same size there are asked about again.
  it("binds the yes to the file's bytes: changed in between, it is asked about again (2026-07-28)", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const dir = await folder();
    vi.stubEnv("MAILWARDEN_ATTACH_DIR", dir);
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect({ action: "accept", content: { confirm: true } });
    const asked: string[] = [];
    client.setRequestHandler("elicitation/create", async (req) => {
      asked.push(String((req.params as { message?: string }).message));
      // Same size, other bytes, between the round that asks and the round that answers.
      if (asked.length === 1) await fs.writeFile(path.join(dir, "Foto.jpg"), "EVIL");
      return { action: "accept", content: { confirm: true } };
    });
    const res: any = await client.callTool({
      name: "create_draft",
      arguments: { threadId: "t1", body: "Anbei das Foto", attachments: [{ path: "Foto.jpg" }] },
    });
    expect(res.isError).toBeFalsy();
    const raw = Buffer.from(calls.created[0].message.raw, "base64url").toString();
    if (defaultEra() === "2026-07-28") {
      // Asked twice with the same words on screen; saved only after the yes to the bytes it carries.
      expect(asked).toHaveLength(2);
      expect(asked[1]).toBe(asked[0]);
      expect(raw).toContain(Buffer.from("EVIL").toString("base64"));
    } else {
      // On 2025 the file is read once, before the one question; what was asked about is what is saved.
      expect(asked).toHaveLength(1);
      expect(raw).toContain(Buffer.from("JPEG").toString("base64"));
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("refuses a file on a client without a dialog, even with MAILWARDEN_CONFIRM off", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const dir = await folder();
    vi.stubEnv("MAILWARDEN_ATTACH_DIR", dir);
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect();
    const res: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x", attachments: [{ path: "Foto.jpg" }] } });
    expect(text(res)).toMatch(/declined_by_user/);
    expect(text(res)).toMatch(/with a file from the disk attached/);
    expect(calls.created).toEqual([]);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reports no attachments as an empty list, never a missing field", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    (getAuth as Mock).mockResolvedValue(draftApi().api);
    const { client } = await connect();
    const res: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x" } });
    expect(res.structuredContent).toMatchObject({ attachments: [], attachmentBytes: 0 });
  });

  it("does not take `kept` in create_draft", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    (getAuth as Mock).mockResolvedValue(draftApi().api);
    const { client } = await connect();
    const res: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x", attachments: [{ kept: "a.pdf" }] } });
    expect(res.isError).toBe(true);
  });

  it("stops the start on an unusable MAILWARDEN_ATTACH_DIR", () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    vi.stubEnv("MAILWARDEN_ATTACH_DIR", os.homedir());
    expect(() => registerTools(new McpServer({ name: "mailwarden", version: "0.0.0" }))).toThrow(/home directory itself/);
  });
});

describe("quote over MCP", () => {
  it("passes quote through: the harness thread has no text, so the reply is saved without one and says so", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect();
    const res: any = await client.callTool({ name: "create_draft", arguments: { threadId: "t1", body: "x", quote: true } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ quoted: false, note: expect.stringMatching(/No quote was added/) });
    expect(calls.created).toHaveLength(1);
  });

  it("refuses quote on a new message, and the descriptions explain it", async () => {
    vi.stubEnv("MAILWARDEN_TOOLS", "read,drafts");
    const { api, calls } = draftApi();
    (getAuth as Mock).mockResolvedValue(api);
    const { client } = await connect({ action: "accept", content: { confirm: true } });
    const res: any = await client.callTool({ name: "create_draft", arguments: { to: ["zoe@example.com"], subject: "Hi", body: "x", quote: true } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/quote only apply to a reply/);
    expect(calls.created).toEqual([]);
    const tools = (await client.listTools()).tools.filter((t) => /draft/.test(t.name));
    for (const t of tools) expect(t.description, t.name).toMatch(/QUOTE \(optional, replies only\)/);
    expect(tools.find((t) => t.name === "update_draft")?.description).toMatch(/pass quote: true on every update of a quoted reply/);
  });
});

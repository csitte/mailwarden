import { describe, it, expect, vi, afterEach, type Mock } from "vitest";
import { McpServer, InMemoryTransport, type ServerContext } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  canonicalJson,
  dialogMaterial,
  isDialogState,
  roundVerdict,
  type AnswerView,
  type DialogState,
} from "../src/confirm.js";
import { DialogRound, NeedsConfirmation, resetSpentDialogStates, setMonotonicClockForTests } from "../src/dialog.js";
import { registerTools } from "../src/tools.js";
import { getAuth } from "../src/auth.js";
import { resetContactedSenders } from "../src/unsubscribe.js";

/**
 * Multi-round confirmation on protocol 2026-07-28 (src/dialog.ts): the answer to a dialog comes back
 * in a second call, with arguments, answer and state all sent by the client again. Every case below
 * is a way that second call could differ from the first, and what each must (not) lead to.
 * docs/SDK-2-PLAN.md, Risk 2: "This part needs a corpus of re-entry cases, not just a code read."
 */

const resolved = vi.hoisted(() => [] as string[]);
vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => {
    resolved.push(host);
    throw new Error(`no resolver in tests (${host})`);
  },
}));

vi.mock("../src/auth.js", async (orig) => ({
  ...(await orig<typeof import("../src/auth.js")>()),
  getAuth: vi.fn(),
  hasFilterScope: vi.fn(() => undefined),
}));

afterEach(() => {
  resolved.length = 0;
  resetContactedSenders();
  resetSpentDialogStates();
  setMonotonicClockForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

// ---- The pure decision ----

const STATE: DialogState = { v: 1, tool: "create_filter", nonce: "n1", approved: ["d-old"], pending: "d1", at: 0 };
const YES: AnswerView = { kind: "elicit", action: "accept", content: { confirm: true } };

describe("roundVerdict", () => {
  it.each<[string, DialogState | undefined, string, AnswerView, ReturnType<typeof roundVerdict>]>([
    ["first round: no state, no answer", undefined, "d1", { kind: "missing" }, "ask"],
    ["a yes without a state of ours answers no question of ours", undefined, "d1", YES, "ask"],
    ["a ticked yes to exactly this dialog", STATE, "d1", YES, "approved"],
    ["a ticked yes to another dialog (arguments, recipients or endpoint changed)", STATE, "d2", YES, "ask"],
    ["a dialog answered yes in an earlier round of this call", STATE, "d-old", { kind: "missing" }, "approved"],
    ["an earlier yes holds even while a later dialog is declined", STATE, "d-old", { kind: "elicit", action: "decline" }, "approved"],
    ["a decline", STATE, "d1", { kind: "elicit", action: "decline" }, "declined"],
    ["a cancel", STATE, "d1", { kind: "elicit", action: "cancel" }, "declined"],
    ["the form sent back unticked", STATE, "d1", { kind: "elicit", action: "accept", content: { confirm: false } }, "declined"],
    ["a string where the box should be", STATE, "d1", { kind: "elicit", action: "accept", content: { confirm: "true" } }, "declined"],
    ["a no to a question that has changed since is still a no", STATE, "d2", { kind: "elicit", action: "decline" }, "declined"],
    ["a state, but no answer", STATE, "d1", { kind: "missing" }, "ask"],
    ["an answer of another kind", STATE, "d1", { kind: "roots" }, "ask"],
  ])("%s", (_n, state, digest, answer, verdict) => {
    expect(roundVerdict(state, digest, answer)).toBe(verdict);
  });
});

describe("dialogMaterial", () => {
  it("does not depend on the order the client lists the arguments in", () => {
    expect(dialogMaterial("t", { a: 1, b: { c: 2, d: 3 } }, "m")).toBe(dialogMaterial("t", { b: { d: 3, c: 2 }, a: 1 }, "m"));
    expect(canonicalJson({ b: [{ y: 1, x: 2 }], a: null })).toBe('{"a":null,"b":[{"x":2,"y":1}]}');
  });

  it("differs when any of tool, arguments, text or binding differs", () => {
    const base = dialogMaterial("t", { a: 1 }, "m", "https://x.example/u/1");
    for (const other of [
      dialogMaterial("u", { a: 1 }, "m", "https://x.example/u/1"),
      dialogMaterial("t", { a: 2 }, "m", "https://x.example/u/1"),
      dialogMaterial("t", { a: 1, extra: true }, "m", "https://x.example/u/1"),
      dialogMaterial("t", { a: 1 }, "m.", "https://x.example/u/1"),
      dialogMaterial("t", { a: 1 }, "m", "https://x.example/u/2"),
      dialogMaterial("t", { a: 1 }, "m"),
    ]) {
      expect(other).not.toBe(base);
    }
  });

  it("keeps the parts apart: no text can pose as an argument", () => {
    expect(dialogMaterial("t", { a: "1" }, "m")).not.toBe(dialogMaterial("t", undefined, '{"a":"1"} m'));
  });
});

describe("isDialogState", () => {
  it.each([
    [STATE, true],
    [{ ...STATE, v: 2 }, false],
    [{ ...STATE, approved: "d-old" }, false],
    [{ ...STATE, approved: [1] }, false],
    [{ ...STATE, pending: undefined }, false],
    [{ ...STATE, at: undefined }, false],
    [{ ...STATE, at: "0" }, false],
    [{ ...STATE, at: Number.NaN }, false],
    ["v1.abc.def", false],
    [null, false],
  ])("%j → %s", (x, ok) => expect(isDialogState(x)).toBe(ok));
});

// ---- One call's round, with a context as the SDK builds it ----

function fakeCtx(opts: { state?: string; answer?: unknown; method?: string } = {}): ServerContext {
  return {
    mcpReq: {
      id: "r",
      method: opts.method ?? "tools/call",
      requestState: () => opts.state,
      inputResponses: opts.answer === undefined ? undefined : { confirm: opts.answer },
      signal: new AbortController().signal,
    },
  } as unknown as ServerContext;
}

/** Runs `confirms` in order as one round; returns the state the round ends with, or "done". */
async function round(confirms: string[], ctx: ServerContext, tool = "create_filter", args: unknown = { a: 1 }) {
  const r = new DialogRound(tool, args, ctx);
  try {
    for (const m of confirms) await r.confirm(m);
    return "done" as const;
  } catch (err) {
    if (!(err instanceof NeedsConfirmation)) throw err;
    const res = await r.inputRequiredFor(err);
    return { state: res.requestState!, question: (res.inputRequests!.confirm.params as { message: string }).message };
  }
}

describe("DialogRound", () => {
  it("a tool that asks twice keeps the first yes while it asks the second question", async () => {
    const r1 = await round(["one", "two"], fakeCtx());
    expect(r1).toMatchObject({ question: "one" });
    const r2 = await round(["one", "two"], fakeCtx({ state: (r1 as any).state, answer: { action: "accept", content: { confirm: true } } }));
    expect(r2).toMatchObject({ question: "two" });
    const r3 = await round(["one", "two"], fakeCtx({ state: (r2 as any).state, answer: { action: "accept", content: { confirm: true } } }));
    expect(r3).toBe("done");
  });

  it("a state is good for one round: replayed, it asks again", async () => {
    const r1: any = await round(["one"], fakeCtx());
    const yes = { action: "accept", content: { confirm: true } };
    expect(await round(["one"], fakeCtx({ state: r1.state, answer: yes }))).toBe("done");
    expect(await round(["one"], fakeCtx({ state: r1.state, answer: yes }))).toMatchObject({ question: "one" });
  });

  it("a state minted for a tools/call is no state for another method", async () => {
    const r1: any = await round(["one"], fakeCtx());
    const yes = { action: "accept", content: { confirm: true } };
    expect(await round(["one"], fakeCtx({ state: r1.state, answer: yes, method: "prompts/get" }))).toMatchObject({ question: "one" });
  });

  it("a state that was changed by one character is no state", async () => {
    const r1: any = await round(["one"], fakeCtx());
    const s: string = r1.state;
    const i = s.indexOf(".") + 5;
    const tampered = s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    const yes = { action: "accept", content: { confirm: true } };
    expect(await round(["one"], fakeCtx({ state: tampered, answer: yes }))).toMatchObject({ question: "one" });
  });

  it("a yes given after ten minutes is no yes, says so, and is retryable", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const r1: any = await round(["one"], fakeCtx());
    vi.setSystemTime(new Date("2026-12-01T10:10:02Z"));
    const err = await round(["one"], fakeCtx({ state: r1.state, answer: { action: "accept", content: { confirm: true } } })).catch((e) => e);
    expect(err).toMatchObject({ code: "declined_by_user", retryable: true });
    expect(String(err.message)).toMatch(/after more than 10 minutes/);
  });

  it("the same yes nine minutes later still counts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const r1: any = await round(["one"], fakeCtx());
    vi.setSystemTime(new Date("2026-12-01T10:09:00Z"));
    expect(await round(["one"], fakeCtx({ state: r1.state, answer: { action: "accept", content: { confirm: true } } }))).toBe("done");
  });

  // Review 949, MW05: the wall clock set forward (so the spent nonce was forgotten) and then back
  // (so the codec took the state again) let a spent state count a second time.
  it("a spent state stays spent when the wall clock jumps forward and back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const yes = { action: "accept", content: { confirm: true } };
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const r1: any = await round(["one"], fakeCtx());
    vi.setSystemTime(new Date("2026-12-01T10:01:00Z"));
    expect(await round(["one"], fakeCtx({ state: r1.state, answer: yes }))).toBe("done");
    // Forward past ten minutes: another state is minted and spent, which is when old nonces are swept.
    vi.setSystemTime(new Date("2026-12-01T10:30:00Z"));
    const other: any = await round(["two"], fakeCtx());
    expect(await round(["two"], fakeCtx({ state: other.state, answer: yes }))).toBe("done");
    vi.setSystemTime(new Date("2026-12-01T10:02:00Z"));
    expect(await round(["one"], fakeCtx({ state: r1.state, answer: yes }))).toMatchObject({ question: "one" });
  });

  it("a state older than ten minutes on the monotonic clock is expired, whatever the wall clock says", async () => {
    let now = 1_000;
    setMonotonicClockForTests(() => now);
    const r1: any = await round(["one"], fakeCtx());
    now += 10 * 60 * 1000 + 1;
    const err = await round(["one"], fakeCtx({ state: r1.state, answer: { action: "accept", content: { confirm: true } } })).catch((e) => e);
    expect(err).toMatchObject({ code: "declined_by_user", retryable: true });
  });

  it("the state carries digests, never the dialog's text", async () => {
    const r1: any = await round(["Create a filter for secret-project@x.example?"], fakeCtx());
    const body = Buffer.from(r1.state.split(".")[1], "base64url").toString("utf8");
    expect(body).not.toMatch(/secret-project/);
    expect(JSON.parse(body).p).toMatchObject({ v: 1, tool: "create_filter", approved: [] });
  });
});

// ---- Over the wire: raw 2026-07-28 requests against the server src/index.ts serves ----

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "probe", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};

type Wire = { result?: any; error?: any };

/** A 2026-07-28 connection where the test writes every request itself, answers and state included. */
async function wire(envelope: Record<string, unknown> = ENVELOPE) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  serveStdio(
    () => {
      const s = new McpServer({ name: "mailwarden", version: "0.0.0" });
      registerTools(s);
      return s;
    },
    { transport: st },
  );
  const answers = new Map<string, Wire>();
  ct.onmessage = (m: any) => m.id !== undefined && answers.set(String(m.id), m);
  await ct.start();
  let n = 0;
  return async (name: string, args: Record<string, unknown>, extra: { answer?: unknown; state?: string; envelope?: Record<string, unknown> } = {}): Promise<Wire> => {
    const id = `c${++n}`;
    await ct.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: extra.envelope ?? envelope,
        ...(extra.answer !== undefined ? { inputResponses: { confirm: extra.answer } } : {}),
        ...(extra.state !== undefined ? { requestState: extra.state } : {}),
      },
    } as never);
    await expect.poll(() => answers.has(id), { timeout: 5000 }).toBe(true);
    return answers.get(id)!;
  };
}

const YES_WIRE = { action: "accept", content: { confirm: true } };
const asksAgain = (w: Wire) => expect(w.result?.resultType).toBe("input_required");

function filterApi() {
  const created: any[] = [];
  (getAuth as Mock).mockResolvedValue({
    users: {
      labels: { list: async () => ({ data: { labels: [] } }) },
      settings: { filters: { create: async (r: any) => (created.push(r.requestBody), { data: { id: "f1", ...r.requestBody } }) } },
    },
  });
  return created;
}

describe("create_filter over 2026-07-28, re-entry", () => {
  const args = { from: "news@x.example", removeLabels: ["INBOX"] };

  it("asks with input_required and a state, and creates the filter once on a yes to that dialog", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const call = await wire();
    const r1 = await call("create_filter", args);
    asksAgain(r1);
    expect(r1.result.inputRequests.confirm.params.message).toMatch(/from: news@x\.example/);
    expect(created).toEqual([]);
    const r2 = await call("create_filter", args, { answer: YES_WIRE, state: r1.result.requestState });
    expect(r2.result.isError).toBeFalsy();
    expect(created).toHaveLength(1);
  });

  it("a yes without the state asks again, and nothing is created", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const call = await wire();
    asksAgain(await call("create_filter", args, { answer: YES_WIRE }));
    expect(created).toEqual([]);
  });

  it("the yes for one rule does not create another: changed arguments ask again", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const call = await wire();
    const r1 = await call("create_filter", args);
    const r2 = await call("create_filter", { ...args, removeLabels: ["INBOX", "UNREAD"] }, { answer: YES_WIRE, state: r1.result.requestState });
    asksAgain(r2);
    expect(r2.result.inputRequests.confirm.params.message).toMatch(/UNREAD/);
    expect(created).toEqual([]);
  });

  it("an argument the dialog does not show is bound all the same", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const call = await wire();
    const r1 = await call("create_filter", args);
    const r2 = await call("create_filter", { ...args, verify: true }, { answer: YES_WIRE, state: r1.result.requestState });
    asksAgain(r2);
    // Same words on screen; the yes was given for the other arguments.
    expect(r2.result.inputRequests.confirm.params.message).toBe(r1.result.inputRequests.confirm.params.message);
    expect(created).toEqual([]);
  });

  it("a replayed yes creates nothing a second time", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const call = await wire();
    const r1 = await call("create_filter", args);
    await call("create_filter", args, { answer: YES_WIRE, state: r1.result.requestState });
    asksAgain(await call("create_filter", args, { answer: YES_WIRE, state: r1.result.requestState }));
    expect(created).toHaveLength(1);
  });

  // Review 949, MW02: check and set of the nonce are one synchronous step. With an await between
  // them, 25 retries racing with one state created 25 filters.
  it("retries racing with one state create one filter", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const call = await wire();
    const r1 = await call("create_filter", args);
    await Promise.all(
      Array.from({ length: 25 }, () => call("create_filter", args, { answer: YES_WIRE, state: r1.result.requestState })),
    );
    expect(created).toHaveLength(1);
  });

  it("a forged state is no state: asked again, nothing created", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const call = await wire();
    const body = Buffer.from(JSON.stringify({ p: { v: 1, tool: "create_filter", nonce: "x", approved: [], pending: "x" }, exp: 9e9 })).toString("base64url");
    asksAgain(await call("create_filter", args, { answer: YES_WIRE, state: `v1.${body}.AAAA` }));
    expect(created).toEqual([]);
  });

  it("a no is a no: declined_by_user, nothing created", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const call = await wire();
    const r1 = await call("create_filter", args);
    const r2 = await call("create_filter", args, { answer: { action: "decline" }, state: r1.result.requestState });
    expect(r2.result.isError).toBe(true);
    expect(JSON.stringify(r2.result.content)).toMatch(/declined_by_user/);
    expect(created).toEqual([]);
  });

  it.each(["ask", "require"])(
    "%s, on a client that offers only URL-mode dialogs: refused cleanly, nothing created",
    async (mode) => {
      vi.stubEnv("MAILWARDEN_CONFIRM", mode);
      const created = filterApi();
      const call = await wire({ ...ENVELOPE, "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } } });
      const r = await call("create_filter", args);
      // Not the SDK's -32021 protocol error: a tool result, as on 2025.
      expect(r.error).toBeUndefined();
      expect(r.result.isError).toBe(true);
      expect(JSON.stringify(r.result.content)).toMatch(/only URL-mode dialogs/);
      expect(created).toEqual([]);
    },
  );

  it("a client that names the form mode, or none, is asked", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    filterApi();
    for (const elicitation of [{}, { form: {} }, { form: {}, url: {} }]) {
      const call = await wire({ ...ENVELOPE, "io.modelcontextprotocol/clientCapabilities": { elicitation } });
      asksAgain(await call("create_filter", args));
    }
  });

  // Review 949, MW03: under ask, the capability of each request decides. A client asked in the first
  // round that answers without the capability used to get the action without the answer.
  describe("ask, when the answer comes back without the capability", () => {
    const NO_CAP = { ...ENVELOPE, "io.modelcontextprotocol/clientCapabilities": {} };

    it("a state and a yes from a request that cannot show dialogs: refused, nothing created", async () => {
      vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
      const created = filterApi();
      const call = await wire();
      const r1 = await call("create_filter", args);
      asksAgain(r1);
      const r2 = await call("create_filter", args, { answer: YES_WIRE, state: r1.result.requestState, envelope: NO_CAP });
      expect(r2.result.isError).toBe(true);
      expect(JSON.stringify(r2.result.content)).toMatch(/declined_by_user[\s\S]*answers a confirmation dialog/);
      expect(created).toEqual([]);
    });

    it("the state alone, or the answer alone, is refused the same way", async () => {
      vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
      const created = filterApi();
      const call = await wire();
      const r1 = await call("create_filter", args);
      expect((await call("create_filter", args, { state: r1.result.requestState, envelope: NO_CAP })).result.isError).toBe(true);
      expect((await call("create_filter", args, { answer: YES_WIRE, envelope: NO_CAP })).result.isError).toBe(true);
      expect(created).toEqual([]);
    });

    it("a client that never offers dialogs, answering nothing, still acts without one, as ask says", async () => {
      vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
      const created = filterApi();
      const call = await wire(NO_CAP);
      const r = await call("create_filter", args);
      expect(r.result.isError).toBeFalsy();
      expect(created).toHaveLength(1);
    });
  });

  it("require, on a request that declares no elicitation: refused, nothing created", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "require");
    const created = filterApi();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    serveStdio(() => {
      const s = new McpServer({ name: "mailwarden", version: "0.0.0" });
      registerTools(s);
      return s;
    }, { transport: st });
    let answer: any;
    ct.onmessage = (m: any) => (answer = m);
    await ct.start();
    await ct.send({
      jsonrpc: "2.0",
      id: "x",
      method: "tools/call",
      params: { name: "create_filter", arguments: args, _meta: { ...ENVELOPE, "io.modelcontextprotocol/clientCapabilities": {} } },
    } as never);
    await expect.poll(() => answer, { timeout: 5000 }).toBeDefined();
    expect(JSON.stringify(answer)).toMatch(/cannot show a confirmation dialog/);
    expect(created).toEqual([]);
  });
});

/** A newsletter whose List-Unsubscribe URL is `urls[i]` on the i-th read (the last one after that). */
function newsletter(urls: string[], id = "t1") {
  let reads = 0;
  (getAuth as Mock).mockResolvedValue({
    users: {
      threads: {
        get: async () => {
          const url = urls[Math.min(reads++, urls.length - 1)];
          return {
            data: {
              id,
              messages: [
                {
                  id: "m1",
                  payload: {
                    headers: [
                      { name: "From", value: "News <news@x.example>" },
                      { name: "List-Unsubscribe", value: `<${url}>` },
                      { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
                    ],
                  },
                },
              ],
            },
          };
        },
      },
    },
  });
}

describe("unsubscribe over 2026-07-28, re-entry", () => {
  it("a yes to one endpoint does not reach another at the same host: the same text, asked again", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    newsletter(["https://x.example/u/1", "https://x.example/u/2"]);
    const call = await wire();
    const r1 = await call("unsubscribe", { threadId: "t1" });
    const r2 = await call("unsubscribe", { threadId: "t1" }, { answer: YES_WIRE, state: r1.result.requestState });
    asksAgain(r2);
    // The person reads the same words both times; the yes was for the first URL, not the host.
    expect(r2.result.inputRequests.confirm.params.message).toBe(r1.result.inputRequests.confirm.params.message);
    expect(resolved).toEqual([]);
  });

  it("the same endpoint again: the yes counts and the request goes out", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    newsletter(["https://x.example/u/1"]);
    const call = await wire();
    const r1 = await call("unsubscribe", { threadId: "t1" });
    await call("unsubscribe", { threadId: "t1" }, { answer: YES_WIRE, state: r1.result.requestState });
    expect(resolved).toEqual(["x.example"]);
  });

  it("the sender is not held while the dialog waits for its answer: a second call is asked, not told 'right now'", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    newsletter(["https://x.example/u/1"]);
    const call = await wire();
    asksAgain(await call("unsubscribe", { threadId: "t1" }));
    const again = await call("unsubscribe", { threadId: "t1" });
    asksAgain(again);
    expect(JSON.stringify(again)).not.toMatch(/right now/);
  });

  // Holds that a yes to one tool's dialog answers no other tool's. It cannot show which part does it:
  // the two dialogs differ in text as well as tool, and the tool name is in the digest and the state
  // both (dialogMaterial's own test covers the name; review of b9c4a2e).
  it("a yes to unsubscribe's dialog does not answer bulk_unsubscribe's", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    newsletter(["https://x.example/u/1"]);
    const call = await wire();
    const r1 = await call("unsubscribe", { threadId: "t1" });
    asksAgain(await call("bulk_unsubscribe", { threadIds: ["t1"] }, { answer: YES_WIRE, state: r1.result.requestState }));
    expect(resolved).toEqual([]);
  });

  it("bulk: a yes to the list holds only for that list — an endpoint that moved is asked about again", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    newsletter(["https://x.example/u/1", "https://x.example/u/2"]);
    const call = await wire();
    const r1 = await call("bulk_unsubscribe", { threadIds: ["t1"] });
    asksAgain(await call("bulk_unsubscribe", { threadIds: ["t1"] }, { answer: YES_WIRE, state: r1.result.requestState }));
    expect(resolved).toEqual([]);
  });
});

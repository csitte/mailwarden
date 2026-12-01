import { describe, it, expect, vi, afterEach, type Mock } from "vitest";
import http from "node:http";
import { PassThrough } from "node:stream";
import type { AddressInfo } from "node:net";
import { McpServer, InMemoryTransport, createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { Client } from "@modelcontextprotocol/client";
import { requestEraWithoutDialog } from "../src/confirm.js";
import { resetSpentDialogStates } from "../src/dialog.js";
import { registerTools } from "../src/tools.js";
import { getAuth } from "../src/auth.js";
import { resetContactedSenders } from "../src/unsubscribe.js";

/**
 * The confirmation dialog on a request that brings its own protocol revision.
 *
 * A 2026-07-28 request carries a per-request `_meta` envelope, client capabilities included. Before
 * step 2 of docs/SDK-2-PLAN.md the server was wired for 2025 only and still served such a request
 * when it came without a handshake: nothing negotiated, no capabilities known, and `ask` read that as
 * "this client cannot show a dialog" and went ahead unasked (Grok review of 0.32.0, 21 Nov 2026, M1).
 *
 * Now the SDK's serving entries take such a request as what it is, a 2026-07-28 request, and its
 * envelope's capabilities decide: a client that declares `elicitation` gets the dialog as
 * `input_required`, one that declares none gets `ask`'s documented answer (go ahead unasked) or
 * `require`'s (refuse). The SDK refuses an envelope without capabilities on its own. The one case left
 * for the old guard is a connection that opened on 2025 and then sends a 2026 envelope: there the
 * push-style dialog is the only one, and it is refused rather than skipped.
 */

// The one-click path resolves the endpoint's host first; the hosts asked for are who a real run would contact.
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

let closeHttp: (() => Promise<void>) | undefined;
afterEach(async () => {
  await closeHttp?.();
  closeHttp = undefined;
  resolved.length = 0;
  resetContactedSenders();
  resetSpentDialogStates();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const envelope = (caps: object) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "probe", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": caps,
});

const CAN_ASK = { elicitation: { form: {} } };
const CANNOT_ASK = {};

const call = (name: string, args: object, caps: object) => ({
  jsonrpc: "2.0" as const,
  id: "call-1",
  method: "tools/call",
  params: { name, arguments: args, _meta: envelope(caps) },
});

const FILTER = ["create_filter", { from: "news@x.example", removeLabels: ["INBOX"] }] as const;

function filterApi() {
  const created: unknown[] = [];
  (getAuth as Mock).mockResolvedValue({
    users: {
      labels: { list: async () => ({ data: { labels: [] } }) },
      settings: { filters: { create: async (r: any) => (created.push(r.requestBody), { data: { id: "f1", ...r.requestBody } }) } },
    },
  });
  return created;
}

/** One newsletter thread with a one-click opt-out at x.example. */
function newsletter() {
  (getAuth as Mock).mockResolvedValue({
    users: {
      threads: {
        get: async () => ({
          data: {
            id: "t1",
            messages: [
              {
                id: "m1",
                payload: {
                  headers: [
                    { name: "From", value: "News <news@x.example>" },
                    { name: "List-Unsubscribe", value: "<https://x.example/u/1>" },
                    { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
                  ],
                },
              },
            ],
          },
        }),
      },
    },
  });
}

function server(): McpServer {
  const s = new McpServer({ name: "mailwarden", version: "0.0.0" });
  registerTools(s);
  return s;
}

/** Over stdio, served as src/index.ts serves it, with no handshake: the request is the first thing the server hears. */
async function overStdio(request: object): Promise<string> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = "";
  stdout.on("data", (c) => (out += c));
  const handle = serveStdio(server, { transport: new StdioServerTransport(stdin, stdout) });
  stdin.write(JSON.stringify(request) + "\n");
  await expect.poll(() => out.includes('"id":"call-1"'), { timeout: 5000 }).toBe(true);
  await handle.close();
  return out;
}

/** An HTTP endpoint served as src/http.ts serves it; returns a poster with a 2026-07-28 request's headers. */
async function httpEndpoint(): Promise<(request: { method: string; params: { name: string } }) => Promise<string>> {
  const handler = toNodeHandler(createMcpHandler(server, { legacy: "stateless" }));
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    await handler(req, res, JSON.parse(body));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  closeHttp = () => new Promise((r) => srv.close(() => r()));
  const port = (srv.address() as AddressInfo).port;
  return (request) => postTo(port, request);
}

async function overHttp(request: { method: string; params: { name: string } }): Promise<string> {
  return (await httpEndpoint())(request);
}

function postTo(port: number, request: { method: string; params: { name: string } }): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": request.method,
          "mcp-name": request.params.name,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve(text));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(request));
  });
}

/** A connection that opened on 2025 (initialize), then a request with a 2026-07-28 envelope. */
async function mixed(request: object): Promise<string> {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  serveStdio(server, { transport: st });
  const answers: unknown[] = [];
  ct.onmessage = (m) => answers.push(m);
  await ct.start();
  await ct.send({
    jsonrpc: "2.0",
    id: "init",
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: { elicitation: {} }, clientInfo: { name: "p", version: "0" } },
  });
  await expect.poll(() => answers.length, { timeout: 5000 }).toBe(1);
  await ct.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await ct.send(request as never);
  await expect.poll(() => answers.length, { timeout: 5000 }).toBe(2);
  return JSON.stringify(answers[1]);
}

describe("requestEraWithoutDialog", () => {
  it("names the negotiated revision when that one rules the dialog out", () => {
    expect(requestEraWithoutDialog("2026-07-28", undefined)).toBe("2026-07-28");
    expect(requestEraWithoutDialog("2027-01-01", {})).toBe("2027-01-01");
  });

  it("names 2026-07-28 for a request that carries any per-request envelope key, whatever it claims", () => {
    expect(requestEraWithoutDialog(undefined, envelope(CAN_ASK))).toBe("2026-07-28");
    expect(requestEraWithoutDialog("2025-11-25", { "io.modelcontextprotocol/logLevel": "info" })).toBe("2026-07-28");
    expect(requestEraWithoutDialog(undefined, { "io.modelcontextprotocol/protocolVersion": "2025-11-25" })).toBe("2026-07-28");
  });

  it("is undefined for a 2025 request: nothing negotiated or a 2025 revision, and no envelope", () => {
    expect(requestEraWithoutDialog(undefined, undefined)).toBeUndefined();
    expect(requestEraWithoutDialog("2025-11-25", undefined)).toBeUndefined();
    expect(requestEraWithoutDialog("2025-06-18", {})).toBeUndefined();
  });
});

describe("a 2026-07-28 tools/call with no handshake", () => {
  it.each([
    ["over stdio", overStdio],
    ["over HTTP", overHttp],
  ])("%s, from a client that declares elicitation: asked as input_required, and no filter is created", async (_n, send) => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const answer = await send(call(...FILTER, CAN_ASK));
    expect(answer).toMatch(/"resultType":"input_required"/);
    expect(answer).toMatch(/Create a Gmail filter\?/);
    expect(created).toEqual([]);
  });

  it.each([
    ["over stdio", overStdio],
    ["over HTTP", overHttp],
  ])("%s, from a client that declares no elicitation: require refuses, and no filter is created", async (_n, send) => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "require");
    const created = filterApi();
    const answer = await send(call(...FILTER, CANNOT_ASK));
    expect(answer).toMatch(/declined_by_user/);
    expect(answer).toMatch(/cannot show a confirmation dialog/);
    expect(created).toEqual([]);
  });

  it("from a client that declares no elicitation: ask goes ahead unasked, as it does for such a 2025 client", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    await overStdio(call(...FILTER, CANNOT_ASK));
    expect(created).toHaveLength(1);
  });

  it("under off the same request creates the filter, so the question above is the dialog's", async () => {
    const created = filterApi();
    await overStdio(call(...FILTER, CAN_ASK));
    expect(created).toHaveLength(1);
  });
});

describe("a dialog over HTTP, round trip (review of b9c4a2e)", () => {
  // Each round is a new HTTP request to a new server instance: the state must verify across them.
  it("the answer comes back in a second request, and a yes creates the filter once", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = filterApi();
    const post = await httpEndpoint();
    const first = JSON.parse((await post(call(...FILTER, CAN_ASK))).replace(/^[\s\S]*?(\{)/, "$1").trim());
    expect(first.result.resultType).toBe("input_required");
    expect(created).toEqual([]);
    const retry = call(...FILTER, CAN_ASK);
    const params = { ...retry.params, inputResponses: { confirm: { action: "accept", content: { confirm: true } } }, requestState: first.result.requestState };
    const second = await post({ ...retry, id: "call-2", params } as never);
    expect(second).not.toMatch(/input_required|declined_by_user/);
    expect(created).toHaveLength(1);
  });
});

describe("the same request on the tools that contact a sender", () => {
  // Grok's delta review (21 Nov 2026, L1): with only create_filter under test, the call context
  // could be dropped from either unsubscribe path and the suite stayed green.
  it.each([
    ["unsubscribe", { threadId: "t1" }],
    ["bulk_unsubscribe", { threadIds: ["t1"] }],
  ])("%s under ask is asked as input_required, and nobody is contacted", async (name, args) => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    newsletter();
    const answer = await overStdio(call(name, args, CAN_ASK));
    expect(answer).toMatch(/"resultType":"input_required"/);
    expect(answer).toMatch(/x\.example/);
    expect(resolved).toEqual([]);
  });

  it("unsubscribe under off is served and reaches the sender's host, so the question above is the dialog's", async () => {
    newsletter();
    await overStdio(call("unsubscribe", { threadId: "t1" }, CAN_ASK));
    expect(resolved).toEqual(["x.example"]);
  });
});

describe("a connection that opened on 2025 and then sends a 2026-07-28 envelope", () => {
  it.each([
    ["create_filter", FILTER[1], () => filterApi()],
    ["unsubscribe", { threadId: "t1" }, () => (newsletter(), [])],
  ] as const)("%s under ask is refused, not done unasked", async (name, args, setup) => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    const created = setup();
    const answer = await mixed(call(name, args, CAN_ASK));
    expect(answer).toMatch(/declined_by_user/);
    expect(answer).toMatch(/mixed connection/);
    expect(created).toEqual([]);
    expect(resolved).toEqual([]);
  });
});

describe("a call cancelled while its dialog is open (Grok review of 0.32.0, L1)", () => {
  it("withdraws the question: the sender is free again, and a yes that arrives later contacts nobody", async () => {
    vi.stubEnv("MAILWARDEN_CONFIRM", "ask");
    newsletter();
    const s = server();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: { elicitation: {} } });
    const pending: ((a: unknown) => void)[] = [];
    client.setRequestHandler("elicitation/create", () => new Promise((r) => pending.push(r)) as never);
    await Promise.all([s.connect(st), client.connect(ct)]);

    const abort = new AbortController();
    const first = client.callTool({ name: "unsubscribe", arguments: { threadId: "t1" } }, { signal: abort.signal });
    await expect.poll(() => pending.length, { timeout: 5000 }).toBe(1);
    abort.abort();
    await expect(first).rejects.toThrow();

    // A retry is asked again instead of being told another call is contacting this sender.
    const second = client.callTool({ name: "unsubscribe", arguments: { threadId: "t1" } });
    await expect.poll(() => pending.length, { timeout: 5000 }).toBe(2);
    pending[1]({ action: "decline" });
    const res: any = await second;
    expect(JSON.stringify(res.content)).toMatch(/did not confirm/);
    expect(JSON.stringify(res.content)).not.toMatch(/right now/);

    // The withdrawn question is answered after all: it answers nothing.
    pending[0]({ action: "accept", content: { confirm: true } });
    await new Promise((r) => setTimeout(r, 50));
    expect(resolved).toEqual([]);
    await s.close();
  });
});

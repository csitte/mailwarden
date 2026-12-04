import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/server";
import { createHttpApp, type HttpConfig } from "../src/http.js";

/**
 * The Express wiring of `--http`, driven over a real socket (review 949, MW01). The pure helpers
 * are tested in test/http.test.ts; this file holds that the app actually applies them, in front of
 * the MCP handler and in front of the JSON parser (MW04). Each check was switched off once and a
 * test here went red.
 */

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const make = () => new McpServer({ name: "mailwarden", version: "0.0.0" });

async function serve(over: Partial<HttpConfig> = {}): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  const app = await createHttpApp(
    { port, host: "127.0.0.1", bearer: "s3cret", allowNoToken: false, extraAllowedHosts: [], ...over },
    make,
  );
  srv.on("request", app);
  close = () => new Promise((r) => srv.close(() => r()));
  return port;
}

interface Reply {
  status: number;
  body: string;
}

function post(port: number, headers: Record<string, string>, body: string): Promise<Reply> {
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
          host: `127.0.0.1:${port}`,
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** HTTP/1.0 lets a request leave Host out; Node's parser answers a 1.1 request without it itself. */
function postWithoutHost(port: number, body: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.end(
        "POST /mcp HTTP/1.0\r\n" +
          "Content-Type: application/json\r\n" +
          "Accept: application/json, text/event-stream\r\n" +
          "Authorization: Bearer s3cret\r\n" +
          `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
          body,
      );
    });
    let raw = "";
    sock.on("data", (c) => (raw += c));
    sock.on("end", () => resolve({ status: Number(raw.split(" ")[1]), body: raw }));
    sock.on("error", reject);
  });
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
});
const DISCOVER = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} });
const ERA_2026 = { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" };
const AUTH = { authorization: "Bearer s3cret" };

describe("createHttpApp — the wiring --http serves", () => {
  it("lets a request with the right Host and bearer through to the MCP handler", async () => {
    const port = await serve();
    const r = await post(port, AUTH, INITIALIZE);
    expect(r.status).toBe(200);
    expect(r.body).toContain('"protocolVersion"');
  });

  it("answers 401 without the bearer, on both eras", async () => {
    const port = await serve();
    expect((await post(port, {}, INITIALIZE)).status).toBe(401);
    expect((await post(port, ERA_2026, DISCOVER)).status).toBe(401);
    expect((await post(port, { authorization: "Bearer wrong" }, INITIALIZE)).status).toBe(401);
  });

  it("answers 403 to a foreign Host on a loopback bind, even with the bearer (DNS rebinding)", async () => {
    const port = await serve();
    expect((await post(port, { ...AUTH, host: "evil.example" }, INITIALIZE)).status).toBe(403);
    expect((await post(port, { ...AUTH, ...ERA_2026, host: `evil.example:${port}` }, DISCOVER)).status).toBe(403);
  });

  it("answers 403 to a request without a Host header on a loopback bind", async () => {
    const port = await serve();
    expect((await postWithoutHost(port, INITIALIZE)).status).toBe(403);
  });

  it("checks Host on a 127.0.0.0/8 bind other than 127.0.0.1 too (MW07)", async () => {
    const srv = http.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    // Bound address and configured host differ on purpose: the check reads the configuration.
    const app = await createHttpApp(
      { port, host: "127.0.0.2", bearer: undefined, allowNoToken: true, extraAllowedHosts: [] },
      make,
    );
    srv.on("request", app);
    close = () => new Promise((r) => srv.close(() => r()));
    expect((await post(port, { host: "evil.example" }, INITIALIZE)).status).toBe(403);
    expect((await post(port, { host: `127.0.0.2:${port}` }, INITIALIZE)).status).toBe(200);
  });

  it("refuses an unauthenticated request before parsing its body (MW04)", async () => {
    const port = await serve();
    const r = await post(port, {}, "{not json");
    expect(r.status).toBe(401);
    expect(r.body).not.toMatch(/SyntaxError|node_modules|\bat\s/);
  });

  it("answers a malformed body from an authorized client with a bare 400, no stack", async () => {
    const port = await serve();
    const r = await post(port, AUTH, "{not json");
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body)).toEqual({ error: "bad request" });
  });

  it("runs without a bearer only when configured so (MAILWARDEN_ALLOW_NO_TOKEN)", async () => {
    const port = await serve({ bearer: undefined, allowNoToken: true });
    expect((await post(port, {}, INITIALIZE)).status).toBe(200);
  });
});

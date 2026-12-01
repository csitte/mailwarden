import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { McpServer, InMemoryTransport, createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { Client } from "@modelcontextprotocol/client";

/**
 * mailwarden serves both protocol eras (docs/SDK-2-PLAN.md, step 2): 2026-07-28, where the
 * confirmation dialog travels as `input_required` (src/dialog.ts), and the 2025 revisions, where it
 * stays a push-style request. The SDK's serving entries pick the era from the client's opening:
 * `serveStdio` on stdio, `createMcpHandler` per HTTP request.
 *
 * Until step 2 these tests held the opposite: hand-wired 2025 transports that refused
 * `server/discover`, because on 2026-07-28 every dialog would have been gone. Claude Code 2.1.332
 * opens with `server/discover`, declares `elicitation` on every request and fulfils `input_required`
 * itself (measured 1 Dec 2026 with a logging stub), so it now gets 2026-07-28 and the dialog with it.
 */

const DISCOVER = {
  jsonrpc: "2.0" as const,
  id: "probe-1",
  method: "server/discover",
  params: {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "probe", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    },
  },
};

const make = () => new McpServer({ name: "mailwarden", version: "0.0.0" });

let closeHttp: (() => Promise<void>) | undefined;
afterEach(async () => {
  await closeHttp?.();
  closeHttp = undefined;
});

describe("protocol era", () => {
  it("stdio, served the way src/index.ts serves it, answers server/discover with 2026-07-28", async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const answers: any[] = [];
    ct.onmessage = (m) => answers.push(m);
    serveStdio(make, { transport: st });
    await ct.start();
    await ct.send(DISCOVER);
    await expect.poll(() => answers.length).toBe(1);
    expect(answers[0].result.supportedVersions).toContain("2026-07-28");
  });

  it.each([
    ["a 2025 client (initialize)", undefined, "2025-11-25"],
    ["a client pinned to 2026-07-28", { mode: { pin: "2026-07-28" } } as const, "2026-07-28"],
  ])("stdio serves %s on its own revision", async (_n, versionNegotiation, revision) => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    serveStdio(make, { transport: st });
    const client = new Client({ name: "test", version: "0.0.0" }, versionNegotiation ? { versionNegotiation } : {});
    await client.connect(ct);
    expect((client as unknown as { getNegotiatedProtocolVersion(): string }).getNegotiatedProtocolVersion()).toBe(revision);
  });

  /** An HTTP endpoint wired the way src/http.ts wires it: `createMcpHandler` behind Node's adapter. */
  async function httpServer(): Promise<number> {
    const handler = toNodeHandler(createMcpHandler(make, { legacy: "stateless" }));
    const srv = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      await handler(req, res, JSON.parse(body));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    closeHttp = () => new Promise((r) => srv.close(() => r()));
    return (srv.address() as AddressInfo).port;
  }

  function post(port: number, body: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...extraHeaders },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  it("HTTP answers server/discover with 2026-07-28", async () => {
    const reply = await post(await httpServer(), DISCOVER, { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" });
    expect(reply.status).toBe(200);
    expect(reply.text).toMatch(/"supportedVersions":\[[^\]]*"2026-07-28"/);
  });

  it("HTTP still serves a 2025 request, statelessly, as before", async () => {
    const reply = await post(await httpServer(), { jsonrpc: "2.0", id: "l", method: "ping", params: {} });
    expect(reply.status).toBe(200);
    expect(reply.text).toMatch(/"id":"l","result":\{\}|"result":\{\},"jsonrpc":"2.0","id":"l"/);
  });

  // The published package ships without its lockfile, so a caret range would let an install pick a
  // newer SDK whose serving entries negotiate differently, untested (Grok review of 0.32.0, L2).
  it("package.json pins the SDK packages the wiring rests on to exact versions", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    for (const name of ["@modelcontextprotocol/server", "@modelcontextprotocol/node"]) {
      expect(pkg.dependencies[name], name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it("src/index.ts and src/http.ts serve through the SDK's era-picking entries", () => {
    const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const httpSrc = readFileSync(new URL("../src/http.ts", import.meta.url), "utf8");
    expect(index).toMatch(/\bserveStdio\(/);
    expect(httpSrc).toMatch(/\bcreateMcpHandler\(/);
    // A hand-wired 2025 transport would answer server/discover with -32601 again, and every
    // 2026-capable client would quietly drop back to 2025.
    expect(index).not.toMatch(/new StdioServerTransport\(/);
    expect(httpSrc).not.toMatch(/new NodeStreamableHTTPServerTransport\(/);
  });
});

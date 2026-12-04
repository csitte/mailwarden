import { CliError, debugEnabled } from "./cli.js";
import { resolveEnabledTiers } from "./tiers.js";
import { timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ErrorRequestHandler } from "express";

/**
 * Streamable HTTP transport for remote hosting (VPS / claude.ai custom connector).
 *
 * Security posture (secure-by-default):
 * - Binds to 127.0.0.1 by default — NOT every interface — so a bare `--http`
 *   isn't reachable from the LAN. Override with MAILWARDEN_HOST for real hosting.
 * - Refuses to start unauthenticated: without MAILWARDEN_TOKEN the endpoint would
 *   hand any reachable client full mailbox control. Set the token, or explicitly
 *   opt into MAILWARDEN_ALLOW_NO_TOKEN=1 for a trusted, isolated network.
 * - Validates the Host header for a loopback bind (DNS-rebinding defense): a
 *   browser tricked into resolving an attacker domain to 127.0.0.1 still sends
 *   the attacker's Host, which the allowlist rejects.
 *
 * The pure helpers below are exported so this policy is unit-tested without
 * standing up a real server.
 */

export interface HttpConfig {
  port: number;
  host: string;
  bearer: string | undefined;
  allowNoToken: boolean;
  extraAllowedHosts: string[];
}

/**
 * Parse PORT to a valid TCP port, defaulting to 8787 when unset/blank. A
 * malformed value (`Number("abc")` → NaN) must fail fast with an actionable
 * message rather than reach `app.listen(NaN)`, which silently binds a random port.
 */
export function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 8787;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new CliError(`Invalid PORT "${raw}" — must be an integer between 1 and 65535.`);
  }
  return n;
}

export function readHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  return {
    port: parsePort(env.PORT),
    host: env.MAILWARDEN_HOST ?? "127.0.0.1",
    bearer: env.MAILWARDEN_TOKEN || undefined,
    allowNoToken: env.MAILWARDEN_ALLOW_NO_TOKEN === "1",
    extraAllowedHosts: (env.MAILWARDEN_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

/**
 * The whole of 127.0.0.0/8 is loopback, not just 127.0.0.1: a bind to 127.0.0.2 is reachable by a
 * rebinding browser just the same, and used to switch the Host check off (review 949, MW07).
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "::1" || h === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** `host:port` as a Host header spells it: an IPv6 literal in brackets, a name in lower case. */
function hostPort(host: string, port: number): string {
  const h = host.toLowerCase();
  return h.includes(":") && !h.startsWith("[") ? `[${h}]:${port}` : `${h}:${port}`;
}

/** Throws with an actionable message when `--http` would expose an unauthenticated endpoint. */
export function assertAuthConfigured(cfg: HttpConfig): void {
  if (!cfg.bearer && !cfg.allowNoToken) {
    throw new CliError(
      "Refusing to start --http without a bearer token — this would expose full Gmail access to any reachable client. " +
        "Set MAILWARDEN_TOKEN=<secret>, or set MAILWARDEN_ALLOW_NO_TOKEN=1 to run unauthenticated (only on a trusted, isolated network).",
    );
  }
}

/**
 * Warn when `--http` would serve `download_attachment` and `export_thread` with no download fence.
 *
 * `destPath` is chosen by the MCP client. Without `MAILWARDEN_DOWNLOAD_DIR` there is nothing to
 * resolve it against, so an authenticated client can write anywhere the server process can —
 * which `src/gmail.ts` already names in a comment ("without the fence, an HTTP-hosted deployment
 * would hand every client an arbitrary file write on the server") without anything acting on it.
 *
 * A warning rather than a refusal, unlike `assertAuthConfigured`. The missing token exposes the
 * whole mailbox to anyone who can reach the port; this exposes the filesystem to a client that
 * already authenticated, and existing deployments rely on the current behaviour. Refusing to
 * start would break them for a narrower threat — so this says it out loud and keeps going.
 *
 * Silent in two cases, both by design: with the fence configured there is nothing to warn about,
 * and a `read`-tier deployment never registers `download_attachment` at all, so a warning there
 * would be about a tool that does not exist. Returns the message, or null.
 */
export function downloadFenceWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.MAILWARDEN_DOWNLOAD_DIR) return null;
  if (!resolveEnabledTiers(env).has("manage")) return null;
  return (
    "mailwarden: MAILWARDEN_DOWNLOAD_DIR is not set. `download_attachment` and `export_thread` take " +
    "the destination path from the client, so over HTTP any authorized client can write to any path " +
    "this process can reach. Set MAILWARDEN_DOWNLOAD_DIR=<dir> to confine both to one directory, or " +
    "run with MAILWARDEN_TOOLS=read if the deployment does not need to save files."
  );
}

/** Host:port values accepted for a loopback bind, plus any MAILWARDEN_ALLOWED_HOSTS extras. */
export function buildAllowedHosts(cfg: HttpConfig): Set<string> {
  const hosts = new Set<string>([
    `127.0.0.1:${cfg.port}`,
    `localhost:${cfg.port}`,
    `[::1]:${cfg.port}`,
  ]);
  hosts.add(hostPort(cfg.host, cfg.port));
  for (const h of cfg.extraAllowedHosts) hosts.add(h.toLowerCase());
  return hosts;
}

/**
 * Host-header allowlist is enforced only for a loopback bind — the DNS-rebinding
 * threat model. A non-loopback bind is deliberate remote hosting where the
 * operator's proxy/infrastructure owns Host validation (and the bearer token
 * guards access), so we don't second-guess the Host there.
 */
export function hostHeaderAllowed(
  cfg: HttpConfig,
  allowed: Set<string>,
  hostHeader: string | undefined,
): boolean {
  if (!isLoopbackHost(cfg.host)) return true;
  // HTTP/1.1 requires Host, and a browser always sends one. A request without it is refused too:
  // the SDK transport used until step 2 of docs/SDK-2-PLAN.md did so (enableDnsRebindingProtection),
  // and the serving entry that replaced it checks no Host at all, so this is now the only check.
  if (!hostHeader) return false;
  // Host names are case-insensitive (RFC 9110 4.2.3); `LOCALHOST:8787` is the same origin.
  return allowed.has(hostHeader.toLowerCase());
}

/** Constant-time bearer comparison so the token can't be guessed byte-by-byte via timing. */
export function bearerAuthorized(bearer: string | undefined, header: string | undefined): boolean {
  if (!bearer) return true;
  const expected = Buffer.from(`Bearer ${bearer}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * Stateless: the SDK's `createMcpHandler` builds a fresh McpServer from the factory for every
 * request — a single shared McpServer must NOT serve concurrent requests, since each connect()
 * replaces the previous transport and cross-wires in-flight requests. It serves both protocol eras:
 * a 2026-07-28 request on its own (the dialog travels as `input_required`, and the answer comes back
 * in a new request, so for the first time a dialog can work over HTTP — src/dialog.ts), a 2025
 * request through the stateless fallback, as before (no dialog: a per-request instance never saw
 * the client's `initialize`).
 *
 * Host and bearer checks stay in front, in our Express app; the handler itself checks neither, so
 * these two are the only line (the SDK transport replaced in step 2 had a second Host check). Both
 * run BEFORE the body is parsed: an unauthenticated client must not reach the JSON parser, whose
 * failure page in a non-production Express carries a stack trace with install paths (review 949,
 * MW04). The app is built here without a port, so test/http-app.test.ts drives the real wiring
 * (review 949, MW01: before, switching either check off left every test green).
 */
export async function createHttpApp(cfg: HttpConfig, makeServer: () => McpServer) {
  const { toNodeHandler } = await import("@modelcontextprotocol/node");
  const { createMcpHandler } = await import("@modelcontextprotocol/server");
  const express = (await import("express")).default;
  const allowedHosts = buildAllowedHosts(cfg);

  const app = express();
  app.disable("x-powered-by");

  app.use((req, res, next) => {
    if (!hostHeaderAllowed(cfg, allowedHosts, req.headers.host)) {
      res.status(403).json({ error: "forbidden host" });
      return;
    }
    next();
  });

  app.use((req, res, next) => {
    if (!bearerAuthorized(cfg.bearer, req.headers.authorization)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    next();
  });

  app.use(express.json({ limit: "1mb" })); // MCP requests are small; cap the body to bound abuse

  const mcp = toNodeHandler(
    createMcpHandler(() => makeServer(), {
      legacy: "stateless",
      onerror: (err) => {
        if (debugEnabled(process.env)) console.error("mailwarden (http):", err);
      },
    }),
  );

  app.post("/mcp", async (req, res) => {
    await mcp(req, res, req.body);
  });

  // Express's default error page prints the stack outside production; answer with the status alone.
  const errors: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = (err as { status?: unknown } | undefined)?.status;
    const code = typeof status === "number" && status >= 400 && status < 500 ? status : 500;
    res.status(code).json({ error: code === 500 ? "internal error" : "bad request" });
  };
  app.use(errors);

  return app;
}

/* v8 ignore start */
export async function startHttp(makeServer: () => McpServer): Promise<void> {
  const cfg = readHttpConfig();
  assertAuthConfigured(cfg);
  const fenceWarning = downloadFenceWarning();
  if (fenceWarning) console.error(fenceWarning);
  const app = await createHttpApp(cfg, makeServer);
  app.listen(cfg.port, cfg.host, () =>
    console.error(`mailwarden MCP server (HTTP) on http://${cfg.host}:${cfg.port}/mcp`),
  );
}
/* v8 ignore stop */

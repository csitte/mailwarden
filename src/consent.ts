/**
 * The browser consent flow, in-house.
 *
 * This used to be `@google-cloud/local-auth`. That package is a sample helper that stopped at
 * 3.0.1 and pins `google-auth-library@^9`, which pins `gaxios@6`, which is where four `uuid`
 * advisories live — so it could not be updated, only removed. What it did is ~80 lines: run a
 * loopback HTTP server, send the user to Google, take the `code` off the redirect, exchange it.
 *
 * Two things are deliberately different from what it did:
 *
 * - **The callback server binds to 127.0.0.1**, not to every interface. local-auth called
 *   `server.listen(port)` with no host, so for the seconds the consent screen was open, any host
 *   on the LAN could reach the callback endpoint and hand it a `code`.
 * - **The request carries a `state` parameter** and the callback is rejected unless it comes back
 *   unchanged. Without it, anything that can reach the callback can complete the flow with an
 *   authorization code of its own choosing (CSRF); the check is one comparison and closes it.
 *
 * And one thing is deliberately the same: the redirect URI comes from the credentials file, with
 * only its port replaced. Google matches it against what is registered for the client, so a
 * "cleaner" URI of our own choosing would break every existing setup.
 *
 * Two additions since (December 2026):
 *
 * - **PKCE (RFC 7636, S256).** The state check refuses a callback we did not start; it does not
 *   stop a program on this machine that reads the real callback's `code` from exchanging it first,
 *   since a desktop client's secret sits in `credentials.json` next to it. With PKCE the code is
 *   worth nothing without the verifier, which never leaves this process. Google recommends it for
 *   installed apps on a loopback redirect.
 * - **A pasted redirect.** The browser does not have to run on this machine. The user approves
 *   anywhere, the browser's redirect to 127.0.0.1 fails to load there, and the address it shows is
 *   pasted back into this terminal. It goes through the same checks as a callback that arrived on
 *   the socket: the path, then the state, then the code, which is exchanged with the verifier.
 *   `--auth --manual` asks for this and opens no browser; a plain `--auth` on a terminal accepts it
 *   too, for the case where the callback page does not load although the browser is local.
 */
import { OAuth2Client } from "google-auth-library";
import type { CodeChallengeMethod, Credentials } from "google-auth-library";
import http from "node:http";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { AddressInfo } from "node:net";
import { CliError } from "./cli.js";

/** How long to wait for the user to finish at Google before giving up. */
export const CONSENT_TIMEOUT_MS = 5 * 60_000;

/**
 * The same with `--manual`: the address has to travel to another machine's browser and the
 * redirect back by hand, which takes longer than a click in a local window.
 */
export const MANUAL_CONSENT_TIMEOUT_MS = 10 * 60_000;

/**
 * A PKCE pair (RFC 7636): 32 random bytes as the verifier (43 base64url characters, within the
 * RFC's 43–128), and its SHA-256 as the challenge. The challenge goes to Google with the consent
 * request; the verifier only with the code exchange, from this process.
 */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export type CallbackVerdict =
  | { ok: true; code: string }
  | { ok: false; status: number; body: string; reason: string | null };

/**
 * Decide what a request to the loopback server means. Pure, so every branch is unit-tested
 * without a browser or a socket.
 *
 * `reason` is null when the request is simply not the callback (a favicon fetch, a stray probe):
 * those must not fail the flow, because the real callback may still be on its way. A non-null
 * `reason` ends the flow with that message.
 *
 * The body is fixed text in every branch — nothing from the query string is ever echoed back into
 * the page, so a crafted redirect cannot turn this into a reflected-XSS surface on localhost.
 */
export function parseCallback(
  rawUrl: string | undefined,
  expect: { path: string; state: string },
): CallbackVerdict {
  let url: URL;
  try {
    url = new URL(rawUrl ?? "/", "http://127.0.0.1");
  } catch {
    return { ok: false, status: 400, body: "Bad request.", reason: null };
  }
  if (url.pathname !== expect.path) {
    return { ok: false, status: 404, body: "Not the mailwarden callback.", reason: null };
  }
  const q = url.searchParams;
  // A request to the right path that carries none of OAuth's parameters is not a callback at all
  // — a browser prefetch, someone opening the port out of curiosity, a health probe. Ending the
  // flow on it would let any stray request kill a consent that is still in flight. Only a request
  // that *claims* to be a callback (code/error/state) is judged, and then strictly.
  if (!q.has("code") && !q.has("error") && !q.has("state")) {
    return { ok: false, status: 404, body: "Not the mailwarden callback.", reason: null };
  }
  if (q.has("error")) {
    const err = q.get("error") || "unknown";
    return {
      ok: false,
      status: 200,
      body: "Authorization was rejected. You can close this tab and return to the terminal.",
      // Google's own words for the refusal; `access_denied` is simply "the user clicked Cancel".
      reason:
        err === "access_denied"
          ? "Authorization was declined at the consent screen."
          : `Google refused the authorization: ${err}.`,
    };
  }
  // The state check comes before the code is looked at: a callback we did not initiate must not
  // get as far as being exchanged, whatever it carries.
  const state = q.get("state");
  if (!state || !timingSafeEqualStr(state, expect.state)) {
    return {
      ok: false,
      status: 400,
      body: "This callback did not come from the request mailwarden started.",
      reason: "The consent callback carried the wrong state parameter and was rejected.",
    };
  }
  const code = q.get("code");
  if (!code) {
    return {
      ok: false,
      status: 400,
      body: "No authorization code in the callback.",
      reason: "Google's callback carried no authorization code.",
    };
  }
  return { ok: true, code };
}

/** Constant-time string compare that does not leak length through an early return. */
function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export type PasteVerdict =
  | { kind: "code"; code: string }
  /** Not the address we wait for; say what is wanted and keep waiting. */
  | { kind: "hint"; message: string }
  /** The address of a callback that ends the flow: refused, or declined at Google. */
  | { kind: "fail"; reason: string };

/**
 * What a line pasted into the terminal means. Pure, so every branch is a unit test.
 *
 * Only the whole address is taken, never a bare code: the state travels in the address, and a code
 * without it could have come from a consent this process did not start. The address then goes
 * through `parseCallback`, so a pasted redirect is held to exactly the rules of one that reached
 * the socket. Returns null for a blank line.
 */
export function parsePastedRedirect(
  line: string,
  expect: { path: string; state: string },
): PasteVerdict | null {
  // A terminal or a chat may add quotes or angle brackets around a copied address.
  const s = line.trim().replace(/^["'<]+/, "").replace(/["'>]+$/, "");
  if (s === "") return null;
  const wanted =
    "Paste the whole address from the browser's address bar after you approved — it starts with " +
    `http://127.0.0.1 or http://localhost, ends in ${expect.path}?… and carries code= and state=.`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { kind: "hint", message: `That is not an address. ${wanted}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind: "hint", message: `That is not the address the browser ended on. ${wanted}` };
  }
  const verdict = parseCallback(url.pathname + url.search, expect);
  if (verdict.ok) return { kind: "code", code: verdict.code };
  if (verdict.reason !== null) return { kind: "fail", reason: verdict.reason };
  return { kind: "hint", message: `That address is not the mailwarden callback. ${wanted}` };
}

/**
 * Hands each line typed into the terminal to `onLine`, and calls `onEnd` when no more can come
 * (stdin closed); returns a function that stops listening.
 */
export type LineSource = (onLine: (line: string) => void, onEnd: () => void) => () => void;

/** The terminal's lines. Only attached where a person can paste: see `runConsentFlow`. */
function stdinLines(onLine: (line: string) => void, onEnd: () => void): () => void {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", onLine);
  rl.on("close", onEnd);
  return () => {
    rl.close();
    // readline resumed stdin; pausing it again lets the process exit once the flow is done.
    process.stdin.pause();
  };
}

/**
 * The redirect URI to use, given what the credentials file registered and the port we actually
 * got. Pure so the port substitution is tested directly.
 *
 * A desktop ("installed") client gets an ephemeral port: Google allows any port on the loopback
 * address for those, and a fixed one would collide with whatever else is on 3000. A web client
 * must keep the registered port, since that exact URI is what Google will match.
 */
export function resolveRedirect(
  registered: string,
  kind: "installed" | "web",
  actualPort: number,
): { url: string; path: string } {
  const u = new URL(registered);
  if (kind === "installed") u.port = String(actualPort);
  return { url: u.toString(), path: u.pathname };
}

/** The port to listen on before we know the ephemeral one: 0 = let the OS choose. */
export function listenPortFor(registered: string, kind: "installed" | "web"): number {
  if (kind === "installed") return 0;
  const port = new URL(registered).port;
  return port ? Number(port) : 80;
}

/**
 * How to hand a URL to the platform's browser.
 *
 * Windows is the interesting one. `start` is a cmd builtin, and cmd splits its command line on
 * `&` — of which an OAuth URL has one before every parameter. Passed through unescaped, the
 * browser receives everything up to the first `&` and Google refuses the truncated request with
 * "Required parameter is missing: response_type", which reads like a bug in the request we built
 * rather than in how it was opened. Caret-escaping each `&` and passing the line verbatim keeps
 * the URL intact; percent-encoding passes through untouched (verified on Windows 11, both with
 * and without matching environment variables set).
 *
 * Pure, so the escaping is a unit test rather than something only a live consent screen catches.
 */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform,
): { cmd: string; args: string[]; verbatim: boolean } {
  if (platform === "win32") {
    // The empty string is `start`'s window-title argument: without it, a quoted URL would be
    // taken as the title and nothing would open.
    return { cmd: "cmd", args: ["/c", "start", "", url.replace(/&/g, "^&")], verbatim: true };
  }
  if (platform === "darwin") return { cmd: "open", args: [url], verbatim: false };
  return { cmd: "xdg-open", args: [url], verbatim: false };
}

/** Open the system browser. Never through a shell, so the URL is never re-parsed as a command. */
function openBrowser(url: string): void {
  const { cmd, args, verbatim } = browserCommand(url, process.platform);
  try {
    spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      ...(verbatim ? { windowsVerbatimArguments: true } : {}),
    }).unref();
  } catch {
    // Headless box, no xdg-open, locked-down desktop — the URL is printed either way, so this is
    // a convenience that failed, not the flow failing.
  }
}

export interface ConsentOptions {
  clientId: string;
  clientSecret: string;
  /** The first redirect_uri from the credentials file, as registered with Google. */
  registeredRedirect: string;
  kind: "installed" | "web";
  scopes: string[];
  /**
   * `--auth --manual`: open no browser, and wait for the redirect address to be pasted (the
   * callback on the socket is still accepted, e.g. through `ssh -L`).
   */
  manual?: boolean;
  /** Injected in tests; defaults to the real browser and the real clock. */
  open?: (url: string) => void;
  timeoutMs?: number;
  /**
   * Where pasted lines come from. Injected in tests. By default the terminal, and only when a
   * person can type into it: with `--manual`, or when stdin is a TTY. A server's stdin (a pipe from
   * the MCP host) is never read here.
   */
  lines?: LineSource;
}

/**
 * Run the consent flow and return a client carrying the resulting credentials.
 *
 * `prompt: "consent"` is set on purpose. Without it Google returns a refresh token only on a
 * user's FIRST authorization, so re-running `--auth` after a token went stale would complete
 * happily and hand back credentials that cannot be refreshed — the exact dead end the caller
 * then has to report. Asking for consent every time is the right trade for a command the user
 * ran explicitly.
 */
export async function runConsentFlow(opts: ConsentOptions): Promise<Credentials> {
  const state = crypto.randomBytes(32).toString("base64url");
  const pkce = pkcePair();
  const client = new OAuth2Client({ clientId: opts.clientId, clientSecret: opts.clientSecret });
  const manual = opts.manual === true;
  const lineSource: LineSource | undefined =
    opts.lines ?? (manual || process.stdin.isTTY === true ? stdinLines : undefined);

  return await new Promise<Credentials>((resolve, reject) => {
    let settled = false;
    // One code is exchanged, whichever way it came first: a callback on the socket and a pasted
    // address can both arrive (a browser on this machine plus a copy of its address), and the
    // second exchange would fail at Google anyway, after the first had already succeeded.
    let exchanging = false;
    let stopLines: (() => void) | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopLines?.();
      // Close to new connections, then let the response flush. `unref` keeps a lingering
      // keep-alive socket from holding the process open after we are done.
      server.close();
      server.unref();
      fn();
    };

    const exchange = (code: string) => {
      if (exchanging) return;
      exchanging = true;
      client
        .getToken({ code, redirect_uri: redirectUrl, codeVerifier: pkce.verifier })
        .then(({ tokens }) => finish(() => resolve(tokens)))
        .catch((e) => finish(() => reject(e)));
    };

    const server = http.createServer((req, res) => {
      const verdict = parseCallback(req.url, { path: redirectPath, state });
      if (verdict.ok) {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("Authorization complete. You can close this tab and return to the terminal.");
        exchange(verdict.code);
        return;
      }
      res.writeHead(verdict.status, { "content-type": "text/plain; charset=utf-8" });
      res.end(verdict.body);
      // Once a code is being exchanged, a later bad callback ends nothing: the consent already
      // succeeded, and failing now would throw away the token Google is handing over.
      if (verdict.reason !== null && !exchanging) finish(() => reject(new CliError(verdict.reason!)));
    });

    server.on("error", (e) => finish(() => reject(e)));

    const timeoutMs = opts.timeoutMs ?? (manual ? MANUAL_CONSENT_TIMEOUT_MS : CONSENT_TIMEOUT_MS);
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(new CliError("Timed out waiting for the browser consent to complete.")),
        ),
      timeoutMs,
    );

    let redirectUrl = "";
    let redirectPath = "/";

    // 127.0.0.1, not every interface: the callback is for this machine only.
    server.listen(listenPortFor(opts.registeredRedirect, opts.kind), "127.0.0.1", () => {
      if (settled) return;
      const port = (server.address() as AddressInfo).port;
      const resolved = resolveRedirect(opts.registeredRedirect, opts.kind, port);
      redirectUrl = resolved.url;
      redirectPath = resolved.path;
      const authUrl = client.generateAuthUrl({
        redirect_uri: redirectUrl,
        access_type: "offline",
        prompt: "consent",
        scope: opts.scopes.join(" "),
        state,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256" as CodeChallengeMethod,
      });
      if (lineSource) {
        stopLines = lineSource(
          (line) => {
            if (settled || exchanging) return;
            const pasted = parsePastedRedirect(line, { path: redirectPath, state });
            if (pasted === null) return;
            if (pasted.kind === "code") exchange(pasted.code);
            else if (pasted.kind === "fail") finish(() => reject(new CliError(pasted.reason)));
            else console.error(`mailwarden: ${pasted.message}`);
          },
          () => {
            // `--manual` waits for a paste. With stdin closed (`< /dev/null`, an agent running the
            // command, ssh without a terminal) none can come, and ten silent minutes ending in
            // "timed out" would name the wrong cause. A plain `--auth` keeps waiting for its browser.
            if (!manual || settled || exchanging) return;
            finish(() =>
              reject(
                new CliError(
                  "`--auth --manual` needs a terminal to paste the address into, and its input is closed. " +
                    "Run it in an interactive terminal (with ssh, a session that has one).",
                ),
              ),
            );
          },
        );
      }
      if (manual) {
        console.error(
          "mailwarden: open this address in a browser on any machine, sign in and approve:\n" +
            `${authUrl}\n` +
            `Google then sends the browser to ${redirectUrl}?state=…&code=…, which will not load unless the ` +
            "browser runs on this machine. Copy that whole address from the address bar, paste it " +
            `here and press Enter. Waiting up to ${Math.round(timeoutMs / 60_000)} minutes.`,
        );
        return;
      }
      console.error(`mailwarden: opening the consent screen. If no browser opens, visit:\n${authUrl}`);
      if (lineSource) {
        console.error(
          "mailwarden: if the page after approving does not load, paste its address here and press Enter.",
        );
      }
      (opts.open ?? openBrowser)(authUrl);
    });
  });
}

/**
 * One IMAP connection: TLS, login, commands in order, and a close when the caller is done or the
 * connection has been idle for a moment. Every command passes `assertAllowed` first.
 */
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { assertAllowed, quoted, ResponseSplitter, responseText, withoutSecrets, type CommandSet, type RawResponse } from "./protocol.js";

export interface ImapEndpoint {
  host: string;
  port: number;
  user: string;
}

export type ImapCredential = { kind: "password"; secret: string } | { kind: "xoauth2"; accessToken: string };

/** A failed command, with the server's own words. */
export class ImapCommandError extends Error {
  constructor(
    readonly command: string,
    readonly status: "NO" | "BAD" | "BYE",
    readonly serverText: string,
  ) {
    super(`IMAP ${command}: ${status} ${serverText}`);
  }
}

const netError = (message: string, code: string): Error => Object.assign(new Error(message), { code });

/** Opens the byte stream; tests hand in an in-memory one. */
export type Connector = (endpoint: ImapEndpoint) => Duplex;

/**
 * TLS on the given port, with the operating system's trust store next to Node's own where this
 * Node can read it: a local mail scanner (Kaspersky on the PC this was built on) re-signs IMAP
 * with a root only Windows trusts. Certificate verification stays on either way.
 */
export const tlsConnector: Connector = ({ host, port }) => {
  const getCa = (tls as unknown as { getCACertificates?: (t: string) => string[] }).getCACertificates;
  const ca = getCa ? [...getCa("default"), ...getCa("system")] : undefined;
  return tls.connect({ host, port, servername: host, ...(ca ? { ca } : {}) });
};

interface Waiter {
  tag: string;
  shown: string;
  /** What the command carried that no message may repeat, even when the server echoes it. */
  secrets: string[];
  untagged: RawResponse[];
  resolve: (r: RawResponse[]) => void;
  reject: (e: Error) => void;
}

export interface ImapSessionOptions {
  set: CommandSet;
  connector?: Connector;
  /** Milliseconds without an answer before the connection is given up. */
  timeoutMs?: number;
}

export class ImapSession {
  private sock: Duplex | undefined;
  private splitter = new ResponseSplitter();
  private waiters: Waiter[] = [];
  private greeting: { resolve: (r: RawResponse) => void; reject: (e: Error) => void } | undefined;
  private n = 0;
  private closed = false;
  capabilities = new Set<string>();

  /** False once the connection failed or was closed; a new one has to be opened then. */
  get alive(): boolean {
    return !this.closed && !!this.sock;
  }

  constructor(
    private readonly endpoint: ImapEndpoint,
    private readonly opts: ImapSessionOptions,
  ) {}

  /** Connects and logs in. */
  async open(credential: ImapCredential): Promise<void> {
    const sock = (this.opts.connector ?? tlsConnector)(this.endpoint);
    this.sock = sock;
    (sock as Duplex & { setTimeout?: (ms: number) => void }).setTimeout?.(this.opts.timeoutMs ?? 30_000);
    // Transport failures carry the code a socket error would, so the caller retries them as one.
    sock.on("timeout", () => this.fail(netError(`IMAP ${this.endpoint.host}: no answer for ${(this.opts.timeoutMs ?? 30_000) / 1000} s`, "ETIMEDOUT")));
    sock.on("error", (e: Error) => this.fail(e));
    sock.on("close", () => this.fail(netError(`IMAP ${this.endpoint.host}: connection closed`, "ECONNRESET")));
    sock.on("data", (d: Buffer) => this.onData(d));
    const hello = await new Promise<RawResponse>((resolve, reject) => (this.greeting = { resolve, reject }));
    const text = responseText(hello);
    if (!/^\* (OK|PREAUTH)\b/i.test(text)) throw new Error(`IMAP ${this.endpoint.host} refused the connection: ${text.slice(0, 200)}`);
    this.readCapabilities(text);
    if (!this.capabilities.size) for (const r of await this.cmd("CAPABILITY")) this.readCapabilities(responseText(r));
    if (/^\* PREAUTH/i.test(text)) return;
    await this.login(credential);
  }

  private async login(c: ImapCredential): Promise<void> {
    const { user } = this.endpoint;
    if (c.kind === "xoauth2") {
      const ir = Buffer.from(`user=${user}\x01auth=Bearer ${c.accessToken}\x01\x01`, "utf8").toString("base64");
      await this.cmd(`AUTHENTICATE XOAUTH2 ${ir}`, "AUTHENTICATE XOAUTH2", [ir, c.accessToken]);
    } else if (this.capabilities.has("AUTH=PLAIN") && this.capabilities.has("SASL-IR")) {
      // The password goes base64-encoded, so quotes, backslashes and non-ASCII need no IMAP quoting.
      const ir = Buffer.from(`\0${user}\0${c.secret}`, "utf8").toString("base64");
      await this.cmd(`AUTHENTICATE PLAIN ${ir}`, "AUTHENTICATE PLAIN", [ir, c.secret]);
    } else {
      const q = quoted(c.secret);
      await this.cmd(`LOGIN ${quoted(user)} ${q}`, "LOGIN", [c.secret, q.slice(1, -1)]);
    }
    // Servers may announce more after login; ask again rather than trust the greeting's list.
    this.capabilities.clear();
    for (const r of await this.cmd("CAPABILITY")) this.readCapabilities(responseText(r));
  }

  private readCapabilities(text: string): void {
    const m = /CAPABILITY ([^\]]*)/i.exec(text);
    if (m) for (const c of m[1].trim().split(/\s+/)) this.capabilities.add(c.toUpperCase());
  }

  /**
   * Sends one command and resolves with its untagged responses once the tagged OK arrives.
   * `shown` replaces the command in any error, and `secrets` are cut out of the server's answer
   * (a server may echo the login line in its NO), so a credential never lands in a message.
   */
  cmd(command: string, shown?: string, secrets: string[] = []): Promise<RawResponse[]> {
    try {
      assertAllowed(command, this.opts.set);
    } catch (e) {
      return Promise.reject(e);
    }
    if (this.closed || !this.sock) return Promise.reject(netError("IMAP connection is closed", "ECONNRESET"));
    const tag = `M${++this.n}`;
    return new Promise((resolve, reject) => {
      this.waiters.push({ tag, shown: shown ?? command.split(" ").slice(0, 3).join(" "), secrets, untagged: [], resolve, reject });
      this.sock!.write(`${tag} ${command}\r\n`);
    });
  }

  private onData(d: Buffer): void {
    for (const r of this.splitter.push(d)) this.onResponse(r);
  }

  private onResponse(r: RawResponse): void {
    const first = r.segments[0];
    if (this.greeting) {
      const g = this.greeting;
      this.greeting = undefined;
      g.resolve(r);
      return;
    }
    const w = this.waiters[0];
    if (first.startsWith("+")) {
      // Only AUTHENTICATE gets a continuation here (with SASL-IR, only when it failed); an empty
      // line ends the exchange and the server answers NO.
      this.sock?.write("\r\n");
      return;
    }
    if (first.startsWith("* ")) {
      if (/^\* BYE\b/i.test(first) && !w) return;
      w?.untagged.push(r);
      return;
    }
    if (!w || !first.startsWith(`${w.tag} `)) return;
    this.waiters.shift();
    const rest = first.slice(w.tag.length + 1);
    const status = rest.split(" ", 1)[0].toUpperCase();
    if (status === "OK") w.resolve(w.untagged);
    else w.reject(new ImapCommandError(w.shown, status === "BAD" ? "BAD" : "NO", withoutSecrets(rest.slice(status.length + 1), w.secrets)));
  }

  private fail(e: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.greeting?.reject(e);
    this.greeting = undefined;
    for (const w of this.waiters.splice(0)) w.reject(e);
    this.sock?.destroy();
  }

  /** Logs out and closes. Safe to call twice and after a failure. */
  async close(): Promise<void> {
    if (this.closed || !this.sock) return;
    await Promise.race([this.cmd("LOGOUT").catch(() => undefined), new Promise((r) => setTimeout(r, 2_000))]);
    this.closed = true;
    this.sock.destroy();
  }
}

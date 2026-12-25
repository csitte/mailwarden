/**
 * List-Unsubscribe (RFC 2369 / RFC 8058) — inspecting a mailing list's opt-out
 * options, and performing the one-click HTTPS opt-out.
 *
 * This is mailwarden's ONLY outbound request to a host other than the mailbox's own
 * (Google, or the configured IMAP server), so the
 * rules around it are deliberately tight:
 *
 *  - **The URL is never a tool parameter.** It is read from the `List-Unsubscribe`
 *    header of the addressed message and nothing else. If the model could pass a
 *    URL, an injected mail could turn this into an exfiltration channel (mailbox
 *    content in the query string) — the same reasoning that keeps the account out
 *    of the tool schema (see SECURITY.md).
 *  - **The request body is fixed** (`List-Unsubscribe=One-Click`) and the response
 *    body is discarded: only the status code flows back into the model's context,
 *    so the endpoint cannot answer with instructions.
 *  - **Only RFC 8058 one-click** is automated, i.e. the sender must have opted in
 *    via `List-Unsubscribe-Post`. A plain `https:` link is meant for a human in a
 *    browser and is surfaced, not fetched.
 *  - **`mailto:` opt-outs are never performed** — they would require sending mail,
 *    which mailwarden has no tool for, and whose endpoint the egress guard refuses. NOT
 *    because the granted scope lacks the capability: in the `manage` tier that scope is
 *    `gmail.modify`, which Google does accept on `messages.send`. They are reported for
 *    the human.
 *  - **SSRF guards:** https only, default port, no credentials in the URL, and
 *    every hop (including redirects) must resolve exclusively to public addresses.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { DEFAULT_CALL_BUDGET_SECONDS } from "./budget.js";
import { ToolError } from "./cli.js";
import { parseSender } from "./digest.js";
import { isThrottled, type Gmail, type ThreadSummary } from "./gmail.js";

/**
 * An opt-out link found in the message body rather than in a header.
 *
 * Reported, never fetched, and never automatable — see {@link findBodyOptOutLinks}.
 */
export interface BodyOptOutLink {
  /** The absolute `https:` URL, exactly as the message wrote it. */
  url: string;
  /** What made it look like an opt-out: the link's own text, or the URL itself. */
  evidence: "link-text" | "url";
  /** The anchor text, trimmed and shortened — empty for a bare URL in plain text. */
  text: string;
}

/**
 * Opt-out links a message advertises only in its body, for the case where it advertises none in
 * its headers.
 *
 * **Why this exists.** A sender with no `List-Unsubscribe` header still usually puts an
 * unsubscribe link at the foot of the mail. Without this the tool answers "no opt-out options"
 * for such a sender, which is true about the headers and misleading about the mail.
 *
 * **Why it only reports.** `navbuildz/gmail-mcp-server` (read on 2026-09-03) does the other
 * thing: on a missing header it scans the body and issues `fetch(link, {redirect: "follow"})` on
 * what it finds. That is a request to an attacker-chosen URL, taken from attacker-written text,
 * followed across redirects — the exact shape the SSRF guard above exists to prevent, reached by
 * a path that never passes it. So these links are surfaced for a human to judge and are not
 * eligible for {@link oneClickUnsubscribe}, which keeps reading the header and nothing else. The
 * rule at the top of this file is unchanged: the URL is never a tool parameter, and nothing here
 * gives a model a URL it can hand back to be fetched.
 *
 * **Why the vocabulary is narrow.** A false positive here is a link a person may click, so the
 * words below are ones that mean opt-out and little else. "Manage preferences", "email settings"
 * and their kin are deliberately absent: they lead to account pages as often as to opt-out forms,
 * and a wrong link presented as an unsubscribe link is worse than no link at all.
 */
const OPT_OUT_WORDS =
  /unsubscribe|un-subscribe|opt[-_ ]?out|abmelden|abbestellen|newsletter[-_ ]?abmeldung|d[ée]sabonn|desinscri|cancelar[-_ ]?(?:la[-_ ])?suscripci|darse[-_ ]de[-_ ]baja|disiscriv|uitschrijven|afmelden|avsluta[-_ ]?prenumeration/i;

/** `<a href=…>text</a>`, tolerating single, double and unquoted attribute values. */
const ANCHOR = /<a\b[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;

/** A bare absolute https URL in plain text, stopping before trailing punctuation. */
const BARE_URL = /https:\/\/[^\s<>"')\]]+/gi;

/** At most this many candidates: a newsletter footer holds dozens of links. */
const MAX_BODY_CANDIDATES = 5;

/**
 * Anchor text as a person would read it: tags dropped, entities and whitespace collapsed.
 *
 * `joiner` is what a tag leaves behind, and both answers are needed. A space is right for
 * display and for `Click<br>here`; the empty string is right for matching, because senders
 * style mid-word — `<b>Unsub</b>scribe` reads as one word to everyone except a matcher that
 * put a space where the tag was.
 */
function anchorText(html: string, joiner: " " | "" = " "): string {
  return html
    .replace(/<[^>]*>/g, joiner)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether a string is an absolute `https:` URL worth reporting.
 *
 * `http:` is dropped for the same reason the header parser drops it, and a URL carrying
 * credentials is dropped because an opt-out link never legitimately does.
 */
function usableUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  return u.protocol === "https:" && !u.username && !u.password;
}

/**
 * Find opt-out links in a message body. Pure: no request is made, here or by the caller.
 *
 * HTML anchors are read first, since an anchor pairs a URL with the words a reader would have
 * clicked, which is the stronger evidence. Plain text contributes only URLs that carry an
 * opt-out word themselves — a URL merely sitting near the word "unsubscribe" in running text is
 * as likely to be the newsletter's homepage.
 */
export function findBodyOptOutLinks(body: { text?: string; html?: string }): BodyOptOutLink[] {
  const out: BodyOptOutLink[] = [];
  const seen = new Set<string>();
  const add = (url: string, evidence: BodyOptOutLink["evidence"], text: string) => {
    const trimmed = url.trim();
    if (!usableUrl(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push({ url: trimmed, evidence, text: text.slice(0, 120) });
  };

  for (const m of (body.html ?? "").matchAll(ANCHOR)) {
    const href = m[1] ?? m[2] ?? m[3] ?? "";
    const label = anchorText(m[4] ?? "");
    const saysOptOut = OPT_OUT_WORDS.test(label) || OPT_OUT_WORDS.test(anchorText(m[4] ?? "", ""));
    if (saysOptOut) add(href, "link-text", label);
    else if (OPT_OUT_WORDS.test(href)) add(href, "url", label);
  }
  for (const m of (body.text ?? "").matchAll(BARE_URL)) {
    if (OPT_OUT_WORDS.test(m[0])) add(m[0], "url", "");
  }
  return out.slice(0, MAX_BODY_CANDIDATES);
}

/** What a message's List-Unsubscribe headers offer. */
export interface UnsubscribeOptions {
  /** Sender opted into RFC 8058 one-click AND provided an https URL — automatable. */
  oneClick: boolean;
  /** `https:` opt-out URLs, in header order. */
  httpsUrls: string[];
  /** `mailto:` opt-out targets, in header order. mailwarden never sends to these. */
  mailtos: string[];
}

/** Values other than https/mailto (e.g. plain http) are dropped, not surfaced. */
const URI_LIST = /<([^<>]*)>/g;
const ONE_CLICK_POST = /(^|[;,\s])List-Unsubscribe\s*=\s*One-Click([;,\s]|$)/i;

/**
 * Parse `List-Unsubscribe` (+ `List-Unsubscribe-Post`) into the opt-out options.
 * Tolerates folded headers and missing angle brackets around a lone URI, which
 * real senders both produce. Bare `http:` URLs are ignored — downgrading an
 * opt-out to cleartext is not worth automating, and one-click requires https.
 */
export function parseListUnsubscribe(
  listUnsubscribe: string | undefined,
  listUnsubscribePost?: string,
): UnsubscribeOptions {
  const raw = (listUnsubscribe ?? "").trim();
  const candidates: string[] = [];
  const bracketed = raw.match(URI_LIST);
  if (bracketed?.length) {
    for (const m of bracketed) candidates.push(m.slice(1, -1).trim());
  } else if (raw) {
    // No angle brackets at all: treat the whole value as a comma-separated list.
    for (const part of raw.split(",")) candidates.push(part.trim());
  }

  const httpsUrls: string[] = [];
  const mailtos: string[] = [];
  for (const c of candidates) {
    // Header folding can leave newlines inside the brackets.
    const uri = c.replace(/\s+/g, "");
    if (!uri) continue;
    if (/^https:\/\//i.test(uri)) httpsUrls.push(uri);
    else if (/^mailto:/i.test(uri)) mailtos.push(uri);
  }

  return {
    oneClick: httpsUrls.length > 0 && ONE_CLICK_POST.test(listUnsubscribePost ?? ""),
    httpsUrls,
    mailtos,
  };
}

/**
 * Parse and vet an opt-out URL: https, default port, no embedded credentials.
 * A non-default port would let a redirect reach an internal service on a host
 * whose address is public; the address check alone would pass it.
 */
export function validateUnsubscribeUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Unsubscribe URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`Unsubscribe URL must be https (got ${url.protocol.replace(":", "")}).`);
  }
  if (url.username || url.password) {
    throw new Error("Unsubscribe URL must not carry credentials.");
  }
  if (url.port && url.port !== "443") {
    throw new Error(`Unsubscribe URL must use the default https port (got ${url.port}).`);
  }
  return url;
}

/**
 * IPv4 dotted quad → its 4 bytes, or null. Deliberately strict: octal (`0177.0.0.1`),
 * hex (`0x7f.0.0.1`), integer (`2130706433`) and short (`127.1`) notations all return
 * null and therefore fail closed at the caller, rather than being decoded into an
 * address we might then mis-classify.
 */
function parseIpv4Bytes(s: string): number[] | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/**
 * IPv6 literal → its 16 bytes, or null. Handles `::` elision anywhere and a
 * trailing dotted quad (`::ffff:127.0.0.1`).
 *
 * Parsing to bytes is the whole point: matching prefixes as *text* only works for
 * whatever spelling the resolver happens to emit, and `0:0:0:0:0:0:0:1` is the same
 * address as `::1`. Every spelling collapses to the same 16 bytes here.
 */
function parseIpv6Bytes(s: string): number[] | null {
  if (!s.includes(":")) return null;
  let text = s;
  // Fold a trailing dotted quad into the two hex groups it stands for.
  const dotted = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const v4 = parseIpv4Bytes(dotted[1]);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = text.slice(0, -dotted[1].length) + `${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null; // `::` may appear at most once
  const toGroups = (part: string): number[] =>
    part === "" ? [] : part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const left = toGroups(halves[0]);
  const right = halves.length === 2 ? toGroups(halves[1]) : [];
  if ([...left, ...right].some(Number.isNaN)) return null;
  const missing = 8 - left.length - right.length;
  // Without `::` the address must already be complete; with it, at least one group elided.
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...left, ...Array<number>(halves.length === 2 ? missing : 0).fill(0), ...right];
  const bytes: number[] = [];
  for (const g of groups) bytes.push(g >> 8, g & 0xff);
  return bytes;
}

/** True when `bytes` falls inside the CIDR block `prefix`/`bits`. */
function inCidr(bytes: number[], prefix: number[], bits: number): boolean {
  const whole = bits >> 3;
  for (let i = 0; i < whole; i++) if (bytes[i] !== prefix[i]) return false;
  const rest = bits & 7;
  if (rest) {
    const mask = (0xff << (8 - rest)) & 0xff;
    if ((bytes[whole] & mask) !== (prefix[whole] & mask)) return false;
  }
  return true;
}

const cidrs = (v4: boolean, list: [string, number][]) =>
  list.map(([addr, bits]) => {
    const bytes = v4 ? parseIpv4Bytes(addr) : parseIpv6Bytes(addr);
    if (!bytes) throw new Error(`mailwarden: unparsable blocked CIDR ${addr}`); // build-time typo guard
    return [bytes, bits] as const;
  });

/** IPv4 blocks that are not globally reachable (IANA IPv4 Special-Purpose registry). */
const BLOCKED_V4 = cidrs(true, [
  ["0.0.0.0", 8], // "this host on this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT / shared address space
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local — includes 169.254.169.254 (cloud metadata)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. 255.255.255.255 broadcast
]);

/** IPv6 blocks that are not globally reachable (IANA IPv6 Special-Purpose registry). */
const BLOCKED_V6 = cidrs(false, [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["64:ff9b:1::", 48], // local-use IPv4/IPv6 translation
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo
  ["2001:2::", 48], // benchmarking
  ["2001:10::", 28], // ORCHID (deprecated)
  ["2001:20::", 28], // ORCHIDv2
  ["2001:db8::", 32], // documentation — the v6 twin of TEST-NET
  ["2002::", 16], // 6to4 (deprecated), and it embeds an arbitrary IPv4
  ["5f00::", 16], // SRv6 SIDs
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
]);

/** IPv6 blocks carrying an IPv4 address in their last 4 bytes — judge that too. */
const V4_IN_V6 = cidrs(false, [
  ["::", 96], // IPv4-compatible (deprecated) + the unspecified/loopback corner
  ["::ffff:0:0", 96], // IPv4-mapped
  ["::ffff:0:0:0", 96], // IPv4-translated (RFC 2765, deprecated — still spells out an IPv4)
  ["64:ff9b::", 96], // NAT64
]);

/**
 * True for addresses an unsubscribe request must never reach: loopback, private
 * and shared ranges, link-local (incl. the cloud metadata address), multicast,
 * documentation and reserved space — in either family, in any spelling.
 *
 * Anything that does not parse as an address is blocked: the input is a resolver's
 * answer, so an unparsable one means we cannot reason about where the request would
 * go, and that is not a reason to let it through.
 */
export function isBlockedAddress(ip: string): boolean {
  const addr = ip.trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();

  const v4 = parseIpv4Bytes(addr);
  if (v4) return BLOCKED_V4.some(([prefix, bits]) => inCidr(v4, prefix, bits));

  const v6 = parseIpv6Bytes(addr);
  if (!v6) return true;
  if (BLOCKED_V6.some(([prefix, bits]) => inCidr(v6, prefix, bits))) return true;
  // An embedded IPv4 must clear the IPv4 rules as well — but only ever to BLOCK.
  // A public inner address does not excuse the outer prefix (`fd00::8.8.8.8`).
  if (V4_IN_V6.some(([prefix, bits]) => inCidr(v6, prefix, bits))) {
    const inner = v6.slice(12);
    if (BLOCKED_V4.some(([prefix, bits]) => inCidr(inner, prefix, bits))) return true;
  }
  return false;
}

/** Injection seams: the network and the resolver, so tests never touch either. */
export interface UnsubscribeDeps {
  fetch: typeof globalThis.fetch;
  /** Resolve a hostname to every address it maps to. */
  resolveHost: (hostname: string) => Promise<string[]>;
  /** Monotonic-enough clock, injected so the bulk time budget is testable. */
  now?: () => number;
}

export const defaultUnsubscribeDeps: UnsubscribeDeps = {
  fetch: (...args) => globalThis.fetch(...args),
  resolveHost: async (hostname) => {
    const entries = await dnsLookup(hostname, { all: true });
    return entries.map((e) => e.address);
  },
  now: () => Date.now(),
};

/**
 * Reject a hop whose host resolves to anything non-public (all answers must pass).
 *
 * Known residual: `fetch` resolves the name again when it connects, so a resolver
 * that answers differently the second time (DNS rebinding) is not caught here.
 * Closing that would mean pinning the checked address through a custom connector,
 * which `fetch` does not expose. What survives the gap is a *blind* POST with a
 * fixed body whose response is never read — see SECURITY.md.
 */
async function assertPublicHost(url: URL, deps: UnsubscribeDeps, deadline?: AbortSignal): Promise<void> {
  // `url.hostname` is already punycode for an IDN, so a homograph domain resolves
  // as the name it really is — the check sees what the connection will see.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  try {
    // The deadline covers resolution too. `AbortSignal` cannot cancel a
    // `dns.lookup` in flight, but racing it means a stalled resolver returns
    // control on time instead of holding the tool call open indefinitely.
    addresses = await (deadline
      ? Promise.race([
          deps.resolveHost(host),
          new Promise<never>((_, reject) => {
            if (deadline.aborted) reject(new Error("timed out"));
            deadline.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
          }),
        ])
      : deps.resolveHost(host));
  } catch (err) {
    throw new Error(
      `Could not resolve the unsubscribe host ${host}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!addresses.length) throw new Error(`The unsubscribe host ${host} resolved to no address.`);
  const blocked = addresses.filter((a) => isBlockedAddress(a));
  if (blocked.length) {
    throw new Error(
      `The unsubscribe host ${host} resolves to a non-public address (${blocked.join(", ")}) — refusing to call it.`,
    );
  }
}

export interface OneClickResult {
  /** The URL actually called last (after any redirects). */
  url: string;
  status: number;
  ok: boolean;
  /** How many redirects were followed. */
  redirects: number;
}

const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const USER_AGENT = "mailwarden (+https://github.com/csitte/mailwarden)";

/**
 * Error codes that prove a request never left this machine: no connection was set up, or the TLS
 * handshake failed before a byte of HTTP was written. Any other failure after `fetch` was called —
 * a reset, a hang-up, a timeout, a malformed answer — may come after the endpoint had the request.
 */
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);

/**
 * True only when a failed `fetch` proves nothing was sent: every error code in the chain (the
 * error, its `cause`s, the members of an `AggregateError` from trying several addresses) is one of
 * {@link NOT_SENT_CODES}. Anything the walk cannot vouch for counts as "may have been sent": no code
 * at all, a link in the chain that ends without a code (a non-object, or an error with neither a code
 * nor a cause), or a chain deeper than the walk follows.
 *
 * That includes the deadline: our own `AbortSignal.timeout` fires as a `TimeoutError` with no string
 * code, whether the connection was still being set up or the endpoint already had the request, so a
 * timeout always counts as sent. (undici's own connect timeout would carry `UND_ERR_CONNECT_TIMEOUT`,
 * but it defaults to the same 10 s as our deadline, which starts earlier and so fires first.)
 */
export function provablyNotSent(err: unknown): boolean {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let unknown = false;
  const walk = (e: unknown, depth: number): void => {
    if (depth > 4 || !e || typeof e !== "object") {
      unknown = true;
      return;
    }
    if (seen.has(e)) return;
    seen.add(e);
    const code = (e as { code?: unknown }).code;
    const cause = (e as { cause?: unknown }).cause;
    const members = (e as { errors?: unknown }).errors;
    const hasMembers = Array.isArray(members) && members.length > 0;
    if (typeof code === "string") codes.push(code);
    else if (cause === undefined && !hasMembers) unknown = true;
    if (cause !== undefined) walk(cause, depth + 1);
    if (hasMembers) for (const m of members as unknown[]) walk(m, depth + 1);
  };
  walk(err, 0);
  return !unknown && codes.length > 0 && codes.every((c) => NOT_SENT_CODES.has(c));
}

/**
 * A one-click request that failed AFTER it may have reached the sender: a hop had already answered
 * (a redirect that the vetting then refused, or one too many), or the connection broke without
 * proof that nothing was sent. The caller must treat the sender as contacted — retrying would
 * risk telling them twice that the address is live.
 */
export class UnsubscribeRequestError extends ToolError {
  /** The URL of the last request that was started. */
  readonly url: string;
  constructor(url: string, cause: unknown) {
    // undici wraps the real failure: "fetch failed" alone says nothing, its cause does.
    const inner = cause instanceof Error ? cause.cause : undefined;
    const detail =
      (cause instanceof Error ? cause.message : String(cause)) + (inner instanceof Error ? `: ${inner.message}` : "");
    super(
      "network_error",
      `The unsubscribe request to ${new URL(url).host} failed after it was sent (${detail}). ` +
        "It may have reached the sender, so mailwarden counts this sender as contacted and makes no " +
        "further request to them in this session; call unsubscribe with force:true to send again.",
      // Not retryable: calling again unchanged only reports the sender as already contacted.
      false,
    );
    this.cause = cause;
    this.name = "UnsubscribeRequestError";
    this.url = url;
  }
}

/**
 * Perform the RFC 8058 one-click opt-out: POST `List-Unsubscribe=One-Click` to
 * the sender's https endpoint. Redirects are followed manually (up to
 * MAX_REDIRECTS) so every hop is re-validated — a permissive endpoint must not
 * be able to bounce the request onto an internal host. 301/302/303 switch to GET
 * per the usual rules; 307/308 repeat the POST.
 *
 * The response body is never read: only the status code is returned.
 *
 * A failure before the first request starts (vetting, resolution, a non-public host) is thrown as
 * it is: nothing was sent. A failure after that is thrown as {@link UnsubscribeRequestError} unless
 * it proves nothing left ({@link provablyNotSent}) and no hop had answered yet.
 */
export async function oneClickUnsubscribe(
  rawUrl: string,
  deps: UnsubscribeDeps = defaultUnsubscribeDeps,
  timeoutMs = TIMEOUT_MS,
): Promise<OneClickResult> {
  let url = validateUnsubscribeUrl(rawUrl);
  let method: "POST" | "GET" = "POST";
  // ONE budget for the whole chain, not per hop — a per-hop timeout would let a
  // redirecting endpoint stall the tool call for MAX_REDIRECTS × TIMEOUT_MS.
  const deadline = AbortSignal.timeout(timeoutMs);
  // The last request started, and whether any hop has answered: together they decide whether a
  // failure may come after the sender already had the request.
  let started: string | undefined;
  let answered = false;

  try {
    for (let redirects = 0; ; redirects++) {
      await assertPublicHost(url, deps, deadline);
      started = url.toString();
      const res = await deps.fetch(started, {
        method,
        redirect: "manual",
        headers:
          method === "POST"
            ? { "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT }
            : { "user-agent": USER_AGENT },
        body: method === "POST" ? "List-Unsubscribe=One-Click" : undefined,
        signal: deadline,
      });
      answered = true;
      // Discard the body unread — it must not reach the model, and an unconsumed
      // stream would keep the socket open.
      try {
        await res.body?.cancel();
      } catch {
        /* body already consumed or not a real stream (tests) */
      }

      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location) {
        return { url: url.toString(), status: res.status, ok: res.status >= 200 && res.status < 300, redirects };
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new Error(`The unsubscribe endpoint redirected more than ${MAX_REDIRECTS} times.`);
      }
      url = validateUnsubscribeUrl(new URL(location, url).toString());
      if (res.status !== 307 && res.status !== 308) method = "GET";
    }
  } catch (err) {
    if (started === undefined || (!answered && provablyNotSent(err))) throw err;
    throw new UnsubscribeRequestError(started, err);
  }
}

// ---- IO layer: the two operations the tools expose ----

/** What a thread offers, without touching the network. */
export interface UnsubscribeInfo extends UnsubscribeOptions {
  threadId: string;
  messageId: string;
  from: string;
  subject: string;
  /**
   * Any opt-out option at all was advertised **in the headers**.
   *
   * Deliberately unaffected by `bodyCandidates`: this flag has meant "the sender advertised an
   * opt-out the standard way" since it existed, and widening it to include body links would
   * silently change what every existing caller reads it as.
   */
  hasUnsubscribe: boolean;
  /**
   * Opt-out links found in the message body, present only when the headers offered none.
   *
   * For a human to open. Never fetched here, and not usable by the `unsubscribe` tool — that one
   * reads the header and nothing else.
   */
  bodyCandidates: BodyOptOutLink[];
}

/**
 * Read-only: report a thread's opt-out options. Makes no outbound request to the sender.
 *
 * When the headers advertise nothing, the message body is searched for opt-out links before
 * answering — otherwise a sender who puts its unsubscribe link only in the footer, as many do,
 * comes back as having no opt-out at all, which is true of the headers and wrong about the mail.
 * That search costs one `full` thread fetch and happens only in that case; a thread with a
 * `List-Unsubscribe` header is answered from the metadata fetch alone, as before.
 */
export async function inspectUnsubscribe(gmail: Gmail, threadId: string): Promise<UnsubscribeInfo> {
  const h = await gmail.getUnsubscribeHeaders(threadId);
  const options = parseListUnsubscribe(h.listUnsubscribe, h.listUnsubscribePost);
  const hasUnsubscribe = options.httpsUrls.length > 0 || options.mailtos.length > 0;
  const bodyCandidates = hasUnsubscribe
    ? []
    : findBodyOptOutLinks(await gmail.getMessageBodies(threadId, h.messageId));
  return {
    threadId,
    messageId: h.messageId,
    from: h.from,
    subject: h.subject,
    ...options,
    hasUnsubscribe,
    bodyCandidates,
  };
}

export interface UnsubscribeResult {
  threadId: string;
  messageId: string;
  from: string;
  /** True only when the one-click POST was made AND the endpoint accepted it. */
  unsubscribed: boolean;
  /** The endpoint called, if one was. */
  url?: string;
  status?: number;
  /** Why nothing was sent, or why the endpoint's answer was not a success. */
  reason?: string;
  /**
   * Set when no request was made because one had ALREADY GONE OUT to this sender —
   * earlier in the same bulk call, or earlier in this server process. Names that
   * thread. That includes a request that failed after it was sent, since it may have
   * arrived, and a call that is still running for this sender (dialog open, request
   * unanswered). A sender whose earlier thread only produced a refusal, or whose request
   * provably never left (connection refused, name or TLS failure), is not recorded, so
   * this thread still gets its own try.
   */
  duplicateOf?: string;
  /** Everything the message advertised, so a human can finish what we won't do. */
  options: UnsubscribeOptions;
}

/** What a sender advertised when the request to it went out. */
interface ContactRecord {
  threadId: string;
  urls: string[];
  /** The request failed after it was sent ({@link UnsubscribeRequestError}): it may or may not have arrived. */
  unconfirmed?: true;
  /**
   * A call is still working on this sender: its dialog is open or its request has not settled. Held
   * so that a second call made meanwhile (a client that gave up waiting and retried, two calls in
   * parallel) cannot send as well. Released again if that call ends without sending anything.
   */
  pending?: true;
}

/** The sentence a duplicate's reason adds about the earlier record, if it is not a plain answer. */
function earlierNote(earlier: ContactRecord): string {
  if (earlier.pending) {
    return (
      " That call has not finished yet (its confirmation dialog is open or its request has not been answered); " +
      "if it ends without sending anything, the sender is free again and this thread can be retried."
    );
  }
  if (earlier.unconfirmed) {
    return " That request failed after it was sent, so it may have arrived; force:true on unsubscribe sends again.";
  }
  return "";
}

/**
 * Hold `key` for the call about to contact it, and return how to settle the hold: "sent" (an
 * answer came back), "unconfirmed" (it failed after it was sent), or "nothing" (refusal, declined
 * dialog, a failure that proves nothing left). Must be called with no `await` between the duplicate
 * check and the hold, so two calls cannot both pass the check. Never called over a pending record
 * (force:true does not pass one), so there is at most one hold per sender and `before` is always a
 * finished record or nothing.
 */
function holdSender(key: string, threadId: string, urls: string[]): (outcome: "sent" | "unconfirmed" | "nothing") => void {
  const before = contactedSenders.get(key);
  const hold: ContactRecord = { threadId, urls, pending: true };
  contactedSenders.set(key, hold);
  return (outcome) => {
    if (outcome === "sent") contactedSenders.set(key, { threadId, urls });
    else if (outcome === "unconfirmed") contactedSenders.set(key, { threadId, urls, unconfirmed: true });
    else if (contactedSenders.get(key) === hold) {
      // Back to what stood before: nothing (a first attempt) or the record a force:true call overrode.
      if (before) contactedSenders.set(key, before);
      else contactedSenders.delete(key);
    }
  };
}

/**
 * Senders this process has already contacted, for the lifetime of the process.
 *
 * `bulk_unsubscribe` never sends twice to one sender *within* a call, but nothing
 * spanned calls — and this is the one action mailwarden takes that reaches a
 * stranger and cannot be taken back. A client that times out and retries, or an
 * assistant that runs the same request twice, told the sender twice that the
 * address is live. So the record outlives the call.
 *
 * Deliberately in memory only. Persisting it would mean a second kind of local
 * state next to the token, and mailwarden keeps none (no mailbox mirror, no
 * index) — a promise worth more than covering the restart case. What it does
 * cover is the case that actually happens: a retry inside one server's lifetime.
 * The `force` option exists for the deliberate second attempt, e.g. after an
 * endpoint answered 500.
 */
const contactedSenders = new Map<string, ContactRecord>();

/** The address a dedupe keys on: the envelope address, or the raw header if unparseable. */
function senderKeyOf(from: string): string {
  return parseSender(from).email || from.trim().toLowerCase();
}

/**
 * The two kinds of dedupe key, each in its own namespace. Every key carries one of these prefixes,
 * so no From header can spell out a host key: with a bare prefix on host keys only, a From of
 * "opt-out host x.example" collided with a sender-less message at x.example (Grok review of
 * 0.32.1, N2).
 */
const SENDER_KEY = "sender:";
const HOST_KEY = "host:";

/**
 * Who a request for this thread would reach, for the one-request-per-sender record: the sender's
 * address, or, when the From header is missing or blank, the host of the endpoint a real run would
 * POST to. Without that fallback such a message had no key at all, so nothing deduped it and no
 * call held it: two calls at once could both send (Grok review of 0.32.0, N3). The host is the
 * wider choice on purpose: two lists at one host then count as one sender, and the cost of that
 * mistake is a refusal that force:true overrides, not a second request. "" only when no request
 * would go out anyway (no usable one-click endpoint).
 */
function dedupeKeyOf(info: UnsubscribeInfo): string {
  const sender = senderKeyOf(info.from);
  if (sender) return SENDER_KEY + sender;
  const endpoint = planUnsubscribe(info).endpoint;
  return endpoint ? HOST_KEY + new URL(endpoint).hostname : "";
}

/** For a duplicate found by host: says why "this sender" means a host here. */
function hostKeyNote(key: string, earlier: ContactRecord): string {
  if (!key.startsWith(HOST_KEY)) return "";
  return (
    ` This message names no sender, so it is matched by its opt-out host (${key.slice(HOST_KEY.length)}):` +
    " a different list at that host counts as the same sender" +
    // force:true never gets past a call that is still running.
    (earlier.pending ? "." : ", and force:true on unsubscribe contacts it anyway.")
  );
}

/** Test seam — a fresh process starts with an empty record, tests need the same. */
export function resetContactedSenders(): void {
  contactedSenders.clear();
}

/** How many distinct senders this process has contacted or is contacting right now (held by a running call). */
export function contactedSenderCount(): number {
  return contactedSenders.size;
}

export interface UnsubscribeThreadOptions {
  /**
   * Contact the sender even though a request already went out to it in this
   * process. For the deliberate retry — the endpoint failed, or the first attempt
   * was for a different list of the same sender.
   */
  force?: boolean;
  /**
   * Called once the endpoint is known and just before the request goes out — never for a refusal,
   * which contacts nobody. Throwing stops the request; nothing is recorded as contacted. This is
   * where MAILWARDEN_CONFIRM puts its question to the user.
   */
  beforeRequest?: (endpoint: string, info: UnsubscribeInfo) => Promise<void>;
}

/**
 * Perform the one-click opt-out for a thread, if the sender supports it.
 * Returns a structured refusal (rather than throwing) when the message offers no
 * automatable option — the caller needs the alternatives, not an error.
 *
 * A sender already contacted in this process is refused the same way, unless
 * `force` is set: repeating the request tells them a second time that the address
 * is live and buys nothing.
 */
export async function unsubscribeThread(
  gmail: Gmail,
  threadId: string,
  deps: UnsubscribeDeps = defaultUnsubscribeDeps,
  opts: UnsubscribeThreadOptions = {},
): Promise<UnsubscribeResult> {
  const info = await inspectUnsubscribe(gmail, threadId);
  const key = dedupeKeyOf(info);
  const earlier = key ? contactedSenders.get(key) : undefined;

  // force:true is the deliberate second attempt after a FINISHED one. It never gets past a call that
  // is still running: that would mean two requests in flight, and two holds whose releases could
  // restore each other and leave the sender held for good.
  if (earlier && (opts.force !== true || earlier.pending)) {
    const elsewhere = info.httpsUrls.length > 0 && !info.httpsUrls.some((u) => earlier.urls.includes(u));
    return {
      threadId: info.threadId,
      messageId: info.messageId,
      from: info.from,
      unsubscribed: false,
      duplicateOf: earlier.threadId,
      reason: earlier.pending
        ? `Another call is contacting this sender right now (thread ${earlier.threadId}) — no second request made.` +
          earlierNote(earlier) +
          hostKeyNote(key, earlier)
        : `A request already went out to this sender in this session (thread ${earlier.threadId}) — no second one made. ` +
          (earlier.unconfirmed ? "That request failed after it was sent, so it may have arrived. " : "") +
          (elsewhere
            ? "This thread advertises a DIFFERENT opt-out endpoint, so it may be a separate list from the same sender: "
            : "Pass force:true to contact them again, e.g. if the first attempt failed: ") +
          "re-run with force:true." +
          hostKeyNote(key, earlier),
      options: { oneClick: info.oneClick, httpsUrls: info.httpsUrls, mailtos: info.mailtos },
    };
  }

  // Held from here (no await since the check above) until the outcome is known, dialog included.
  const settle = key ? holdSender(key, threadId, info.httpsUrls) : () => {};
  let res: UnsubscribeResult;
  try {
    res = await unsubscribeFromInfo(info, deps, TIMEOUT_MS, opts.beforeRequest);
  } catch (err) {
    // Sent, then failed: it may have arrived, so the sender counts as contacted. Every other throw
    // (a declined dialog, vetting, a connection that provably never opened) sent nothing.
    settle(err instanceof UnsubscribeRequestError ? "unconfirmed" : "nothing");
    throw err;
  }
  // `url` is set exactly when an endpoint answered. A refusal must not block the next
  // thread from the same sender.
  settle(res.url ? "sent" : "nothing");
  return res;
}

/**
 * The decision half of an unsubscribe, with no side effect: given what a thread
 * advertises, either the endpoint a real run would POST to, or the structured
 * refusal explaining why nothing would be sent. Pure, so the dry run and the real
 * run cannot disagree about which endpoint (if any) is in play — the real run calls
 * this and then acts on `endpoint`; the dry run calls this and reports it.
 */
export function planUnsubscribe(
  info: UnsubscribeInfo,
): { base: Omit<UnsubscribeResult, "unsubscribed">; endpoint?: string; refusal?: UnsubscribeResult } {
  const base = {
    threadId: info.threadId,
    messageId: info.messageId,
    from: info.from,
    options: { oneClick: info.oneClick, httpsUrls: info.httpsUrls, mailtos: info.mailtos },
  };

  if (!info.hasUnsubscribe) {
    return {
      base,
      refusal: { ...base, unsubscribed: false, reason: "The message advertises no List-Unsubscribe option." },
    };
  }
  if (!info.oneClick) {
    const reason = info.httpsUrls.length
      ? "The sender offers an unsubscribe link but did not opt into RFC 8058 one-click " +
        "(no List-Unsubscribe-Post header) — the link is meant to be opened by a human in a browser. " +
        "It is listed in `options.httpsUrls`."
      : "The only opt-out offered is a mailto: address, which would require sending mail — " +
        "mailwarden cannot send. It is listed in `options.mailtos`.";
    return { base, refusal: { ...base, unsubscribed: false, reason } };
  }

  // A header may list several https URIs. Take the first the vetting accepts —
  // throwing because URI #1 has a stray port while #2 is fine would strand a
  // perfectly good opt-out. All of them unusable is a refusal, not an error.
  const usable = info.httpsUrls.find((u) => {
    try {
      validateUnsubscribeUrl(u);
      return true;
    } catch {
      return false;
    }
  });
  if (!usable) {
    return {
      base,
      refusal: {
        ...base,
        unsubscribed: false,
        reason:
          "The sender's one-click endpoint did not pass vetting (https and the default port only, " +
          "no credentials in the URL). The advertised URLs are listed in `options.httpsUrls`.",
      },
    };
  }
  return { base, endpoint: usable };
}

/**
 * The half of `unsubscribeThread` that acts, split out so a bulk run can inspect
 * a thread once — to group by sender before deciding — instead of fetching the
 * same headers twice.
 */
async function unsubscribeFromInfo(
  info: UnsubscribeInfo,
  deps: UnsubscribeDeps = defaultUnsubscribeDeps,
  timeoutMs = TIMEOUT_MS,
  beforeRequest?: UnsubscribeThreadOptions["beforeRequest"],
): Promise<UnsubscribeResult> {
  const plan = planUnsubscribe(info);
  if (plan.refusal) return plan.refusal;
  if (beforeRequest) await beforeRequest(plan.endpoint!, info);

  const res = await oneClickUnsubscribe(plan.endpoint!, deps, timeoutMs);
  return {
    ...plan.base,
    unsubscribed: res.ok,
    url: res.url,
    status: res.status,
    ...(res.ok ? {} : { reason: `The unsubscribe endpoint answered ${res.status}.` }),
  };
}

// ---- Subscriptions: which senders keep writing, and can you get off the list ----

/** One sender's footprint across a sampled mailbox slice. */
export interface SubscriptionGroup {
  /** Lowercased email address — the grouping key — or "(unknown)". */
  sender: string;
  /** Best display name seen for this sender, or "" if only a bare address. */
  name: string;
  threads: number;
  unread: number;
  /** Newest thread from this sender in the sample: what to inspect or act on. */
  newestThreadId: string;
  /**
   * ISO bounds of what the SAMPLE saw of this sender; "" when no date parsed. Both
   * ends are sample-bounded, not sender-bounded — a query capped at `max` threads
   * only reaches back as far as those threads go, which on a busy mailbox is days.
   * Frequency, if a caller wants it, is `threads` across this span, judged with that
   * caveat in view. There is deliberately no precomputed rate: see the note below.
   */
  newestDate: string;
  oldestDate: string;
}

/**
 * Group a slice of threads by sender, newest first within each group.
 *
 * Pure and API-free: it works off rows `search` already fetched, the same way
 * `buildDigest` does. The distinction from the digest is intent — the digest asks
 * "what is in this mailbox", this asks "who keeps writing, and can I get off the
 * list".
 *
 * **Why there is no `perMonth`.** There was one, and the field probe killed it.
 * `scripts/probe-subscriptions.mjs` against a real mailbox produced eight rates,
 * every one extrapolated from a window of 0.1 to 6.5 days; the worst turned two
 * messages a day apart into "59.8/month". Raising the threshold to half the reported
 * unit fixed the lie but exposed the real problem: the span is bounded by `max`
 * (≤100 threads), and a busy mailbox produces 100 threads in days, so an honest rate
 * was `null` for all 35 senders sampled. A field that is either absent or
 * extrapolated is worse than no field — and `threads` with both dates says strictly
 * more, without the false precision of a number the model will act on.
 */
const DEFAULT_TOP_N = 10;

export function groupSubscriptions(
  threads: ThreadSummary[],
  opts: { topN?: number } = {},
): SubscriptionGroup[] {
  const topN = opts.topN ?? DEFAULT_TOP_N;
  interface Acc {
    name: string;
    threads: number;
    unread: number;
    newestThreadId: string;
    newestMs: number;
    oldestMs: number;
  }
  const groups = new Map<string, Acc>();

  for (const t of threads) {
    const { email, name } = parseSender(t.from);
    const key = email || "(unknown)";
    const acc = groups.get(key) ?? {
      name: "",
      threads: 0,
      unread: 0,
      newestThreadId: t.threadId,
      newestMs: Number.NEGATIVE_INFINITY,
      oldestMs: Number.POSITIVE_INFINITY,
    };
    acc.threads++;
    if (t.labelIds.includes("UNREAD")) acc.unread++;
    if (!acc.name && name) acc.name = name;

    const ms = Date.parse(t.date);
    if (!Number.isNaN(ms)) {
      // The newest DATED thread identifies the group: an undated row would give
      // the caller a thread whose opt-out headers are of unknown vintage.
      if (ms > acc.newestMs) {
        acc.newestMs = ms;
        acc.newestThreadId = t.threadId;
      }
      if (ms < acc.oldestMs) acc.oldestMs = ms;
    }
    groups.set(key, acc);
  }

  const iso = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toISOString() : "");

  return [...groups.entries()]
    .map(([sender, a]) => ({
      sender,
      name: a.name,
      threads: a.threads,
      unread: a.unread,
      newestThreadId: a.newestThreadId,
      newestDate: iso(a.newestMs),
      oldestDate: iso(a.oldestMs),
    }))
    .sort((x, y) => y.threads - x.threads || x.sender.localeCompare(y.sender))
    .slice(0, topN);
}

/** How a sender's opt-out can be reached, at a glance. */
export type OptOutKind = "one-click" | "link" | "mailto" | "none" | "unknown";

export interface Subscription extends SubscriptionGroup {
  /**
   * `one-click` is automatable by `unsubscribe`; `link` needs a human with a
   * browser; `mailto` would need sending, which mailwarden does not do; `unknown`
   * means the header fetch itself failed, not that nothing is offered.
   */
  optOut: OptOutKind;
  options: UnsubscribeOptions;
}

/** Classify what a message advertised. Kept separate so it is testable alone. */
export function classifyOptOut(options: UnsubscribeOptions): OptOutKind {
  if (options.oneClick) return "one-click";
  if (options.httpsUrls.length) return "link";
  if (options.mailtos.length) return "mailto";
  return "none";
}

/** Chunked parallelism, matching what `search` does for its own thread fetches. */
const HEADER_CONCURRENCY = 8;

/**
 * Group a slice by sender and report each one's opt-out options — **one** header
 * fetch per sender (on its newest thread), not one per thread. Contacts no sender.
 *
 * A per-sender fetch that fails yields `optOut: "unknown"` rather than sinking the
 * listing: the point of this tool is the overview, and one unreadable thread should
 * not cost the caller the other nineteen rows. The one exception is the quota: once a
 * fetch fails on it, the remaining senders are reported `"unknown"` without asking —
 * each would otherwise wait out the quota once per chunk and come back unknown anyway.
 *
 * `sendersFound` is the count BEFORE `topN` truncates, so a caller can tell a
 * complete answer from a top-ten slice of forty. A cap that is not reported reads
 * as "that was all of them".
 */
export async function listSubscriptions(
  gmail: Gmail,
  threads: ThreadSummary[],
  opts: { topN?: number } = {},
): Promise<{ subscriptions: Subscription[]; sendersFound: number }> {
  const all = groupSubscriptions(threads, { topN: Number.POSITIVE_INFINITY });
  const sendersFound = all.length;
  const groups = all.slice(0, opts.topN ?? DEFAULT_TOP_N);
  const out: Subscription[] = [];
  let throttled = false;
  for (let i = 0; i < groups.length; i += HEADER_CONCURRENCY) {
    const chunk = groups.slice(i, i + HEADER_CONCURRENCY);
    const settled = throttled
      ? []
      : await Promise.allSettled(chunk.map((g) => inspectUnsubscribe(gmail, g.newestThreadId)));
    if (settled.some((s) => s.status === "rejected" && isThrottled(s.reason))) throttled = true;
    const infos = chunk.map((_, j) => {
      const s = settled[j];
      return s?.status === "fulfilled" ? s.value : null;
    });
    for (let j = 0; j < chunk.length; j++) {
      const info = infos[j];
      const options: UnsubscribeOptions = info
        ? { oneClick: info.oneClick, httpsUrls: info.httpsUrls, mailtos: info.mailtos }
        : { oneClick: false, httpsUrls: [], mailtos: [] };
      out.push({
        ...chunk[j],
        optOut: info ? classifyOptOut(options) : "unknown",
        options,
      });
    }
  }
  return { subscriptions: out, sendersFound };
}

/** One thread's outcome in a bulk run — either an attempt, or why it was skipped. */
export interface BulkUnsubscribeEntry extends UnsubscribeResult {
  /**
   * Dry run only: the one-click endpoint a real run would POST to for this thread.
   * Absent when a real run would send nothing either (refusal or duplicate).
   */
  wouldCall?: string;
}

export interface BulkUnsubscribeReport {
  /** True when this was a rehearsal: headers were read, nothing was contacted. */
  dryRun: boolean;
  requested: number;
  /**
   * Threads this call took responsibility for — everything except the ones skipped
   * as duplicates or left undone when the time budget ran out. Not the same as
   * "reached the network": a thread offering only a `mailto:` opt-out is attempted
   * and then refused without any request going out.
   */
  attempted: number;
  unsubscribed: number;
  /** Threads skipped because a request had already gone out for that sender. */
  skippedDuplicates: number;
  /** Threads left untouched because the call's time budget was exhausted. */
  skippedOutOfTime: number;
  /**
   * Outbound requests: the number a dry run says a real run would make, or the number a
   * real run actually made (one per entry carrying `url`). Duplicates and refusals never count.
   */
  requests: number;
  results: BulkUnsubscribeEntry[];
}

export interface BulkUnsubscribeOptions {
  /**
   * Rehearse: read every thread's headers, run the same per-sender dedupe, report the
   * endpoint each thread WOULD hit — and contact nobody. The time budget still applies
   * (header reads are network calls too), so a dry run can also end in `skippedOutOfTime`.
   */
  dryRun?: boolean;
  budgetMs?: number;
  /**
   * Thread id -> the one endpoint the user agreed to, taken from the rehearsal their dialog showed
   * (see `approvedEndpoints`). When set, a real run contacts a thread only at exactly that endpoint;
   * every other thread is reported as not contacted. Unset means no dialog stands in front of this
   * run (MAILWARDEN_CONFIRM=off, or a client the setting lets through), and nothing is filtered.
   *
   * Without it the dialog only described the run: the real run reads every thread again, so a thread
   * whose read failed during the rehearsal, a second thread of a sender whose first request threw, or
   * a thread that now names another endpoint would be contacted although no one was asked about it.
   */
  approved?: ReadonlyMap<string, string>;
}

/** The endpoints a dry-run report would contact, by thread: what a dialog built from it shows. */
export function approvedEndpoints(rehearsal: BulkUnsubscribeReport): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rehearsal.results) if (r.wouldCall) out.set(r.threadId, r.wouldCall);
  return out;
}

/** Thrown before a request no confirmation covered; becomes that thread's `reason`. */
const NOT_APPROVED =
  "Not contacted: no confirmation covered this request. The dry run that decides what is put to the user " +
  "could not read this thread, ran out of time before it, counted it under another thread of the same sender, " +
  "or found a different endpoint; or this thread id was listed twice and its one confirmed attempt is used. " +
  "Call unsubscribe on it to be asked about it on its own.";

/**
 * Wall-clock budget for a whole bulk call. The single-thread path allows 10s, and
 * 25 of those in series would be over four minutes — long past the point where the
 * client gives up and the caller loses the outcomes of the threads that DID succeed.
 * Same reasoning as the one budget spanning a redirect chain, one level up. The tool passes the
 * server's call budget (`MAILWARDEN_CALL_BUDGET`, src/budget.ts); this is the same default for a
 * direct caller.
 */
const BULK_BUDGET_MS = DEFAULT_CALL_BUDGET_SECONDS * 1000;

/**
 * Unsubscribe from several threads in one call.
 *
 * Two deliberate constraints, both about not multiplying the one outbound request
 * this server makes:
 *
 *  - **Sequential, never parallel.** Each entry is a request to a third party; a
 *    burst of them reads as abuse from the receiving end, and the failure of one
 *    should not race the next.
 *  - **One request per sender.** Two threads from the same list share an opt-out;
 *    calling it twice tells the sender twice that the address is live, for nothing.
 *    A sender is recorded once a request MAY have reached them: an answer of any status,
 *    or a failure after the request was sent ({@link UnsubscribeRequestError}). A refusal,
 *    or a connection that provably never opened, leaves the next thread its own try,
 *    because nothing reached that sender either way.
 *
 * The whole call shares one wall-clock budget, for the same reason a redirect chain
 * does: 25 threads × the single-thread timeout would stall far past any client's
 * patience. Threads left over when it runs out are reported as such, not dropped.
 *
 * A thread whose inspection or request throws becomes a failed entry, not an
 * exception: a bulk run reports partial success rather than losing the outcomes
 * of everything that already happened (the same rule `bulk_modify` follows).
 */
export async function bulkUnsubscribe(
  gmail: Gmail,
  threadIds: string[],
  deps: UnsubscribeDeps = defaultUnsubscribeDeps,
  opts: BulkUnsubscribeOptions = {},
): Promise<BulkUnsubscribeReport> {
  const dryRun = opts.dryRun === true;
  const budgetMs = opts.budgetMs ?? BULK_BUDGET_MS;
  const results: BulkUnsubscribeEntry[] = [];
  let requests = 0;
  // Sender address → the thread whose request already went out, plus the endpoints
  // that thread ADVERTISED. Compared advertised-to-advertised: the URL actually
  // called can differ from the header's after a redirect, and comparing against that
  // would flag every redirecting sender as a second list.
  //
  // A real run also reads the process-wide record LIVE at every thread, so a retried or repeated
  // call does not tell a sender twice that the address is live, and a call running alongside this
  // one (holding a sender while its dialog is open) is seen when it starts, not only when this run
  // did. A dry run takes a snapshot instead (it must predict what a real run would skip) and never
  // writes to the process-wide record.
  const handled = new Map<string, ContactRecord>(dryRun ? contactedSenders : []);
  const recordOf = (key: string): ContactRecord | undefined =>
    handled.get(key) ?? (dryRun ? undefined : contactedSenders.get(key));
  // A copy, because an approval is used up by the attempt it allows.
  const approved = opts.approved ? new Map(opts.approved) : undefined;
  const now = deps.now ?? (() => Date.now());
  const startedAt = now();
  let attempted = 0;
  let skippedDuplicates = 0;
  let skippedOutOfTime = 0;

  for (const threadId of threadIds) {
    const remaining = budgetMs - (now() - startedAt);
    if (remaining <= 0) {
      skippedOutOfTime++;
      results.push({
        threadId,
        messageId: "",
        from: "",
        unsubscribed: false,
        reason:
          "Not attempted: this call's time budget was exhausted by the threads before it. " +
          "Re-run bulk_unsubscribe with the remaining thread ids.",
        options: { oneClick: false, httpsUrls: [], mailtos: [] },
      });
      continue;
    }

    let info: UnsubscribeInfo;
    try {
      info = await inspectUnsubscribe(gmail, threadId);
    } catch (err) {
      results.push({
        threadId,
        messageId: "",
        from: "",
        unsubscribed: false,
        reason: `Could not read the thread: ${err instanceof Error ? err.message : String(err)}`,
        options: { oneClick: false, httpsUrls: [], mailtos: [] },
      });
      continue;
    }

    const options = { oneClick: info.oneClick, httpsUrls: info.httpsUrls, mailtos: info.mailtos };
    const senderKey = dedupeKeyOf(info);
    const earlier = senderKey ? recordOf(senderKey) : undefined;
    if (earlier) {
      skippedDuplicates++;
      // One sender can run several lists. If this thread points somewhere else, the
      // caller is owed that fact — otherwise a list they asked to leave quietly stays.
      const elsewhere =
        info.httpsUrls.length > 0 && !info.httpsUrls.some((u) => earlier.urls.includes(u));
      results.push({
        threadId,
        messageId: info.messageId,
        from: info.from,
        unsubscribed: false,
        duplicateOf: earlier.threadId,
        reason:
          (earlier.pending
            ? `Another call is contacting this sender right now (thread ${earlier.threadId}) — no second request made.`
            : `A request already went out to this sender for thread ${earlier.threadId}` +
              (results.some((r) => r.threadId === earlier.threadId)
                ? " — no second one made."
                : " in an earlier call in this session — no second one made.")) +
          earlierNote(earlier) +
          hostKeyNote(senderKey, earlier) +
          (elsewhere
            ? " Note that this thread advertises a DIFFERENT opt-out endpoint (see `options.httpsUrls`), " +
              "so it may be a separate list from the same sender — call unsubscribe on it directly if you meant that one."
            : ""),
        options,
      });
      continue;
    }

    attempted++;
    if (dryRun) {
      // Same decision as the real run, minus the request. The sender is recorded as
      // handled exactly where the real run would record it — after a request WOULD
      // have gone out — so the dedupe verdicts of both runs line up thread for thread.
      const plan = planUnsubscribe(info);
      if (plan.refusal) {
        results.push(plan.refusal);
      } else {
        requests++;
        if (senderKey) handled.set(senderKey, { threadId, urls: info.httpsUrls });
        results.push({
          ...plan.base,
          unsubscribed: false,
          wouldCall: plan.endpoint,
          reason: "Dry run — no request made. A real run would POST to `wouldCall`.",
        });
      }
      continue;
    }
    // Never let one slow endpoint eat the rest of the budget.
    const perThread = Math.min(TIMEOUT_MS, remaining);
    // Held from here (no await since the check above) until the outcome is known.
    const settle = senderKey ? holdSender(senderKey, threadId, info.httpsUrls) : () => {};
    try {
      const res = await unsubscribeFromInfo(
        info,
        deps,
        perThread,
        approved
          ? async (endpoint) => {
              if (approved.get(threadId) !== endpoint) throw new Error(NOT_APPROVED);
              // One confirmed line, one attempt: a thread id given twice must not get a second try after
              // the first one threw before anything was sent (that leaves the sender unrecorded).
              approved.delete(threadId);
            }
          : undefined,
      );
      // `url` is set exactly when an endpoint answered (a failure after sending is the
      // catch below). A refusal must not suppress the next thread.
      // The process-wide record outlives this call, see the store's comment.
      settle(res.url ? "sent" : "nothing");
      if (senderKey && res.url) handled.set(senderKey, { threadId, urls: info.httpsUrls });
      if (res.url) requests++;
      results.push(res);
    } catch (err) {
      if (err instanceof UnsubscribeRequestError) {
        // Sent, then failed: it may have arrived, so this sender is done for this call and the next.
        settle("unconfirmed");
        if (senderKey) handled.set(senderKey, { threadId, urls: info.httpsUrls, unconfirmed: true });
        requests++;
        results.push({
          threadId,
          messageId: info.messageId,
          from: info.from,
          unsubscribed: false,
          url: err.url,
          reason: err.message,
          options,
        });
        continue;
      }
      settle("nothing");
      results.push({
        threadId,
        messageId: info.messageId,
        from: info.from,
        unsubscribed: false,
        reason: err instanceof Error ? err.message : String(err),
        options,
      });
    }
  }

  return {
    dryRun,
    requested: threadIds.length,
    attempted,
    unsubscribed: results.filter((r) => r.unsubscribed).length,
    skippedDuplicates,
    skippedOutOfTime,
    requests,
    results,
  };
}

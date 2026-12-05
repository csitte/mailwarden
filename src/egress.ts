/**
 * Egress guard — the last place an outgoing Gmail API call can be stopped.
 *
 * `mailwarden` ships no reply/forward/send tool, and that is the whole security
 * promise. (The opt-in `drafts` tier saves drafts; sending one is still refused
 * here, with the tier on or off.) Until now the promise rested on the tool surface
 * alone: no tool exists that would send, so nothing calls `messages.send`. That argument
 * is only as good as every future edit to this codebase, and it is *not* backed
 * by the OAuth scope — `gmail.modify` is a scope Google accepts for sending
 * (see SECURITY.md, threat 1). Only the `read` tier is send-proof by scope.
 *
 * So the promise gets a floor. Every authenticated request goes through the auth
 * client's `request()`; wrapping it puts one checkpoint in front of all of them,
 * no matter which code path built the request:
 *
 *   1. `FORBIDDEN` — checked first and on its own terms. These paths must never
 *      be reachable, and checking them separately means a careless future
 *      addition to the allowlist cannot quietly re-open one.
 *   2. `ALLOWED` — exactly the calls mailwarden makes today. Anything else is
 *      refused, so a newly used endpoint has to be added here deliberately
 *      rather than shipping unnoticed.
 *
 * This does not make `gmail.modify` a read-only scope: a stolen token still
 * sends mail from anywhere else. What it guarantees is that no code path *in
 * this server* can, whatever a prompt-injected mail talks a model into asking
 * for.
 */

import { ToolError } from "./cli.js";

/** Gmail API hosts googleapis may route to. The path check is what really decides. */
const GMAIL_HOSTS = new Set(["gmail.googleapis.com", "www.googleapis.com"]);

/** Google's OAuth endpoints: token refresh and revocation, never mailbox data. */
const OAUTH_HOSTS = new Set(["oauth2.googleapis.com", "accounts.google.com"]);

/** `/gmail/v1/users/{userId}` — userId is `me` here, but the API accepts an address. */
const U = "/gmail/v1/users/[^/]+";

type Rule = {
  method?: string;
  path: RegExp;
  what: string;
  /** Lifted when the `drafts` tier is on — and then only for the plain `/gmail/v1` path, see below. */
  draftsTier?: true;
  /** The one read inside this rule the `drafts` tier may make: a GET on exactly this raw path. */
  draftsTierRead?: RegExp;
};

/**
 * Never, under any circumstances. Ordered by how bad it would be: mail leaving
 * the mailbox, mail being planted in it, mail disappearing irrecoverably, and
 * settings that would arrange any of the three behind the user's back.
 */
const FORBIDDEN: Rule[] = [
  { path: new RegExp(`^${U}/(messages|drafts)/send$`), what: "sending mail" },
  // Shut unless the deployment named the `drafts` tier. Even then only the three calls in
  // DRAFTS_ALLOWED pass; `drafts.send` stays behind the rule above, which no tier lifts.
  { path: new RegExp(`^${U}/drafts(/|$)`), what: "composing mail", draftsTier: true },
  { path: new RegExp(`^${U}/messages/(import|insert)$`), what: "planting mail in the mailbox" },
  {
    path: new RegExp(`^${U}/messages/batchDelete$`),
    what: "permanently deleting mail (mailwarden only ever trashes)",
  },
  {
    method: "DELETE",
    path: new RegExp(`^${U}/(messages|threads)/[^/]+$`),
    what: "permanently deleting mail (mailwarden only ever trashes)",
  },
  {
    // Filters are the one settings branch mailwarden changes; forwarding, send-as,
    // delegation, IMAP/POP and vacation replies are all exfiltration or
    // auto-reply paths and stay shut. The drafts tier reads one list here, the
    // send-as addresses, to check a draft's `from`: GET on the collection, nothing
    // else — creating, changing or verifying an address stays behind this rule.
    path: new RegExp(`^${U}/settings/(?!filters(/|$))`),
    what: "changing mailbox settings (forwarding, send-as, delegation, IMAP/POP, vacation)",
    draftsTierRead: new RegExp(`^${U}/settings/sendAs$`),
  },
];

/** Exactly the endpoints mailwarden calls. Everything else is refused. */
const ALLOWED: Rule[] = [
  { method: "GET", path: new RegExp(`^${U}/profile$`), what: "get profile" },
  { method: "GET", path: new RegExp(`^${U}/threads$`), what: "list threads" },
  { method: "GET", path: new RegExp(`^${U}/threads/[^/]+$`), what: "get thread" },
  {
    method: "POST",
    // Trash and untrash go through modify too (the TRASH label), so threads.trash and
    // threads.untrash are not called and not allowed.
    path: new RegExp(`^${U}/threads/[^/]+/modify$`),
    what: "modify a thread's labels (also trash/untrash, by the TRASH label)",
  },
  { method: "GET", path: new RegExp(`^${U}/messages$`), what: "list messages" },
  {
    method: "POST",
    path: new RegExp(`^${U}/messages/batchModify$`),
    what: "batch-modify labels",
  },
  {
    method: "GET",
    path: new RegExp(`^${U}/messages/[^/]+/attachments/[^/]+$`),
    what: "get an attachment",
  },
  { method: "GET", path: new RegExp(`^${U}/history$`), what: "list mailbox history" },
  { method: "GET", path: new RegExp(`^${U}/labels$`), what: "list labels" },
  { method: "POST", path: new RegExp(`^${U}/labels$`), what: "create a label" },
  // PATCH, not PUT: `labels.patch` merges, so a colour can be set without resending the label's
  // name and visibility. `labels.update` would replace the resource and is not enabled.
  { method: "PATCH", path: new RegExp(`^${U}/labels/[^/]+$`), what: "recolour a label" },
  { method: "DELETE", path: new RegExp(`^${U}/labels/[^/]+$`), what: "delete a label" },
  { method: "GET", path: new RegExp(`^${U}/settings/filters$`), what: "list filters" },
  { method: "POST", path: new RegExp(`^${U}/settings/filters$`), what: "create a filter" },
  {
    method: "DELETE",
    path: new RegExp(`^${U}/settings/filters/[^/]+$`),
    what: "delete a filter",
  },
];

/**
 * The calls the `drafts` tier makes, and only while it is enabled: save, replace, read one
 * draft, and read the send-as addresses a draft's `from` may name. Not `drafts.list` (nothing
 * needs it), not `drafts.delete` (it deletes for good; a draft goes to the trash like any
 * message), never `drafts.send`, and no send-as call that changes anything.
 */
const DRAFTS_ALLOWED: Rule[] = [
  { method: "POST", path: new RegExp(`^${U}/drafts$`), what: "create a draft" },
  { method: "PUT", path: new RegExp(`^${U}/drafts/[^/]+$`), what: "replace a draft" },
  { method: "GET", path: new RegExp(`^${U}/drafts/[^/]+$`), what: "get a draft" },
  { method: "GET", path: new RegExp(`^${U}/settings/sendAs$`), what: "list send-as addresses" },
];

/** What the guard is told about the deployment. Default: the narrowest. */
export interface EgressOptions {
  /** The `drafts` tier is enabled (`MAILWARDEN_TOOLS` names it). */
  drafts?: boolean;
}

/**
 * The path the deny list is matched against.
 *
 * googleapis does not only build `/gmail/v1/...`. Hand a method `media` and the
 * library targets `/upload/gmail/v1/...` instead (`uploadType=resumable` lands on
 * the same path) — checked against the installed library, not assumed. Those are
 * real send paths: `users.messages.send` with `media` is how a large message is
 * uploaded, and `users.drafts.create` behaves the same way. A deny rule anchored
 * at `/gmail/v1` never sees them.
 *
 * So the deny list matches the normalised path: upload prefixes stripped, repeated
 * slashes collapsed. `ALLOWED` deliberately does *not* get this treatment and keeps
 * matching the raw path, so an upload URL can only ever be refused, never allowed.
 * The asymmetry is the point — the deny list should be as wide as the API really
 * is, the allowlist as narrow as mailwarden really is.
 */
function denyPath(pathname: string): string {
  return pathname.replace(/\/{2,}/g, "/").replace(/^\/(?:resumable\/)?upload(?=\/gmail\/)/, "");
}

/**
 * Decide whether one outgoing request may leave.
 *
 * Pure, so the whole policy is testable without a network or a token: returns
 * `undefined` when the call is allowed, otherwise the reason to refuse it.
 */
export function checkEgress(method: string, url: string, opts: EgressOptions = {}): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `unparseable request URL (${url || "empty"})`;
  }
  const verb = (method || "GET").toUpperCase();
  const { hostname, pathname } = parsed;

  // Token refresh and revocation are not mailbox traffic and carry no mail.
  if (OAUTH_HOSTS.has(hostname)) return undefined;

  if (!GMAIL_HOSTS.has(hostname)) {
    return (
      `request to a non-Gmail host (${hostname}) — mailwarden's Gmail client only ever talks to Google. ` +
      "googleapis rewrites the host when GOOGLE_CLOUD_UNIVERSE_DOMAIN is set or a rootUrl option is " +
      "passed; mailwarden sets neither, so an authenticated request aimed anywhere else stops here."
    );
  }

  const deny = denyPath(pathname);
  for (const rule of FORBIDDEN) {
    if (rule.method && rule.method !== verb) continue;
    // The drafts tier lifts the compose rule for the raw path only. An upload URL normalises
    // to the same path but is not the same request, so for it the rule still holds.
    if (rule.draftsTier && opts.drafts && deny === pathname) continue;
    if (rule.draftsTierRead && opts.drafts && verb === "GET" && deny === pathname && rule.draftsTierRead.test(pathname)) {
      continue;
    }
    if (rule.path.test(deny)) return rule.what;
  }

  if (allowRuleFor(verb, pathname, opts)) return undefined;

  return `endpoint outside mailwarden's allowlist (${verb} ${pathname})`;
}

/**
 * Which allowlist entry admits a call, named by its `what`, or `undefined` for none.
 *
 * Shared with `checkEgress` rather than reimplemented, so a test asking "is this rule
 * still reached?" matches paths exactly the way the guard does — raw, never normalised.
 * A test that rebuilt the matching would be free to rebuild the deny/allow asymmetry
 * wrongly and then confirm its own mistake.
 */
export function allowRuleFor(method: string, pathname: string, opts: EgressOptions = {}): string | undefined {
  for (const rule of opts.drafts ? [...ALLOWED, ...DRAFTS_ALLOWED] : ALLOWED) {
    if (rule.method === method && rule.path.test(pathname)) return rule.what;
  }
  return undefined;
}

/** Every allowlist entry, by `what`. The list a coverage test holds the guard against. */
export const ALLOW_RULES: readonly string[] = ALLOWED.map((r) => r.what);

/** The allowlist entries only the `drafts` tier opens, by `what`. */
export const DRAFTS_ALLOW_RULES: readonly string[] = DRAFTS_ALLOWED.map((r) => r.what);

/** The error a refused call raises — names the endpoint and why it is shut. */
export function egressRefusal(method: string, url: string, reason: string): Error {
  return new ToolError(
    "forbidden_operation",
    `mailwarden refused its own outgoing request: ${reason}. ` +
      `(${(method || "GET").toUpperCase()} ${url}) This is a deliberate block in src/egress.ts, ` +
      "not a Gmail error — no tool should be able to reach that endpoint.",
  );
}

/** Minimal shape of the auth client this guard wraps (googleapis calls `request`). */
export type Requester = {
  request: (opts: { url?: string | URL; method?: string }) => Promise<unknown>;
};

/**
 * Put the checkpoint in front of a client's `request`. Idempotent: wrapping an
 * already-wrapped client is a no-op, so repeated `getAuth()` calls cannot stack
 * guards on the cached client. `policy` is fixed at the first wrap.
 */
export function guardEgress<T extends Requester>(client: T, policy: EgressOptions = {}): T {
  const marker = "__mailwardenEgressGuarded";
  const c = client as T & { [marker]?: boolean };
  if (c[marker]) return client;

  const original = client.request.bind(client);
  client.request = ((opts: { url?: string | URL; method?: string }) => {
    const url = String(opts?.url ?? "");
    const method = opts?.method ?? "GET";
    const reason = checkEgress(method, url, policy);
    if (reason) return Promise.reject(egressRefusal(method, url, reason));
    return original(opts);
  }) as T["request"];

  Object.defineProperty(c, marker, { value: true, enumerable: false });
  return client;
}

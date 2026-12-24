/**
 * A Gmail API over an IMAP mailbox: the object the `Gmail` class takes in place of Google's
 * client, so every tool runs its real code path against an IMAP account (GMX and the like). The
 * same move `--demo` makes with its in-memory mailbox (src/demo-api.ts).
 *
 * How Gmail's model maps onto IMAP:
 * - A folder is a label. INBOX is `INBOX`; the folders the server marks `\Sent`, `\Drafts`,
 *   `\Trash`, `\Junk` are `SENT`, `DRAFT`, `TRASH`, `SPAM`; the `\Archive` folder carries no label
 *   (archived = not in INBOX, as in Gmail); every other folder is a user label named after it.
 * - Flags are labels too: no `\Seen` is `UNREAD`, `\Flagged` is `STARRED`, a keyword is a user label.
 * - A message id is derived from its Message-ID header, so it survives a move between folders
 *   (an IMAP UID does not). A thread is the messages sharing the first entry of `References`
 *   (else `In-Reply-To`, else their own Message-ID), the way a mail program threads.
 *
 * Live, no mirror: every `Gmail` object (one per tool call) opens its own connection and reads every
 * folder's flags anew. What never changes on an IMAP server (a message's headers, date, size and
 * structure, under one UIDVALIDITY) stays in the process's memory for the next call, never on disk;
 * only messages that call has not seen are fetched whole. Reading only: every folder is opened with
 * EXAMINE and fetched with BODY.PEEK, so the server itself keeps flags as they are.
 */
import { createHash } from "node:crypto";
import type { gmail_v1 } from "@googleapis/gmail";
import { decodeCharset } from "../charset.js";
import { asksForTrashOrSpam, matchesQuery, parseQuery, type QueryContext, type Searchable } from "../demo-query.js";
import { ImapCommandError, ImapSession, type Connector, type ImapCredential, type ImapEndpoint } from "./client.js";
import { filenamesFromStructure, headerParam, headerValue, parseHeaders, snippetFrom, toPayload, type Header, type ParsedLeaf } from "./mime.js";
import { asText, decodeMailboxName, pairs, parseValues, quoted, type ImapValue } from "./protocol.js";
import { addressesOf } from "../signals.js";

export interface ImapAccount {
  endpoint: ImapEndpoint;
  /** The credential, read when a connection opens (a token may need refreshing first). */
  credential: () => Promise<ImapCredential>;
}

type Role = "inbox" | "sent" | "drafts" | "trash" | "spam" | "archive" | "user";

interface Folder {
  /** The name as the server spells it (modified UTF-7), for commands. */
  wire: string;
  /** The name for people. */
  name: string;
  role: Role;
  /** The label this folder is; `undefined` for the archive. */
  labelId?: string;
}

/** A message's fixed part, as read from one folder under one UIDVALIDITY. */
interface Stored {
  uid: number;
  internalDate: number;
  size: number;
  headers: Header[];
  filenames: string[];
}

/** More new UIDs than this in a folder and it is read whole again (`1:*`), not by a UID list. */
const UID_LIST_LIMIT = 500;

interface Msg {
  id: string;
  threadId: string;
  folder: Folder;
  uid: number;
  flags: string[];
  internalDate: number;
  size: number;
  headers: Header[];
  filenames: string[];
  labelIds: string[];
  /** Set once the body was read: the payload's text, for free-word search and the snippet. */
  snippet?: string;
  text?: string;
}

interface LabelEntry {
  id: string;
  name: string;
  type: "system" | "user";
  /** A user label that is an IMAP keyword (a flag), not a folder. */
  keyword?: string;
  /** A user label that is a folder. */
  folder?: Folder;
}

interface Snapshot {
  folders: Folder[];
  /** Messages by folder and UID, for what a server-side SEARCH answers. */
  byLoc: Map<string, Msg>;
  messages: Map<string, Msg>;
  threads: Map<string, Msg[]>;
  labels: Map<string, LabelEntry>;
}

const SYSTEM_LABELS = ["INBOX", "SENT", "DRAFT", "TRASH", "SPAM", "UNREAD", "STARRED"];
const ROLE_LABEL: Partial<Record<Role, string>> = { inbox: "INBOX", sent: "SENT", drafts: "DRAFT", trash: "TRASH", spam: "SPAM" };

/** An error shaped like the ones googleapis throws, so `statusOf` and the classifier read it. */
function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { code: status, status, response: { status, data: { error: { code: status, message } } } });
}

const unsupported = (what: string) =>
  Promise.reject(httpError(400, `${what} is not available on an IMAP mailbox: IMAP has no such thing, or mailwarden does not map it yet.`));

const hex16 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const firstMsgId = (v: string) => /<[^>]+>/.exec(v)?.[0].toLowerCase();

/** Keywords a server or mail program sets for itself, which are not labels anyone gave. */
const SYSTEM_KEYWORDS = new Set(["$notjunk", "$junk", "$forwarded", "$mdnsent", "$phishing", "nonjunk", "junk", "$submitpending", "$submitted"]);
const isLabelKeyword = (flag: string) => !flag.startsWith("\\") && !SYSTEM_KEYWORDS.has(flag.toLowerCase());
const keywordLabelId = (k: string) => `Label_K${hex16(`keyword:${k.toLowerCase()}`)}`;

/**
 * The keyword labels `labels.create` made in this process, by account (id to name). A keyword
 * exists on the server only once a message carries it, and every tool call reads the mailbox
 * anew: without this the id `create_label` returned was unknown to the next call. Names only, in
 * memory, gone with the process.
 */
const createdKeywords = new WeakMap<ImapAccount, Map<string, string>>();
function keywordsCreated(a: ImapAccount): Map<string, string> {
  let m = createdKeywords.get(a);
  if (!m) createdKeywords.set(a, (m = new Map()));
  return m;
}

/** What a folder's messages looked like when last read, by folder (wire name). */
type FolderCache = Map<string, { validity: string; byUid: Map<number, Stored> }>;

/**
 * The fixed part of every message read in this process, by account: headers, date, size and
 * structure, which an IMAP server never changes under one UIDVALIDITY (a UID is not given twice).
 * Every tool call is a new mailbox object; without this each one fetched every header again, 2.4 to
 * 2.9 s on a GMX mailbox of 845 messages (22.12.2026), growing with the mailbox. Flags are read anew
 * by every call. In memory only, gone with the process; it holds what one call held anyway.
 */
const headerCache = new WeakMap<ImapAccount, FolderCache>();
function headersCached(a: ImapAccount): FolderCache {
  let m = headerCache.get(a);
  if (!m) headerCache.set(a, (m = new Map()));
  return m;
}

/**
 * How long a credential the server refused is not sent again. Every tool call logs in anew: with a
 * wrong or revoked password an agent's calls would pile up failed logins until the provider locks
 * the account. A changed credential (a new password, a fresh token) is tried at once.
 */
export const LOGIN_PAUSE_MS = 10 * 60_000;

/** The last refused login by account: a hash of the credential (memory only), until when, and why. */
const refusedLogins = new WeakMap<ImapAccount, { fingerprint: string; until: number; serverText: string }>();

/**
 * The login running for each account, if one is: the hash of its credential and its outcome. Every
 * tool call has its own connection, and an agent runs read calls in parallel. A call that finds a
 * login with the same credential under way waits for it: when it fails, the call fails with it, so
 * a wrong or revoked password reaches the server once, not once per call; when it succeeds, the
 * waiting calls log in together. Present only while that login runs.
 */
const loginsUnderWay = new WeakMap<ImapAccount, { fingerprint: string; outcome: Promise<void> }>();

const fingerprintOf = (c: ImapCredential) => hex16(`login:${c.kind}:${c.kind === "password" ? c.secret : c.accessToken}`);

/**
 * Whether an error is the server refusing the credential: NO to LOGIN or AUTHENTICATE, unless the
 * server's RFC 5530 code says it is no verdict on the password (`[UNAVAILABLE]`, `[LIMIT]`,
 * `[INUSE]`, `[SERVERBUG]`). Pure; exported for tests.
 */
export function isLoginRefusal(e: unknown): e is ImapCommandError {
  return (
    e instanceof ImapCommandError &&
    e.status === "NO" &&
    /^(LOGIN|AUTHENTICATE)\b/.test(e.command) &&
    !/^\s*\[(UNAVAILABLE|LIMIT|INUSE|SERVERBUG)\]/i.test(e.serverText)
  );
}

/**
 * Whether a label name can be an IMAP keyword: an atom, so no space, parenthesis, brace, quote,
 * backslash, percent, asterisk or bracket, and not a system flag. Pure; exported for tests.
 */
export function validKeyword(name: string): boolean {
  return /^[\x21-\x7e]+$/.test(name) && !/[(){}"\\%*[\]]/.test(name) && !name.startsWith("\\") && name.length <= 100;
}

/** Which role a LIST line's attributes and name give a folder. Pure; exported for tests. */
export function folderRole(attrs: readonly string[], name: string): Role | "skip" {
  const a = attrs.map((x) => x.toLowerCase());
  if (a.includes("\\noselect") || a.includes("\\nonexistent")) return "skip";
  if (name.toUpperCase() === "INBOX") return "inbox";
  if (a.includes("\\sent")) return "sent";
  if (a.includes("\\drafts")) return "drafts";
  if (a.includes("\\trash")) return "trash";
  if (a.includes("\\junk")) return "spam";
  if (a.includes("\\archive")) return "archive";
  return "user";
}

/** The thread key of a message: the root its `References` name, else `In-Reply-To`, else itself. */
export function threadRoot(headers: readonly Header[], fallback: string): string {
  return (
    firstMsgId(headerValue(headers, "References")) ??
    firstMsgId(headerValue(headers, "In-Reply-To")) ??
    firstMsgId(headerValue(headers, "Message-ID")) ??
    fallback
  );
}

/** Whether a query has free words, which only a message's text can answer. */
function needsText(q: string): boolean {
  if (!q.trim()) return false;
  let found = false;
  const visit = (n: unknown) => {
    if (found || !n || typeof n !== "object") return;
    const node = n as { kind?: string; op?: string; items?: unknown[]; item?: unknown };
    if (node.kind === "term" && !node.op) found = true;
    node.items?.forEach(visit);
    if (node.item) visit(node.item);
  };
  try {
    visit(parseQuery(q));
  } catch {
    return true;
  }
  return found;
}

/**
 * The free words every hit must contain: those standing at the top level of the query, joined by
 * AND. `undefined` when a free word stands under OR or NOT, which a server-side search for words
 * cannot narrow to. Pure; exported for tests.
 */
export function requiredFreeWords(q: string): string[] | undefined {
  type N = { kind?: string; op?: string; value?: string; items?: N[]; item?: N };
  let root: N;
  try {
    root = parseQuery(q) as N;
  } catch {
    return undefined;
  }
  const hasFree = (n: N | undefined): boolean =>
    !!n && ((n.kind === "term" && !n.op) || (n.items ?? []).some(hasFree) || hasFree(n.item));
  const top = root.kind === "and" ? (root.items ?? []) : [root];
  const words: string[] = [];
  for (const n of top) {
    if (n.kind === "term") {
      if (!n.op && n.value) words.push(n.value);
    } else if (hasFree(n)) {
      return undefined;
    }
  }
  return words;
}

/** How many messages a query with a free word under OR or NOT may read whole, newest first. */
const BODY_SCAN_LIMIT = 200;

function charsetText(l: ParsedLeaf, headersOf: () => string): string {
  const cs = headerParam(headersOf(), "charset") ?? "utf-8";
  try {
    return decodeCharset(l.data, cs);
  } catch {
    return l.data.toString("utf8");
  }
}

export interface ImapMailboxOptions {
  connector?: Connector;
  now?: () => number;
  /** Milliseconds a connection stays open after the last call; the next call reuses it. */
  idleMs?: number;
  /**
   * Whether label changes may be written (the `manage` tier). Without it the connection carries
   * only the read commands, and a change is refused before anything is sent.
   */
  writable?: boolean;
}

export class ImapMailbox {
  private session: ImapSession | undefined;
  private opening: Promise<ImapSession> | undefined;
  private examined: string | undefined;
  /** Whether the open folder was opened with SELECT (writable) rather than EXAMINE. */
  private selected = false;
  private snap: Promise<Snapshot> | undefined;
  private idle: NodeJS.Timeout | undefined;
  private busy = 0;
  /**
   * What a folder's messages looked like when last read, by UID, shared by every mailbox object of
   * this account in the process (`headerCache`): a read fetches every message's flags but the
   * headers only of messages not seen before (moved in, arrived). Gone with the UIDVALIDITY it was
   * read under.
   */
  private get seen(): FolderCache {
    return headersCached(this.account);
  }
  /** The tail of the queue of folder-bound command sequences, see `exclusive`. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly account: ImapAccount,
    private readonly opts: ImapMailboxOptions = {},
  ) {}

  // ---- connection ----

  private async conn(): Promise<ImapSession> {
    if (this.session?.alive) return this.session;
    if (this.session) {
      // The server dropped the connection (or it timed out): the next command opens a new one,
      // with no folder open on it yet.
      this.session = undefined;
      this.opening = undefined;
      this.examined = undefined;
      this.selected = false;
    }
    this.opening ??= (async () => {
      const credential = await this.account.credential();
      const fingerprint = fingerprintOf(credential);
      const under = loginsUnderWay.get(this.account);
      if (under?.fingerprint === fingerprint) {
        await under.outcome;
        return this.login(credential, fingerprint);
      }
      const session = this.login(credential, fingerprint);
      const outcome = session.then(() => undefined);
      outcome.catch(() => {}); // a failure reaches the waiting calls and this one; none goes unhandled
      loginsUnderWay.set(this.account, { fingerprint, outcome });
      try {
        return await session;
      } finally {
        if (loginsUnderWay.get(this.account)?.outcome === outcome) loginsUnderWay.delete(this.account);
      }
    })();
    try {
      return await this.opening;
    } catch (e) {
      this.opening = undefined;
      throw e;
    }
  }

  /** One login, unless the same credential was refused a moment ago. */
  private async login(credential: ImapCredential, fingerprint: string): Promise<ImapSession> {
    const now = (this.opts.now ?? Date.now)();
    const refused = refusedLogins.get(this.account);
    if (refused && refused.fingerprint === fingerprint && now < refused.until) {
      const minutes = Math.ceil((refused.until - now) / 60_000);
      throw new Error(
        `IMAP ${this.account.endpoint.host}: the server refused this login (${refused.serverText.slice(0, 120)}). ` +
          `mailwarden does not send the same credential again for ${minutes} more minute(s), so the provider does not lock the account. ` +
          `A different password stored with --imap-setup is tried at once; the same one again after the pause or a restart.`,
      );
    }
    const s = new ImapSession(this.account.endpoint, { set: this.opts.writable ? "write" : "read", connector: this.opts.connector });
    // A failed login leaves the connection open; close it, or it holds the process (a `--sweep`
    // run) until the server gives up on it.
    await s.open(credential).catch(async (e: unknown) => {
      await s.close();
      if (isLoginRefusal(e)) {
        refusedLogins.set(this.account, { fingerprint, until: now + LOGIN_PAUSE_MS, serverText: e.serverText });
      }
      throw e;
    });
    refusedLogins.delete(this.account);
    this.session = s;
    return s;
  }

  /** Runs one API call; the connection closes once no call has run for `idleMs`. */
  private async run<T>(fn: () => Promise<T>): Promise<T> {
    this.busy++;
    if (this.idle) clearTimeout(this.idle);
    try {
      return await fn();
    } finally {
      if (--this.busy === 0) {
        this.idle = setTimeout(() => void this.close(), this.opts.idleMs ?? 1_500);
        this.idle.unref?.();
      }
    }
  }

  /** Closes the connection and forgets this call's snapshot; the header cache stays (`headerCache`). */
  async close(): Promise<void> {
    const s = this.session;
    this.session = undefined;
    this.opening = undefined;
    this.examined = undefined;
    this.snap = undefined;
    await s?.close();
  }

  /**
   * Runs a command sequence that depends on the open folder (EXAMINE or SELECT, then FETCH,
   * SEARCH, STORE or MOVE) with no other such sequence in between. One connection has one open
   * folder: the search reads eight threads at once, and without this a second EXAMINE could land
   * between the first one and its FETCH, which then asks the wrong folder for that UID. A read
   * came back empty and the thread was dropped from the hits (seen on GMX, 21.12.2026); a STORE
   * or MOVE would act on whichever message holds that UID in the other folder.
   * Never call it from inside itself: the inner call would wait for the outer one forever.
   */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async examine(s: ImapSession, f: Folder): Promise<{ exists: number; validity: string }> {
    const res = await s.cmd(`EXAMINE ${quoted(f.wire)}`);
    this.examined = f.wire;
    this.selected = false;
    let exists = 0;
    let validity = "";
    for (const r of res) {
      const e = /^\* (\d+) EXISTS/i.exec(r.segments[0]);
      if (e) exists = Number(e[1]);
      const v = /\[UIDVALIDITY (\d+)\]/i.exec(r.segments[0]);
      if (v) validity = v[1];
    }
    return { exists, validity };
  }

  /**
   * Every message of the open folder with its current flags. Headers, date, size and structure
   * come from what this process read before, when it has; only messages it has not seen are
   * fetched whole. A server without UIDVALIDITY gets the full read every time.
   */
  private async readFolder(s: ImapSession, f: Folder, validity: string): Promise<{ stored: Stored; flags: string[] }[]> {
    const flagsOf = (p: Map<string, ImapValue>) => (Array.isArray(p.get("FLAGS")) ? (p.get("FLAGS") as ImapValue[]) : []).map(asText);
    // A server may add an unsolicited FETCH to the answer (another client changed a flag): with or
    // without the UID, and with no header. It is a flag change, never a message of its own; taken
    // as one, it became a message without headers (and was kept as such for the re-reads).
    // So: answers without a UID are dropped, one entry per UID, the later flags win.
    const uidOf = (p: Map<string, ImapValue>) => {
      const n = Number(asText(p.get("UID")));
      return Number.isInteger(n) && n > 0 ? n : undefined;
    };
    const fullFetch = async (set: string) => {
      const byUid = new Map<number, { stored: Stored; flags: string[] }>();
      const laterFlags = new Map<number, string[]>();
      for (const r of await s.cmd(`UID FETCH ${set} (UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER])`)) {
        const v = parseValues(r);
        if (v[2] !== "FETCH" || !Array.isArray(v[3])) continue;
        const p = pairs(v[3]);
        const uid = uidOf(p);
        if (uid === undefined) continue;
        const head = p.get("BODY[HEADER]");
        if (!Buffer.isBuffer(head)) {
          if (p.has("FLAGS")) laterFlags.set(uid, flagsOf(p));
          continue;
        }
        const date = Date.parse(asText(p.get("INTERNALDATE")).replace(/^(\d+)-(\w+)-(\d+) /, "$2 $1 $3 "));
        laterFlags.delete(uid);
        byUid.set(uid, {
          stored: {
            uid,
            internalDate: Number.isFinite(date) ? date : 0,
            size: Number(asText(p.get("RFC822.SIZE"))) || 0,
            headers: parseHeaders(head),
            filenames: filenamesFromStructure(p.get("BODYSTRUCTURE")),
          },
          flags: flagsOf(p),
        });
      }
      for (const [uid, flags] of laterFlags) {
        const x = byUid.get(uid);
        if (x) x.flags = flags;
      }
      return [...byUid.values()];
    };
    const known = validity ? this.seen.get(f.wire) : undefined;
    let result: { stored: Stored; flags: string[] }[];
    if (!known || known.validity !== validity) {
      result = await fullFetch("1:*");
    } else {
      const flagsByUid = new Map<number, string[]>();
      for (const r of await s.cmd("UID FETCH 1:* (UID FLAGS)")) {
        const v = parseValues(r);
        if (v[2] !== "FETCH" || !Array.isArray(v[3])) continue;
        const p = pairs(v[3]);
        const uid = uidOf(p);
        if (uid !== undefined && p.has("FLAGS")) flagsByUid.set(uid, flagsOf(p));
      }
      const current = [...flagsByUid].map(([uid, flags]) => ({ uid, flags }));
      const fresh = current.filter((c) => !known.byUid.has(c.uid)).map((c) => c.uid);
      const fetched = !fresh.length ? [] : fresh.length > UID_LIST_LIMIT ? await fullFetch("1:*") : await fullFetch(fresh.join(","));
      const byUid = new Map(fetched.map((x) => [x.stored.uid, x.stored]));
      result = [];
      for (const c of current) {
        const stored = known.byUid.get(c.uid) ?? byUid.get(c.uid);
        if (stored) result.push({ stored, flags: c.flags });
      }
    }
    if (validity) this.seen.set(f.wire, { validity, byUid: new Map(result.map((x) => [x.stored.uid, x.stored])) });
    return result;
  }

  // ---- reading the mailbox ----

  private snapshot(): Promise<Snapshot> {
    this.snap ??= this.load().catch((e) => {
      this.snap = undefined;
      throw e;
    });
    return this.snap;
  }

  private load(): Promise<Snapshot> {
    return this.exclusive(() => this.loadNow());
  }

  private async loadNow(): Promise<Snapshot> {
    const s = await this.conn();
    const folders: Folder[] = [];
    const labels = new Map<string, LabelEntry>();
    for (const id of SYSTEM_LABELS) labels.set(id, { id, name: id, type: "system" });
    for (const r of await s.cmd(`LIST "" "*"`)) {
      const v = parseValues(r);
      // * LIST (\HasNoChildren \Archive) "/" Archiv
      if (v[1] !== "LIST" || !Array.isArray(v[2])) continue;
      const wire = asText(v[4]);
      const name = decodeMailboxName(wire);
      const role = folderRole(v[2].map(asText), wire);
      if (role === "skip") continue;
      const labelId = ROLE_LABEL[role] ?? (role === "user" ? `Label_F${hex16(`folder:${name}`)}` : undefined);
      const folder: Folder = { wire, name, role, labelId };
      if (role === "user" && labelId) labels.set(labelId, { id: labelId, name, type: "user", folder });
      folders.push(folder);
    }
    for (const [id, name] of keywordsCreated(this.account)) labels.set(id, { id, name, type: "user", keyword: name });

    const messages = new Map<string, Msg>();
    const threads = new Map<string, Msg[]>();
    const byLoc = new Map<string, Msg>();
    for (const f of folders) {
      const { exists, validity } = await this.examine(s, f);
      if (!exists) {
        this.seen.delete(f.wire);
        continue;
      }
      for (const { stored, flags } of await this.readFolder(s, f, validity)) {
        const { uid, headers } = stored;
        const mid = firstMsgId(headerValue(headers, "Message-ID"));
        // Without a Message-ID only the folder, its UIDVALIDITY and the UID name the message; with the
        // UIDVALIDITY in it, an id read before the folder was rebuilt cannot name another message.
        const loc = `${f.name}:${validity}:${uid}`;
        let id = hex16(mid ? `m:${mid}` : `x:${loc}`);
        if (messages.has(id)) id = hex16(`m:${mid}:${f.name}`);
        // A third copy in the same folder: only the UID tells it apart (it then changes on a move).
        if (messages.has(id)) id = hex16(`m:${mid}:${loc}`);
        const labelIds: string[] = [];
        if (f.labelId) labelIds.push(f.labelId);
        if (!flags.some((x) => x.toLowerCase() === "\\seen") && f.role !== "sent" && f.role !== "drafts") labelIds.push("UNREAD");
        if (flags.some((x) => x.toLowerCase() === "\\flagged")) labelIds.push("STARRED");
        for (const k of flags.filter(isLabelKeyword)) {
          const kid = keywordLabelId(k);
          labels.set(kid, { id: kid, name: k, type: "user", keyword: k });
          labelIds.push(kid);
        }
        const threadId = hex16(`t:${threadRoot(headers, loc)}`);
        const msg: Msg = {
          id,
          threadId,
          folder: f,
          uid,
          flags,
          internalDate: stored.internalDate,
          size: stored.size,
          headers,
          filenames: stored.filenames,
          labelIds,
        };
        messages.set(id, msg);
        byLoc.set(`${f.wire}\0${uid}`, msg);
        threads.set(threadId, [...(threads.get(threadId) ?? []), msg]);
      }
    }
    for (const list of threads.values()) list.sort((a, b) => a.internalDate - b.internalDate);
    return { folders, byLoc, messages, threads, labels };
  }

  /** The raw message, read with BODY.PEEK so it stays unread. */
  private raw(m: Msg): Promise<Buffer> {
    return this.exclusive(async () => {
      const s = await this.conn();
      if (this.examined !== m.folder.wire) await this.examine(s, m.folder);
      for (const r of await s.cmd(`UID FETCH ${m.uid} (UID BODY.PEEK[])`)) {
        const v = parseValues(r);
        if (v[2] !== "FETCH" || !Array.isArray(v[3])) continue;
        const body = pairs(v[3]).get("BODY[]");
        if (Buffer.isBuffer(body)) return body;
      }
      throw httpError(404, "Requested entity was not found.");
    });
  }

  private async full(m: Msg): Promise<{ payload: gmail_v1.Schema$MessagePart; leaves: ParsedLeaf[] }> {
    const leaves: ParsedLeaf[] = [];
    const payload = toPayload(await this.raw(m), (partId) => `mwimap-${partId || "0"}`, leaves);
    const ctOf = (partId: string) => {
      const find = (p: gmail_v1.Schema$MessagePart): gmail_v1.Schema$MessagePart | undefined =>
        p.partId === partId ? p : p.parts?.map(find).find(Boolean);
      return headerValue((find(payload)?.headers ?? []) as Header[], "Content-Type");
    };
    m.snippet = snippetFrom(leaves, (l) => charsetText(l, () => ctOf(l.partId)));
    m.text = leaves
      .filter((l) => l.mimeType.startsWith("text/") && !l.filename)
      .map((l) => charsetText(l, () => ctOf(l.partId)))
      .join(" ");
    return { payload, leaves };
  }

  private context(snap: Snapshot, now: number): QueryContext {
    return {
      now,
      self: this.account.endpoint.user,
      labelIdsNamed: (name) => {
        const norm = (s: string) => s.toLowerCase().replace(/[\s/_-]+/g, "-");
        const want = norm(name);
        return [...snap.labels.values()].filter((l) => norm(l.name) === want || l.id.toLowerCase() === want).map((l) => l.id);
      },
      isUserLabel: (id) => snap.labels.get(id)?.type === "user",
    };
  }

  private searchable(m: Msg, serverText = ""): Searchable {
    const h = (n: string) => headerValue(m.headers, n);
    return {
      labelIds: m.labelIds,
      from: h("From"),
      to: h("To"),
      cc: h("Cc"),
      bcc: h("Bcc"),
      subject: h("Subject"),
      listId: h("List-Id"),
      messageId: h("Message-ID"),
      text: `${m.text ?? ""} ${m.snippet ?? ""} ${serverText}`,
      filenames: m.filenames,
      date: m.internalDate,
      size: m.size,
    };
  }

  private async matching(q: string | undefined, labelIds: string[] | undefined, includeSpamTrash: boolean | undefined): Promise<Msg[]> {
    const snap = await this.snapshot();
    const query = q ?? "";
    // Gmail sorts mail into categories; an IMAP server does not, so `category:` would match nothing
    // and an empty answer would look like a fact about the mailbox.
    if (/(^|[\s(-])category:/i.test(query)) {
      throw httpError(400, "An IMAP mailbox has no categories (category: is Gmail's sorting). Search by in:, from:, list: or a date instead.");
    }
    const keepTrash = includeSpamTrash === true || asksForTrashOrSpam(query) || (labelIds ?? []).some((l) => l === "TRASH" || l === "SPAM");
    let candidates = [...snap.messages.values()].filter((m) => {
      if (!keepTrash && (m.labelIds.includes("TRASH") || m.labelIds.includes("SPAM"))) return false;
      return !labelIds?.length || labelIds.every((l) => m.labelIds.includes(l));
    });
    // Free words need the text. Where every hit must contain them, the server searches for them
    // (IMAP SEARCH TEXT, folder by folder) and only its hits stay candidates; their text is not
    // read, and the words the server confirmed stand in for it. A free word under OR or NOT
    // cannot be narrowed that way: then the newest candidates are read whole, up to a limit.
    let serverHits: { ids: Set<string>; words: string } | undefined;
    if (needsText(query)) {
      const words = requiredFreeWords(query);
      if (words?.length) {
        const ids = await this.serverTextSearch(snap, words, new Set(candidates.map((m) => m.folder)));
        candidates = candidates.filter((m) => ids.has(m.id));
        serverHits = { ids, words: words.join(" ") };
      } else {
        candidates.sort((a, b) => b.internalDate - a.internalDate);
        if (candidates.length > BODY_SCAN_LIMIT) {
          throw httpError(
            400,
            `This query has a free word under OR or NOT, which an IMAP server cannot search for; mailwarden would have to read ${candidates.length} messages whole. Narrow it with newer_than:, in: or from: to at most ${BODY_SCAN_LIMIT} messages, or drop the OR/NOT around the word.`,
          );
        }
        for (const m of candidates) if (m.text === undefined) await this.full(m);
      }
    }
    const ctx = this.context(snap, (this.opts.now ?? Date.now)());
    if (query) candidates = candidates.filter((m) => matchesQuery(query, this.searchable(m, serverHits?.ids.has(m.id) ? serverHits.words : ""), ctx));
    return candidates;
  }

  /** The messages that contain every word, by the server's own TEXT search in each folder. */
  private serverTextSearch(snap: Snapshot, words: string[], folders: Set<Folder>): Promise<Set<string>> {
    return this.exclusive(() => this.serverTextSearchNow(snap, words, folders));
  }

  private async serverTextSearchNow(snap: Snapshot, words: string[], folders: Set<Folder>): Promise<Set<string>> {
    const s = await this.conn();
    const nonSync = s.capabilities.has("LITERAL+") || s.capabilities.has("LITERAL-");
    const arg = (w: string) => {
      if (/^[\x20-\x7e]*$/.test(w)) return quoted(w);
      const bytes = Buffer.byteLength(w, "utf8");
      if (!nonSync || bytes > 4096) throw httpError(400, `This IMAP server cannot be searched for "${w}" (non-ASCII words need LITERAL+). Search by from:, subject: or a date instead.`);
      return `{${bytes}+}\r\n${w}`;
    };
    const criteria = words.map((w) => `TEXT ${arg(w)}`).join(" ");
    const ascii = words.every((w) => /^[\x20-\x7e]*$/.test(w));
    const ids = new Set<string>();
    for (const f of snap.folders) {
      if (!folders.has(f)) continue;
      await this.examine(s, f);
      const res = await s.cmd(`UID SEARCH ${ascii ? "" : "CHARSET UTF-8 "}${criteria}`);
      for (const r of res) {
        if (!/^\* SEARCH\b/i.test(r.segments[0])) continue;
        for (const uid of r.segments[0].slice(8).trim().split(/\s+/).filter(Boolean)) {
          const m = snap.byLoc.get(`${f.wire}\0${uid}`);
          if (m) ids.add(m.id);
        }
      }
    }
    return ids;
  }

  private async apiMessage(m: Msg, format: string, metadataHeaders?: string[]): Promise<gmail_v1.Schema$Message> {
    const base: gmail_v1.Schema$Message = {
      id: m.id,
      threadId: m.threadId,
      labelIds: [...m.labelIds],
      snippet: m.snippet ?? "",
      historyId: "1",
      internalDate: String(m.internalDate),
      sizeEstimate: m.size,
    };
    if (format === "minimal") return base;
    if (format === "metadata") {
      const want = metadataHeaders?.map((h) => h.toLowerCase());
      const headers = want?.length ? m.headers.filter((h) => want.includes(h.name.toLowerCase())) : m.headers;
      return { ...base, payload: { mimeType: headerValue(m.headers, "Content-Type").split(";", 1)[0].trim() || "text/plain", headers } };
    }
    const { payload } = await this.full(m);
    return { ...base, snippet: m.snippet ?? "", payload };
  }

  // ---- writing ----

  private async select(s: ImapSession, f: Folder): Promise<void> {
    if (this.examined === f.wire && this.selected) return;
    await s.cmd(`SELECT ${quoted(f.wire)}`);
    this.examined = f.wire;
    this.selected = true;
  }

  /**
   * Gmail's label change, done the IMAP way: flags and keywords with STORE, folder labels with a
   * MOVE (a message is in exactly one folder). What Gmail does with a label that names a place:
   * adding TRASH or SPAM moves there (and drops INBOX, as Gmail does); adding INBOX or a folder
   * label moves there; taking off INBOX, TRASH or the current folder's label moves to the archive
   * folder. One difference from Gmail: the account's own mail that leaves the trash goes back to
   * the sent folder, where it lay before (Gmail keeps SENT on it, an IMAP folder cannot). Never EXPUNGE, never `\Deleted`: a MOVE is the server's own copy-and-remove, and
   * nothing leaves the mailbox.
   */
  private async modify(msgs: Msg[], add: string[], remove: string[]): Promise<void> {
    if (!this.opts.writable) {
      throw httpError(403, "This IMAP mailbox is served read-only: add `manage` to MAILWARDEN_TOOLS to change it.");
    }
    const snap = await this.snapshot();
    for (const id of [...add, ...remove]) if (!snap.labels.has(id)) throw httpError(400, `Invalid label: ${id}`);
    const folderOf = (role: Role) => snap.folders.find((f) => f.role === role);
    // The login is the address on GMX and most servers; where it is not, nothing matches and own
    // mail goes to the archive like any other.
    const self = this.account.endpoint.user.toLowerCase();
    // Own mail: From names this address and no other. A forged From still passes (measured by the
    // review of 24.12.2026); it then lies in the sent folder instead of the archive, nothing more.
    const ownMail = (m: Msg) => {
      const from = addressesOf(headerValue(m.headers, "From"));
      return from.length === 1 && from[0] === self;
    };
    const leaveFor = (m: Msg): Folder | undefined =>
      (m.folder.role === "trash" && ownMail(m) && folderOf("sent")) || folderOf("archive");
    const placeLabels = (ids: string[]) => ids.filter((id) => ["INBOX", "TRASH", "SPAM", "SENT", "DRAFT"].includes(id) || snap.labels.get(id)?.folder);
    const addPlaces = placeLabels(add);
    if (addPlaces.some((id) => id === "SENT" || id === "DRAFT")) throw httpError(400, "SENT and DRAFT cannot be added to a message on an IMAP mailbox.");
    // Gmail's order of precedence for a request that names several places.
    const wanted = addPlaces.includes("TRASH") ? "TRASH" : addPlaces.includes("SPAM") ? "SPAM" : addPlaces.includes("INBOX") ? "INBOX" : addPlaces[0];
    if (addPlaces.filter((id) => id !== "INBOX" && id !== "TRASH" && id !== "SPAM").length > 1) {
      throw httpError(400, "A message on an IMAP mailbox is in one folder; this request adds two folder labels.");
    }
    const placeFolder = (id: string): Folder | undefined =>
      id === "INBOX" ? folderOf("inbox") : id === "TRASH" ? folderOf("trash") : id === "SPAM" ? folderOf("spam") : snap.labels.get(id)?.folder;

    type Plan = { m: Msg; plus: string[]; minus: string[]; target?: Folder };
    const plans: Plan[] = msgs.map((m) => {
      const plus: string[] = [];
      const minus: string[] = [];
      for (const id of add) {
        if (id === "UNREAD") minus.push("\\Seen");
        else if (id === "STARRED") plus.push("\\Flagged");
        else if (snap.labels.get(id)?.keyword) plus.push(snap.labels.get(id)!.keyword!);
      }
      for (const id of remove) {
        if (id === "UNREAD") plus.push("\\Seen");
        else if (id === "STARRED") minus.push("\\Flagged");
        else if (snap.labels.get(id)?.keyword) minus.push(snap.labels.get(id)!.keyword!);
      }
      let target: Folder | undefined;
      if (wanted) target = placeFolder(wanted);
      else if (remove.some((id) => id === m.folder.labelId && m.folder.role !== "sent" && m.folder.role !== "drafts")) target = leaveFor(m);
      if (wanted && !target) throw httpError(400, `This IMAP server has no folder for ${wanted}.`);
      if (!wanted && remove.includes(m.folder.labelId ?? "") && !target && m.folder.role !== "sent" && m.folder.role !== "drafts") {
        throw httpError(400, "This IMAP server marks no folder as the archive (\\Archive), so a message cannot leave its folder without going somewhere else.");
      }
      return { m, plus, minus, target: target && target !== m.folder ? target : undefined };
    });

    await this.exclusive(() => this.write(plans));
    // What was read before no longer describes the mailbox: the next call reads it again.
    this.snap = undefined;
  }

  private async write(plans: { m: Msg; plus: string[]; minus: string[]; target?: Folder }[]): Promise<void> {
    const s = await this.conn();
    if (plans.some((pl) => pl.target) && !s.capabilities.has("MOVE")) {
      throw httpError(400, "This IMAP server cannot MOVE; mailwarden does not copy and expunge instead, so folders stay as they are.");
    }
    const byFolder = new Map<Folder, typeof plans>();
    // A message the change leaves as it is (a sent reply when the thread is archived) does not
    // open its folder for writing.
    for (const pl of plans) {
      if (!pl.plus.length && !pl.minus.length && !pl.target) continue;
      byFolder.set(pl.m.folder, [...(byFolder.get(pl.m.folder) ?? []), pl]);
    }
    for (const [folder, group] of byFolder) {
      await this.select(s, folder);
      for (const pl of group) {
        if (pl.plus.length) await s.cmd(`UID STORE ${pl.m.uid} +FLAGS.SILENT (${pl.plus.join(" ")})`);
        if (pl.minus.length) await s.cmd(`UID STORE ${pl.m.uid} -FLAGS.SILENT (${pl.minus.join(" ")})`);
      }
      const targets = new Map<Folder, typeof plans>();
      for (const pl of group) if (pl.target) targets.set(pl.target, [...(targets.get(pl.target) ?? []), pl]);
      for (const [target, moving] of targets) {
        await s.cmd(`UID MOVE ${moving.map((pl) => pl.m.uid).join(",")} ${quoted(target.wire)}`);
      }
    }
  }

  /** The object the `Gmail` class takes in place of googleapis' client. */
  api(): gmail_v1.Gmail {
    const ok = <T>(data: T) => ({ data, status: 200 });
    const page = <T>(items: T[], max: number | null | undefined, token: string | null | undefined) => {
      if (token && !/^\d+$/.test(token)) throw httpError(400, "Invalid pageToken");
      const start = token ? Number(token) : 0;
      const size = Math.max(1, Math.min(max ?? 100, 500));
      const slice = items.slice(start, start + size);
      return { slice, next: start + size < items.length ? String(start + size) : undefined };
    };
    const thread = async (id: string) => {
      const list = (await this.snapshot()).threads.get(id);
      if (!list) throw httpError(404, "Requested entity was not found.");
      return list;
    };
    const users = {
      getProfile: async () => {
        const snap = await this.snapshot();
        return ok({ emailAddress: this.account.endpoint.user, messagesTotal: snap.messages.size, threadsTotal: snap.threads.size, historyId: "1" });
      },
      threads: {
        list: async (p: gmail_v1.Params$Resource$Users$Threads$List) => {
          const found = await this.matching(p.q ?? undefined, p.labelIds ?? undefined, p.includeSpamTrash ?? undefined);
          const snap = await this.snapshot();
          const latest = (tid: string) => Math.max(...(snap.threads.get(tid) ?? []).map((m) => m.internalDate));
          const ids = [...new Set(found.map((m) => m.threadId))].sort((a, b) => latest(b) - latest(a));
          const { slice, next } = page(ids, p.maxResults, p.pageToken);
          // Gmail answers with the snippet of each thread's last message. IMAP has none without
          // reading the whole message, and none of mailwarden's callers needs it from the list:
          // `search` reads each hit whole anyway and takes it from there, the others use only the
          // ids. Reading it here cost one whole message per listed thread (a hundred for a search
          // with a read-state filter), so the snippet is given only when this call already has it.
          return ok({
            threads: slice.map((id) => {
              const snippet = snap.threads.get(id)?.at(-1)?.snippet;
              return { id, ...(snippet !== undefined ? { snippet } : {}), historyId: "1" };
            }),
            resultSizeEstimate: ids.length,
            ...(next ? { nextPageToken: next } : {}),
          });
        },
        get: async (p: gmail_v1.Params$Resource$Users$Threads$Get) => {
          const list = await thread(p.id!);
          const messages = [];
          for (const m of list) messages.push(await this.apiMessage(m, p.format ?? "full", p.metadataHeaders ?? undefined));
          return ok({ id: p.id, historyId: "1", messages });
        },
        modify: async (p: gmail_v1.Params$Resource$Users$Threads$Modify) => {
          const list = await thread(p.id!);
          await this.modify(list, p.requestBody?.addLabelIds ?? [], p.requestBody?.removeLabelIds ?? []);
          const after = (await this.snapshot()).threads.get(p.id!) ?? [];
          return ok({ id: p.id, messages: await Promise.all(after.map((m) => this.apiMessage(m, "minimal"))) });
        },
      },
      messages: {
        list: async (p: gmail_v1.Params$Resource$Users$Messages$List) => {
          const found = await this.matching(p.q ?? undefined, p.labelIds ?? undefined, p.includeSpamTrash ?? undefined);
          found.sort((a, b) => b.internalDate - a.internalDate);
          const { slice, next } = page(found, p.maxResults, p.pageToken);
          return ok({ messages: slice.map((m) => ({ id: m.id, threadId: m.threadId })), resultSizeEstimate: found.length, ...(next ? { nextPageToken: next } : {}) });
        },
        get: async (p: gmail_v1.Params$Resource$Users$Messages$Get) => {
          const m = (await this.snapshot()).messages.get(p.id!);
          if (!m) throw httpError(404, "Requested entity was not found.");
          return ok(await this.apiMessage(m, p.format ?? "full", p.metadataHeaders ?? undefined));
        },
        batchModify: async (p: gmail_v1.Params$Resource$Users$Messages$Batchmodify) => {
          const ids = p.requestBody?.ids ?? [];
          if (ids.length > 1000) throw httpError(400, "Too many ids: at most 1000 per request");
          const snap = await this.snapshot();
          const msgs = ids.map((id) => snap.messages.get(id)).filter((m): m is Msg => m !== undefined);
          await this.modify(msgs, p.requestBody?.addLabelIds ?? [], p.requestBody?.removeLabelIds ?? []);
          return ok("");
        },
        attachments: {
          get: async (p: gmail_v1.Params$Resource$Users$Messages$Attachments$Get) => {
            const m = (await this.snapshot()).messages.get(p.messageId!);
            const partId = /^mwimap-(.*)$/.exec(p.id ?? "")?.[1];
            if (!m || partId === undefined) throw httpError(404, "Requested entity was not found.");
            const { leaves } = await this.full(m);
            const leaf = leaves.find((l) => (l.partId || "0") === partId);
            if (!leaf) throw httpError(404, "Requested entity was not found.");
            return ok({ attachmentId: p.id, size: leaf.data.length, data: leaf.data.toString("base64url") });
          },
        },
      },
      labels: {
        list: async () => ok({ labels: [...(await this.snapshot()).labels.values()].map((l) => ({ ...l })) }),
        // A new label is a keyword: a mark on the message that leaves it where it is, as a Gmail
        // label does. It exists on the server once a message carries it.
        create: async (p: gmail_v1.Params$Resource$Users$Labels$Create) => {
          if (!this.opts.writable) throw httpError(403, "This IMAP mailbox is served read-only: add `manage` to MAILWARDEN_TOOLS to change it.");
          const name = p.requestBody?.name ?? "";
          if (!validKeyword(name)) {
            throw httpError(400, `"${name}" cannot be an IMAP keyword: use letters, digits and - _ . / only, no spaces.`);
          }
          const snap = await this.snapshot();
          if ([...snap.labels.values()].some((l) => l.name.toLowerCase() === name.toLowerCase())) throw httpError(409, "Label name exists or conflicts");
          const entry: LabelEntry = { id: keywordLabelId(name), name, type: "user", keyword: name };
          snap.labels.set(entry.id, entry);
          keywordsCreated(this.account).set(entry.id, name);
          return ok({ id: entry.id, name, type: "user" });
        },
        patch: () => unsupported("Label colors"),
        delete: async (p: gmail_v1.Params$Resource$Users$Labels$Delete) => {
          const snap = await this.snapshot();
          const l = snap.labels.get(p.id!);
          if (!l) throw httpError(404, "Requested entity was not found.");
          if (!l.keyword) throw httpError(400, "Only a keyword label can be removed on an IMAP mailbox; mailwarden never deletes a folder.");
          const carrying = [...snap.messages.values()].filter((m) => m.labelIds.includes(l.id));
          await this.modify(carrying, [], [l.id]);
          keywordsCreated(this.account).delete(l.id);
          return ok("");
        },
      },
      history: { list: () => unsupported("The change history (what_changed)") },
      settings: {
        filters: { list: () => unsupported("Filters"), create: () => unsupported("Filters"), delete: () => unsupported("Filters") },
        sendAs: { list: () => unsupported("Send-as addresses") },
      },
      drafts: { create: () => unsupported("Drafts"), update: () => unsupported("Drafts"), get: () => unsupported("Drafts") },
    };
    // Every method answers with a promise and goes through `run`, which keeps one connection for
    // the calls of one tool and closes it after.
    const wrap = (o: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(o).map(([k, v]) => [
          k,
          typeof v === "function"
            ? (...a: unknown[]) => this.run(() => Promise.resolve().then(() => (v as (...x: unknown[]) => unknown)(...a)))
            : wrap(v as Record<string, unknown>),
        ]),
      );
    // `mailwardenWebLinks: false`: the Gmail class offers no link into Gmail's web interface.
    return { users: wrap(users), mailwardenWebLinks: false } as unknown as gmail_v1.Gmail;
  }
}

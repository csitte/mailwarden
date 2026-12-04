/**
 * Drafts — the pure half. Building the MIME message, deriving a reply's recipients from its
 * thread, and deciding when a person has to confirm. No IO here; `gmail.ts` and `tools.ts`
 * call these.
 *
 * What a draft may and may not do follows from one fact: only a person pressing Send in Gmail
 * sends it. So the risk is not that mail leaves, but that a prompt-injected instruction puts
 * something into a draft that the person then sends without reading. Two places matter most:
 *
 *   1. Recipients. An address the thread did not already contain is where an injected mail
 *      could aim a draft at a stranger. Every such address makes the draft need a confirmation
 *      through elicitation, whatever `MAILWARDEN_CONFIRM` says (`needsConfirmation`).
 *   2. Header syntax. A subject or address carrying a line break would add header lines of its
 *      own — a hidden `Bcc:` among them, which would pass point 1 unseen. Every header value is
 *      checked before a byte is built (`checkHeaderValue`), and recipients are re-emitted as bare
 *      addr-specs rather than copied from the thread.
 */

import { createHash, randomBytes } from "node:crypto";
import { domainToASCII } from "node:url";
import { addressesOf } from "./signals.js";
import { ToolError } from "./cli.js";
import { dialogText } from "./confirm.js";
import { isForwardSubject, isReplySubject } from "./quoted.js";
import { htmlToText } from "./export.js";

/**
 * The label that marks a message mailwarden composed. It goes on the draft, and it stays on the mail
 * once the user sends it, because Gmail keeps user labels when a draft becomes the sent message
 * (seen 6 Nov 2026, two mailboxes). The name says what is true in both states; "Drafts", the name
 * until 0.31.0, read as wrong on a sent mail. Only a draft carrying the mark can be changed later.
 */
export const DRAFT_LABEL = "MCP/Composed";
/**
 * The mark's name before 0.31.0. A draft still carrying it is accepted by update_draft and comes out
 * marked under the new name; and no label tool may add it either, for as long as it is honoured.
 */
export const LEGACY_DRAFT_LABEL = "MCP/Drafts";
/** Every name that marks a draft as mailwarden's, lower-cased for comparison. */
export const DRAFT_MARKS: readonly string[] = [DRAFT_LABEL, LEGACY_DRAFT_LABEL].map((l) => l.toLowerCase());

/** Upper bounds: a draft is a message a person reads before sending, not a bulk payload. */
export const MAX_RECIPIENTS = 50;
export const MAX_SUBJECT_CHARS = 998;
export const MAX_BODY_CHARS = 200_000;

/** A header line terminator, NUL, or any other control character a header value must not carry. */
const HEADER_UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/;

/** Refuse a header value that could end its line early. Tabs are folding whitespace and allowed. */
export function checkHeaderValue(field: string, value: string): void {
  if (HEADER_UNSAFE.test(value)) {
    throw new ToolError(
      "invalid_input",
      `${field} contains a line break or control character. A header value must be a single line; nothing was written.`,
    );
  }
}

/** A conservative addr-spec: dot-atom local part, a host of letters, digits and hyphens. */
const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const HOST = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9-]{2,63}$/;

/**
 * One recipient as the caller wrote it — `jane@example.com`, or `Jane <jane@example.com>` —
 * reduced to a lowercased bare address. The display name is dropped on purpose: it is free text
 * a dialog would have to show and a header would have to encode, and the address is what decides
 * where the mail goes. An internationalised domain is converted to its ASCII form.
 */
export function normalizeRecipient(input: string): string {
  checkHeaderValue("A recipient", input);
  const trimmed = input.trim();
  const angle = /<([^<>]*)>\s*$/.exec(trimmed);
  const spec = (angle ? angle[1] : trimmed).trim();
  const at = spec.lastIndexOf("@");
  if (at <= 0 || at === spec.length - 1) throw badAddress(input);
  const local = spec.slice(0, at);
  const host = domainToASCII(spec.slice(at + 1).toLowerCase());
  if (!LOCAL.test(local) || local.length > 64 || !host || !HOST.test(host)) throw badAddress(input);
  return `${local}@${host}`.toLowerCase();
}

function badAddress(input: string): ToolError {
  return new ToolError(
    "invalid_input",
    `"${dialogText(input, 80)}" is not an email address mailwarden accepts (name@example.com, optionally as Name <name@example.com>).`,
  );
}

/** Normalise a list, dropping duplicates while keeping the first position of each. */
export function normalizeRecipients(inputs: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const s of inputs ?? []) {
    const a = normalizeRecipient(s);
    if (!out.includes(a)) out.push(a);
  }
  return out;
}

/** The headers of the message being answered — only what a reply needs. */
export interface ReplySource {
  from?: string;
  replyTo?: string;
  to?: string;
  cc?: string;
  subject?: string;
  messageId?: string;
  references?: string;
}

export interface Recipients {
  to: string[];
  cc: string[];
  bcc: string[];
}

/**
 * Who a reply goes to, read off the message it answers — the same rule a mail client follows:
 * to `Reply-To` if set, else to `From`; when that message is the user's own, to its original
 * `To` instead. `all` adds the other `To`/`Cc` addresses as `Cc`. The user's own addresses are
 * never a recipient. Addresses that do not parse are dropped, never guessed at.
 */
export function replyRecipients(src: ReplySource, own: readonly string[], all: boolean): Recipients {
  const mine = new Set(own.map((a) => a.toLowerCase()));
  const parse = (v?: string) => safeAddresses(v).filter((a) => !mine.has(a));
  const fromMe = safeAddresses(src.from).some((a) => mine.has(a));
  const to = fromMe ? parse(src.to) : parse(src.replyTo).length ? parse(src.replyTo) : parse(src.from);
  const cc = all
    ? [...parse(fromMe ? undefined : src.to), ...parse(src.cc)].filter((a) => !to.includes(a))
    : [];
  return { to: dedupe(to), cc: dedupe(cc), bcc: [] };
}

/** `addressesOf`, then the same acceptance check a caller's own address goes through. */
function safeAddresses(value: string | undefined): string[] {
  const out: string[] = [];
  for (const a of addressesOf(value)) {
    try {
      out.push(normalizeRecipient(a));
    } catch {
      // A thread header that does not parse as an address is left out, never repaired.
    }
  }
  return out;
}

const dedupe = (xs: string[]) => [...new Set(xs)];

/**
 * `Re: ` once — not `Re: Re: Re:`. A subject that already says "reply", in any of the languages
 * `isReplySubject` knows ("AW: Termin", "SV: Möte", "[EXT] Re: x"), stays exactly as it is: the
 * other side's client wrote that prefix, and the subject they see stays theirs. Either way it
 * threads, since the reply also carries In-Reply-To.
 */
export function replySubject(subject: string | undefined): string {
  const s = (subject ?? "").replace(HEADER_UNSAFE_GLOBAL, " ").trim();
  return isReplySubject(s) ? s : `Re: ${s}`.trimEnd();
}
const HEADER_UNSAFE_GLOBAL = new RegExp(HEADER_UNSAFE.source, "g");

/** `Fwd: ` once: a subject that already says "forward" ("Fwd:", "WG:", "TR:" …) stays as it is. */
export function forwardSubject(subject: string | undefined): string {
  const s = (subject ?? "").replace(HEADER_UNSAFE_GLOBAL, " ").trim();
  return isForwardSubject(s) ? s : `Fwd: ${s}`.trimEnd();
}

/**
 * `References` for a reply: the parent's references plus its own Message-ID, as RFC 5322 §3.6.4
 * asks. Only tokens shaped like a msg-id survive, so a hostile header cannot smuggle text in.
 */
export function replyThreading(src: ReplySource): { inReplyTo?: string; references?: string } {
  const ids = (v?: string) => (v ?? "").match(/<[^<>\s]{1,250}@[^<>\s]{1,250}>/g) ?? [];
  const parent = ids(src.messageId)[0];
  if (!parent) return {};
  const refs = dedupe([...ids(src.references), parent]).slice(-20);
  return { inReplyTo: parent, references: refs.join(" ") };
}

/**
 * Whether this draft needs a person's yes regardless of `MAILWARDEN_CONFIRM`: yes as soon as
 * one recipient is not in `known` — the addresses the thread itself supplied for a reply, or the
 * ones the draft already had for an update. A new message has no known addresses, so it always
 * asks. Returns the addresses that triggered it, which is also what the dialog names first.
 */
export function unknownRecipients(r: Recipients, known: readonly string[]): string[] {
  const k = new Set(known.map((a) => a.toLowerCase()));
  return dedupe([...r.to, ...r.cc, ...r.bcc]).filter((a) => !k.has(a));
}

/**
 * Whether every address in `unknown` is one of the mailbox owner's own (`own`: the authenticated
 * profile's address, compared lower-cased and bare). False for an empty `unknown`, and an `own`
 * entry that is blank or does not parse is ignored, never matched. Exact match only: no
 * `+tag` stripping, no Gmail dot folding — an address that merely looks like the owner's is a
 * stranger. This is all `MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG` looks at (see `selfOnly` in
 * draft-flow.ts): a draft whose only new recipients are the owner's own cannot reach anyone
 * else, so a prompt-injected instruction gains nothing by aiming it there.
 */
export function onlyOwnAddresses(unknown: readonly string[], own: readonly string[]): boolean {
  const mine = new Set<string>();
  for (const a of own) {
    try {
      mine.add(normalizeRecipient(a));
    } catch {
      // not an address: never matches
    }
  }
  return unknown.length > 0 && unknown.every((a) => mine.has(a.toLowerCase()));
}

/** The domain of a bare address, lower-cased; "" when it has none. */
export function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at === -1 ? "" : address.slice(at + 1).toLowerCase();
}

/** Levenshtein distance, given up past `cap`: only "is this one or two edits away" is asked. Pure. */
export function editDistance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    if (Math.min(...cur) > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * A known domain this one is a near miss of — `examp1e.com` for `example.com`, `example.co` for
 * `example.com` — or `undefined`. One edit for a domain under ten characters, two from there on:
 * on a short name two edits reach unrelated domains (`gmx.at` and `gmx.de`). A domain that is
 * itself known is none: a thread with a company's `.de` and `.at` addresses vouches for both. Pure.
 */
export function lookalikeOf(domain: string, known: readonly string[]): string | undefined {
  if (known.includes(domain)) return undefined;
  const cap = domain.length < 10 ? 1 : 2;
  return [...new Set(known)].find((k) => k !== domain && k.length > 0 && editDistance(domain, k, cap) <= cap);
}

/** What the dialog and the result say about one new recipient, besides that it is new. */
export interface RecipientFacts {
  /** Whether a mail from this account went to the address before: true, false, or not known (the lookup failed). */
  writtenTo?: boolean;
  /** A known domain this address's domain is a near miss of. */
  looksLike?: string;
  /** The domain is internationalised (written as `xn--…`): letters from another script can pass for Latin ones. */
  idn?: boolean;
  /** For a reply: the address came from the answered mail's `Reply-To`, which only its sender chose. */
  replyToOnly?: boolean;
}

/** The facts as a short phrase list, empty when there is nothing to say. Pure. */
export function describeFacts(f: RecipientFacts | undefined): string[] {
  if (!f) return [];
  return [
    ...(f.writtenTo === false ? ["never written to"] : f.writtenTo === true ? ["written to before"] : []),
    ...(f.replyToOnly ? ["only in the answered mail's Reply-To"] : []),
    ...(f.looksLike ? [`looks like ${f.looksLike}`] : []),
    ...(f.idn ? ["international domain"] : []),
  ];
}

/**
 * Whether an address can go into the sent-mail search `in:sent {to:A cc:A bcc:A}` as it is. RFC 5322
 * allows `{`, `}`, `(`, `"` and more in the local part, and Gmail's query language reads some of
 * them as syntax: a `}` could close the group early and answer "written to before" for a different
 * query (Grok's N38, 8 Nov 2026). Such an address is not looked up, so it gets no history fact
 * rather than a wrong one. The domain is already ASCII here (xn-- for an IDN).
 */
export function searchableAddress(address: string): boolean {
  // No leading "-": after `to:` it might read as negation (grok-mailwarden N39, not measured).
  return /^[a-z0-9._%+][a-z0-9._%+-]*@[a-z0-9.-]+$/i.test(address);
}

/**
 * The facts about each new recipient that need no Gmail call: a near miss of a known domain, an
 * internationalised domain, an address only the answered mail's Reply-To names. `known` is every
 * address the draft can vouch for — the thread's, the draft's old recipients, the account's own.
 */
export function staticFacts(
  unknown: readonly string[],
  known: readonly string[],
  replyTo: readonly string[] = [],
): Record<string, RecipientFacts> {
  const domains = known.map(domainOf);
  const out: Record<string, RecipientFacts> = {};
  for (const a of unknown) {
    const d = domainOf(a);
    const looksLike = lookalikeOf(d, domains);
    out[a] = {
      ...(looksLike ? { looksLike } : {}),
      ...(d.split(".").some((l) => l.startsWith("xn--")) ? { idn: true } : {}),
      ...(replyTo.includes(a) ? { replyToOnly: true } : {}),
    };
  }
  return out;
}

export function checkRecipients(r: Recipients): void {
  const n = r.to.length + r.cc.length + r.bcc.length;
  if (n === 0) {
    throw new ToolError("invalid_input", "A draft needs at least one recipient; nothing was written.");
  }
  if (n > MAX_RECIPIENTS) {
    throw new ToolError(
      "invalid_input",
      `A draft may have at most ${MAX_RECIPIENTS} recipients (got ${n}); nothing was written.`,
    );
  }
}

export function checkContent(subject: string, body: string): void {
  checkHeaderValue("The subject", subject);
  if (subject.length > MAX_SUBJECT_CHARS) {
    throw new ToolError("invalid_input", `The subject is longer than ${MAX_SUBJECT_CHARS} characters.`);
  }
  if (body.length > MAX_BODY_CHARS) {
    throw new ToolError("invalid_input", `The body is longer than ${MAX_BODY_CHARS} characters.`);
  }
}

/** RFC 2047 B-encoding for a non-ASCII header value, in words short enough for one line each. */
export function encodeHeaderText(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk = "";
  // Split on code points, never inside one, and keep each word's payload under 45 bytes
  // (60 base64 characters) so `=?UTF-8?B?…?=` stays inside the 75-character limit.
  for (const ch of value) {
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

/** Upper bounds for attachments: Gmail's own limit on what a mail may carry, and a count to match. */
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_FILENAME_CHARS = 255;

/** Where an attachment came from: a file in MAILWARDEN_ATTACH_DIR, a message in the thread, or the draft itself. */
export type AttachmentSource = "file" | "message" | "kept";

/**
 * What a draft's attachments are, byte for byte, for the 2026-07-28 dialog's binding (src/dialog.ts):
 * the dialog shows a file's name and size, and a file whose bytes changed between the round that
 * asked and the round that answered is asked about again (review 949, MW06). `undefined` without
 * attachments, so a draft without files binds exactly what it bound before.
 */
export function attachmentBinding(attachments: readonly DraftAttachment[] | undefined): string[] | undefined {
  if (!attachments?.length) return undefined;
  return attachments.map((a) => JSON.stringify([a.filename, a.mimeType, createHash("sha256").update(a.data).digest("hex")]));
}

export interface DraftAttachment {
  filename: string;
  mimeType: string;
  data: Buffer;
  source: AttachmentSource;
  /** For a file: its path inside MAILWARDEN_ATTACH_DIR, so the dialog names the real file. */
  origin?: string;
  /** For an attachment from a mail: the addresses that mail went between (From/To/Cc), normalized. */
  receivedBy?: readonly string[];
  /** For an attachment from a mail: the draft's recipients that mail never reached, the owner aside. */
  newTo?: readonly string[];
}

/**
 * Extensions Gmail refuses to send (support.google.com/mail/answer/6590). Gmail stores a draft
 * carrying one and only refuses at Send, so they are turned away here, where the reason can still
 * be told. A convenience, not a security boundary: the boundary is the directory.
 */
const BLOCKED_EXTENSIONS = new Set(
  (
    "ade adp apk appx appxbundle bat cab chm cmd com cpl diagcab diagcfg diagpkg dll dmg ex_ exe hta img ins iso isp " +
    "jar jnlp js jse lib lnk mde mjs msc msi msix msixbundle msp mst nsh pif ps1 scr sct shb sys vb vbe vbs vhd vxd " +
    "wsc wsf wsh xll"
  ).split(" "),
);

/** The type a recipient's client is told, by extension. It decides nothing here; unknown is octet-stream. */
const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  txt: "text/plain",
  csv: "text/csv",
  md: "text/markdown",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  json: "application/json",
  ics: "text/calendar",
  vcf: "text/vcard",
  eml: "message/rfc822",
  rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  zip: "application/zip",
  gz: "application/gzip",
  "7z": "application/x-7z-compressed",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  mp4: "video/mp4",
  mov: "video/quicktime",
};

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : "";
}

/** A bare `type/subtype`, nothing a header line could be bent with. */
export function isMimeType(value: string): boolean {
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(value);
}

export function mimeTypeFor(filename: string): string {
  const ext = extensionOf(filename);
  // Own keys only: `x.constructor` must not find Object's.
  return Object.hasOwn(MIME_TYPES, ext) ? MIME_TYPES[ext] : "application/octet-stream";
}

/**
 * Characters a name must not carry although they encode cleanly: C1 controls, zero-width
 * characters, bidi controls and the BOM. A right-to-left override shows `Rechnung<RLO>fdp.exe`
 * as `Rechnungexe.pdf` in the dialog and in the recipient's client.
 */
/** Half of a UTF-16 pair without its other half: it encodes as U+FFFD, so the name would change. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const NAME_INVISIBLE = /[\u0080-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

/**
 * Refuse a filename that could not be written as a single header parameter or would name a path:
 * empty, a line break or control character, a slash or backslash, `.`/`..`, too long, or a type
 * Gmail will not send. Nothing is repaired — the caller learns what to change.
 */
export function checkFilename(filename: string): void {
  const bad = (why: string) =>
    new ToolError("invalid_input", `The attachment name "${dialogText(filename, 80)}" ${why}; nothing was written.`);
  if (!filename.trim()) throw bad("is empty");
  if (HEADER_UNSAFE.test(filename) || NAME_INVISIBLE.test(filename)) {
    throw bad("contains a line break, a control character or an invisible or direction-changing character");
  }
  if (LONE_SURROGATE.test(filename)) throw bad("contains a broken character (a lone surrogate)");
  // A client that decodes an encoded word inside a parameter would show another name than the dialog.
  if (/=\?[^?]*\?[bq]\?/i.test(filename)) throw bad("looks like an encoded header word (=?…?=)");
  if (/[\\/]/.test(filename)) throw bad("contains a slash; give the name without a path");
  if (filename === "." || filename === "..") throw bad("is not a file name");
  // Windows drops trailing dots and spaces, so `a.exe.` would arrive as `a.exe`.
  if (/[. ]$/.test(filename)) throw bad("ends in a dot or a space");
  if ([...filename].length > MAX_FILENAME_CHARS) throw bad(`is longer than ${MAX_FILENAME_CHARS} characters`);
  if (BLOCKED_EXTENSIONS.has(extensionOf(filename))) {
    throw bad("has a file type Gmail refuses to send (.exe, .js, .bat and similar)");
  }
}

/** The count, the names and the total size, checked before a byte of the message is built. */
export function checkAttachments(list: readonly DraftAttachment[]): void {
  if (list.length > MAX_ATTACHMENTS) {
    throw new ToolError(
      "invalid_input",
      `A draft may carry at most ${MAX_ATTACHMENTS} attachments (got ${list.length}); nothing was written.`,
    );
  }
  for (const a of list) checkFilename(a.filename);
  checkTotalBytes(attachmentBytes(list));
}

/** The size limit alone, so a caller can apply it to sizes it knows before fetching any bytes. */
export function checkTotalBytes(total: number): void {
  if (total > MAX_ATTACHMENT_BYTES) {
    throw new ToolError(
      "invalid_input",
      `The attachments add up to ${total} bytes, more than Gmail's limit of ${MAX_ATTACHMENT_BYTES} bytes (${formatBytes(MAX_ATTACHMENT_BYTES)}); nothing was written.`,
    );
  }
}

export function attachmentBytes(list: readonly DraftAttachment[]): number {
  return list.reduce((n, a) => n + a.data.length, 0);
}

/** `1.4 MB`, `820 KB`, `12 bytes` — for dialogs and messages, in binary units. */
export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return n === 1 ? "1 byte" : `${n} bytes`;
}

/** RFC 5987 attr-char: what may stand unencoded in an extended parameter value. */
const ATTR_CHAR = /^[A-Za-z0-9!#$&+\-.^_`|~]$/;

/**
 * A filename as a MIME parameter: quoted when it is plain printable ASCII, otherwise as RFC 2231
 * continuations of UTF-8 percent-encoding, cut into short pieces so no header line grows long and
 * no `%XX` is split. Pure ASCII is the common case and stays readable in the raw message.
 */
export function fileParameter(param: string, filename: string): string[] {
  if (/^[\x20-\x7e]*$/.test(filename) && !/["\\]/.test(filename) && filename.length <= 60) {
    return [`${param}="${filename}"`];
  }
  const tokens: string[] = [];
  for (const byte of Buffer.from(filename, "utf8")) {
    const ch = String.fromCharCode(byte);
    tokens.push(byte < 0x80 && ATTR_CHAR.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`);
  }
  const pieces: string[] = [];
  let piece = "";
  for (const t of tokens) {
    if (piece.length + t.length > 60) {
      pieces.push(piece);
      piece = "";
    }
    piece += t;
  }
  if (piece) pieces.push(piece);
  return pieces.map((p, i) => `${param}*${i}*=${i === 0 ? "UTF-8''" : ""}${p}`);
}

/** The message a reply quotes: who sent it, when Gmail received it, and its text. */
export interface QuoteSource {
  /** The display name of `From`, decoded; "" when it has none. */
  name: string;
  /** The address of `From`. */
  address: string;
  date: Date;
  /** The text/plain part, or the HTML reduced to text when there is none. */
  text: string;
}

/**
 * The line above a quote, the way Gmail writes it: the sender as `From` names them — the same
 * header Gmail's own line uses, so a contact form's "Name via site <noreply@…>" stays that — at
 * the time Gmail received the mail, in the given locale and time zone. German and English have
 * their own wording; every other language gets the English one, with the date in its own format.
 * The name and address come from the sender and are flattened to one line.
 */
export function quoteAttribution(q: Pick<QuoteSource, "name" | "address" | "date">, locale: string, timeZone: string): string {
  const who = sender(q);
  if (/^de\b/i.test(locale)) return `Am ${when(q.date, locale, timeZone)} schrieb ${who}:`;
  return `On ${when(q.date, locale, timeZone)} ${who} wrote:`;
}

/** "Name <address>", or the address alone, flattened to one line. */
function sender(q: Pick<QuoteSource, "name" | "address">): string {
  const address = dialogText(q.address, 254);
  const name = dialogText(q.name, 100);
  return name && name !== address ? `${name} <${address}>` : address;
}

/** "Do., 5. Nov. 2026 um 09:56 Uhr" / "Thu, 5 Nov 2026 at 8:56", in the given locale and time zone. */
function when(date: Date, locale: string, timeZone: string): string {
  const at = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone, ...opts }).format(date);
  const day = at({ weekday: "short", day: "numeric", month: "short", year: "numeric" });
  if (/^de\b/i.test(locale)) return `${day} um ${at({ hour: "2-digit", minute: "2-digit" })} Uhr`;
  return `${day} at ${at({ hour: "numeric", minute: "2-digit" })}`;
}

/** The message a forward carries: what a quote needs, and the header lines a forward names. */
export interface ForwardSource extends QuoteSource {
  subject: string;
  to?: string;
  cc?: string;
}

/**
 * The block a forward puts below the body, as mail clients write it: a separator line, then From,
 * Date, Subject, To and Cc of the forwarded mail, in German for a German locale and in English for
 * every other. Every value is the sender's text flattened to one line; none reaches a header.
 */
export function forwardHeader(f: ForwardSource, locale: string, timeZone: string): string[] {
  const de = /^de\b/i.test(locale);
  const line = (label: string, value: string | undefined) => (value ? [`${label}: ${dialogText(value, 2000)}`] : []);
  return [
    de ? "---------- Weitergeleitete Nachricht ---------" : "---------- Forwarded message ---------",
    ...line(de ? "Von" : "From", sender(f)),
    ...line(de ? "Datum" : "Date", when(f.date, locale, timeZone)),
    ...line(de ? "Betreff" : "Subject", f.subject),
    ...line(de ? "An" : "To", f.to),
    ...line("Cc", f.cc),
  ];
}

/**
 * The body with the forwarded mail below it, as text and as HTML: body, signature, then the header
 * block and the mail's text unprefixed, the way a forward shows it. The HTML is that same text,
 * escaped, inside Gmail's `gmail_quote` container — nothing of the forwarded mail's own HTML. A mail
 * without readable text is forwarded with its header block alone. Refused, not shortened, when it
 * would pass the body limit: a forward that silently lost its content would say something else.
 */
export function withForward(
  body: string,
  f: ForwardSource,
  locale: string,
  timeZone: string,
  sig?: Signature,
): { body: string; html: string; header: string } {
  const header = forwardHeader(f, locale, timeZone);
  const lines = quoteLines(f.text);
  const text = (sig ? unsigned(body, sig) : body).replace(/\s+$/, "");
  const signed = sig ? `${text}\n\n${signatureText(sig)}` : text;
  const full = `${signed}\n\n${header.join("\n")}\n\n${lines.join("\n")}\n`.replace(/\n{3,}$/, "\n");
  if (full.length > MAX_BODY_CHARS) {
    throw new ToolError(
      "invalid_input",
      `The mail is too long to forward as text (body and forwarded text together pass ${MAX_BODY_CHARS} characters); nothing was written.`,
    );
  }
  const html =
    `${bodyHtml(text)}${sig ? signatureHtml(sig) : ""}<br>` +
    `<div class="gmail_quote gmail_quote_container">` +
    `<div dir="ltr" class="gmail_attr">${htmlLines(header)}<br></div><br>` +
    `<div dir="auto" style="white-space:pre-wrap">${htmlLines(lines)}</div></div>`;
  const subject = dialogText(f.subject, 120);
  return { body: full, html, header: `from ${sender(f)}${subject ? `, "${subject}"` : ""}` };
}

/**
 * The lines of the text a quote shows, cleaned: CRLF read as line ends, Outlook's placeholders for
 * inline images (`[cid:image001.gif@01DC…]`) dropped — they point at nothing in the reply —,
 * trailing blanks and the empty lines around the text gone. Empty when no text is left.
 */
export function quoteLines(text: string): string[] {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .replace(/\[cid:[^\]\n]{1,300}\]/gi, "")
    .split("\n")
    // Trailing whitespace of every kind, NBSP included: the same rule that decides which lines
    // around the text are empty.
    .map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

/**
 * The quoted text: every line prefixed `> `, an empty line `>`, a line already quoted gets one more
 * `>` without a space, as mail clients nest. "" when no text is left.
 */
export function quotedText(text: string): string {
  return prefixed(quoteLines(text));
}

const prefixed = (lines: readonly string[]) =>
  lines.map((l) => (l === "" ? ">" : l.startsWith(">") ? `>${l}` : `> ${l}`)).join("\n");

/** `&`, `<`, `>` and `"` as entities: text a sender wrote becomes text in the HTML, never markup. */
export function escapeHtml(s: string): string {
  const entity: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  return s.replace(/[&<>"]/g, (c) => entity[c]);
}

/** Lines of text as HTML: each escaped, a `<br>` between them. */
const htmlLines = (lines: readonly string[]) => lines.map(escapeHtml).join("<br>");

/**
 * The signature Gmail's settings hold for a send-as address: the HTML as Gmail stores it, and the
 * same reduced to text for the text part. The account owner wrote it in Gmail's settings, which no
 * tool of mailwarden can change (src/egress.ts), so unlike a quoted mail's HTML it is carried as it
 * is — links, formatting and images included, as Gmail itself would carry it.
 */
export interface Signature {
  text: string;
  html: string;
}

/** Gmail's limit on a signature; one longer than that did not come from Gmail's settings. */
export const MAX_SIGNATURE_CHARS = 10_000;

/**
 * A signature from Gmail's `sendAs.signature`, or `undefined` when there is none to add: empty, too
 * long, or nothing left as text (a signature that is only an image is left out, since the text part
 * would carry nothing of it). Pure.
 */
export function signatureOf(html: string | undefined): Signature | undefined {
  if (!html || html.length > MAX_SIGNATURE_CHARS) return undefined;
  const text = htmlToText(html)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text ? { text, html } : undefined;
}

/**
 * The signature as Gmail writes it below a body: in the text part after the "-- " line (RFC 3676
 * §4.3, the line clients recognise to leave a signature out of a quote), in HTML inside the
 * `gmail_signature` block Gmail's editor recognises as the signature.
 */
const signatureText = (sig: Signature) => `-- \n${sig.text}`;
const signatureHtml = (sig: Signature) =>
  `<br><span class="gmail_signature_prefix">-- </span><br>` +
  `<div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">${sig.html}</div>`;

/**
 * The body without a signature it already ends with: the same signature text, with or without the
 * "-- " line above it. A model that read a saved draft back and passes its text again would
 * otherwise sign it twice. Only that exact text at the very end is taken off. Pure.
 */
export function unsigned(body: string, sig: Signature): string {
  const norm = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\s+$/, "");
  const text = norm(body);
  if (!text.endsWith(sig.text)) return body;
  const head = text.slice(0, text.length - sig.text.length);
  if (head !== "" && !head.endsWith("\n")) return body;
  return head.replace(/(^|\n)--[ ]?\n?$/, "$1").replace(/\s+$/, "");
}

/** The body with the signature below it, as text and as HTML. Pure. */
export function withSignature(body: string, sig: Signature): { body: string; html: string } | { reason: string } {
  const text = unsigned(body, sig).replace(/\s+$/, "");
  const full = `${text}\n\n${signatureText(sig)}\n`;
  if (full.length > MAX_BODY_CHARS) return { reason: `body and signature together pass ${MAX_BODY_CHARS} characters` };
  return { body: full, html: `${bodyHtml(text)}${signatureHtml(sig)}` };
}

const bodyHtml = (text: string) => `<div dir="auto">${htmlLines(text.replace(/\r\n?/g, "\n").split("\n"))}</div>`;

/**
 * The reply as HTML: the body, then the quote in the markup Gmail writes itself (`gmail_quote`,
 * `gmail_attr`, the `blockquote` with Gmail's border). Gmail's editor and the reader's view then
 * show it as a quote block, the way Gmail's own replies look. What the markup does NOT do is make
 * Gmail fold the quote behind "...": in two sent-and-received tests (6 Nov 2026, a text quote and
 * this HTML quote of the same Outlook mail) Gmail folded only the lines that repeated an earlier
 * message of the thread, both times from the signature on, whatever the markup. Quoting the mail's
 * own HTML, images included, might fold more; it is exactly what is kept out: everything in the
 * HTML is the text of the plain part, escaped — no markup, image, link or style of the quoted mail
 * is carried over, so the two parts show the same. `white-space: pre-wrap` keeps runs of spaces
 * and indentation as the text part has them (an Outlook table in a quote), where HTML would
 * otherwise collapse them.
 */
export function quoteHtml(body: string, attribution: string, lines: readonly string[], sig?: Signature): string {
  return (
    `${bodyHtml(body)}${sig ? signatureHtml(sig) : ""}<br>` +
    `<div class="gmail_quote gmail_quote_container">` +
    `<div dir="auto" class="gmail_attr">${escapeHtml(attribution)}<br></div>` +
    `<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex;white-space:pre-wrap">` +
    `${htmlLines(lines)}</blockquote></div>`
  );
}

/**
 * The body with the quote below it, as text and as HTML, or why it was left out: the message had
 * no text to quote, or the two together would pass the body limit. The limit is checked on the
 * text; the HTML is the same text with its markup, a bounded multiple of it. A signature goes
 * between the body and the quote, where Gmail puts it in a reply.
 */
export function withQuote(
  body: string,
  q: QuoteSource,
  locale: string,
  timeZone: string,
  sig?: Signature,
): { body: string; html: string; attribution: string } | { reason: string } {
  const lines = quoteLines(q.text);
  if (!lines.length) return { reason: "the answered message has no text mailwarden can read (no text part, and its HTML reduced to nothing)" };
  const attribution = quoteAttribution(q, locale, timeZone);
  const text = (sig ? unsigned(body, sig) : body).replace(/\s+$/, "");
  const signed = sig ? `${text}\n\n${signatureText(sig)}` : text;
  const full = `${signed}\n\n${attribution}\n${prefixed(lines)}\n`;
  if (full.length > MAX_BODY_CHARS) {
    return { reason: `the answered message is too long to quote (body and quote together pass ${MAX_BODY_CHARS} characters)` };
  }
  return { body: full, html: quoteHtml(text, attribution, lines, sig), attribution };
}

export interface DraftContent extends Recipients {
  /**
   * A send-as alias to write as `From`, bare and already checked against the account's list.
   * Omitted for the main address: Gmail then writes it itself, with the account's name.
   */
  from?: string;
  subject: string;
  body: string;
  /** The line above the quote the body ends with, for the dialog; omitted when it quotes nothing. */
  quotes?: string;
  /** The signature's text, for the dialog; omitted when the draft carries none. */
  signature?: string;
  /** What is known about each new recipient, for the dialog. */
  facts?: Record<string, RecipientFacts>;
  /** For a forward: the forwarded mail's From line, for the dialog. */
  forwards?: string;
  /**
   * The same content as HTML, when a reply quotes (`quoteHtml`), a draft forwards (`withForward`) or a
   * signature is added: the message
   * then carries text and HTML as `multipart/alternative`. Omitted: text only.
   */
  html?: string;
  inReplyTo?: string;
  references?: string;
  /** Omitted or empty: a plain-text message, byte for byte what it was before attachments existed. */
  attachments?: DraftAttachment[];
}

const base64Lines = (data: Buffer) => data.toString("base64").match(/.{1,76}/g) ?? [];

/**
 * The RFC 5322 message, ready to be base64url-encoded into `raw`. The body is plain text,
 * base64-encoded so no line of it can be read as anything but body. Every header value has been
 * checked or built here; nothing the caller wrote reaches a header unchecked.
 *
 * With `html` the content becomes `multipart/alternative`: the text part, then the same content
 * as HTML. With attachments the message becomes `multipart/mixed`: that content first, then one
 * base64 part per file. Both boundaries contain `=_`, which no base64 line can — so no part's
 * content can end its part early, whatever the file holds — and neither is a prefix of the other.
 */
export function buildMime(
  d: DraftContent,
  boundary = `mailwarden=_${randomBytes(12).toString("hex")}`,
  altBoundary = `mailwarden=_alt${randomBytes(12).toString("hex")}`,
): string {
  checkContent(d.subject, d.body);
  checkRecipients(d);
  const attachments = d.attachments ?? [];
  checkAttachments(attachments);
  const lines: string[] = [];
  if (d.from !== undefined) lines.push(`From: ${normalizeRecipient(d.from)}`);
  if (d.to.length) lines.push(`To: ${d.to.join(", ")}`);
  if (d.cc.length) lines.push(`Cc: ${d.cc.join(", ")}`);
  if (d.bcc.length) lines.push(`Bcc: ${d.bcc.join(", ")}`);
  lines.push(`Subject: ${encodeHeaderText(d.subject)}`);
  if (d.inReplyTo) {
    checkHeaderValue("In-Reply-To", d.inReplyTo);
    lines.push(`In-Reply-To: ${d.inReplyTo}`);
  }
  if (d.references) {
    checkHeaderValue("References", d.references);
    lines.push(`References: ${d.references}`);
  }
  lines.push("MIME-Version: 1.0");
  const text = [
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    ...base64Lines(Buffer.from(d.body.replace(/\r?\n/g, "\r\n"), "utf8")),
  ];
  const content =
    d.html === undefined
      ? text
      : [
          `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
          "",
          `--${altBoundary}`,
          ...text,
          `--${altBoundary}`,
          "Content-Type: text/html; charset=UTF-8",
          "Content-Transfer-Encoding: base64",
          "",
          ...base64Lines(Buffer.from(d.html, "utf8")),
          `--${altBoundary}--`,
        ];
  if (!attachments.length) return [...lines, ...content].join("\r\n") + "\r\n";
  const parts = attachments.map((a) => {
    if (!isMimeType(a.mimeType)) {
      throw new ToolError("invalid_input", `"${dialogText(a.mimeType, 80)}" is not a MIME type; nothing was written.`);
    }
    return [
      `Content-Type: ${a.mimeType};\r\n ${fileParameter("name", a.filename).join(";\r\n ")}`,
      `Content-Disposition: attachment;\r\n ${fileParameter("filename", a.filename).join(";\r\n ")}`,
      "Content-Transfer-Encoding: base64",
      "",
      ...base64Lines(a.data),
    ];
  });
  return (
    [
      ...lines,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      ...content,
      ...parts.flatMap((p) => [`--${boundary}`, ...p]),
      `--${boundary}--`,
    ].join("\r\n") + "\r\n"
  );
}

/**
 * A path for the dialog, at most `max` characters, that always ends in the file's own name: a long
 * path loses its middle, never its end, or a renamed file would hide which file it really is.
 */
export function dialogPath(p: string, max = 120): string {
  const full = dialogText(p, Number.MAX_SAFE_INTEGER);
  if ([...full].length <= max) return full;
  const slash = full.lastIndexOf("/");
  const base = keepEnds(slash === -1 ? full : full.slice(slash + 1), 80);
  if (slash === -1) return base;
  const head = [...full.slice(0, slash)].slice(0, Math.max(0, max - [...base].length - 2)).join("");
  return `${head}\u2026/${base}`;
}

/** At most `max` code points, the start and the last 20 kept: a name's extension is at its end. */
function keepEnds(s: string, max: number): string {
  const cps = [...s];
  return cps.length <= max ? s : `${cps.slice(0, max - 21).join("")}\u2026${cps.slice(-20).join("")}`;
}

/**
 * What the confirmation dialog says: the sender when it is an alias, the recipients, new ones
 * marked, the attachments, then the content.
 */
export function draftDialog(kind: "reply" | "new" | "update" | "forward", d: DraftContent, unknown: readonly string[]): string {
  const origin = (a: DraftAttachment) =>
    a.source === "file"
      ? `new, from the file ${dialogPath(a.origin ?? a.filename)} on this computer`
      : a.source === "message"
        ? a.newTo?.length
          ? `from a mail in the thread that never went to ${a.newTo.map((x) => dialogText(x, 80)).join(", ")}`
          : "from a mail in the thread"
        : "already in the draft";
  const files = (d.attachments ?? []).map((a) => `${dialogText(a.filename, 80)} (${formatBytes(a.data.length)}, ${origin(a)})`);
  const mark = (a: string) => {
    if (!unknown.includes(a)) return a;
    const said = describeFacts(d.facts?.[a]);
    return `${a} (new${said.length ? `: ${said.join(", ")}` : ""})`;
  };
  const list = (label: string, xs: string[]) => (xs.length ? [`${label}: ${xs.map(mark).join(", ")}`] : []);
  const head =
    kind === "reply"
      ? "mailwarden wants to save a reply draft."
      : kind === "new"
        ? "mailwarden wants to save a draft of a new message."
        : kind === "forward"
          ? "mailwarden wants to save a draft that forwards a mail."
          : "mailwarden wants to change a draft it wrote.";
  return [
    `${head} It is not sent; you send it yourself from Gmail.`,
    ...(d.from !== undefined ? [`From: ${dialogText(d.from, 80)} (not your main address)`] : []),
    ...list("To", d.to),
    ...list("Cc", d.cc),
    ...list("Bcc", d.bcc),
    ...(files.length ? [`Attachments: ${files.join("; ")}`] : []),
    `Subject: ${dialogText(d.subject, 120)}`,
    `Text: ${dialogText(d.body, 300)}`,
    ...(d.signature !== undefined ? [`Signature from Gmail's settings: ${dialogText(d.signature, 120)}`] : []),
    ...(d.quotes !== undefined ? [`Quoted below the text: ${dialogText(d.quotes, 200)}`] : []),
    ...(d.forwards !== undefined ? [`Forwarded below the text: the mail ${dialogText(d.forwards, 200)}`] : []),
  ].join("\n");
}

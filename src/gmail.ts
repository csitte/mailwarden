import { CliError, ToolError } from "./cli.js";
import { gmail as gmailApi, gmail_v1 } from "@googleapis/gmail";
import type { OAuth2Client } from "google-auth-library";
import { isAscii, isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { deriveSignals, mailboxOf, type Signal } from "./signals.js";
import { decodeRfc2047 } from "./rfc2047.js";
import { DRAFT_LABEL, DRAFT_MARKS, LEGACY_DRAFT_LABEL, type ReplySource } from "./draft.js";
import { inAttachDir } from "./attach.js";
import { decodeCharset } from "./charset.js";

export { decodeRfc2047 };
import { parseAuthentication, type Authentication } from "./authentication.js";
import { canCarryColor, labelColorHint, type LabelColor } from "./labels.js";
import { summarizeHistory, type HistorySummary, type RawHistoryRecord } from "./history.js";
import { buildUndo, UNDO_LIMIT, type UndoPlan } from "./undo.js";
import { recorder } from "./journal.js";
import { passed, type Deadline } from "./budget.js";
import type { ThreadTail } from "./followups.js";
import { renderThread, type ExportFormat } from "./export.js";
import { hiddenTextLength, linksOf, type MailLink } from "./html.js";
import {
  checkThreadOptions,
  selectMessages,
  trimBodies,
  type BodyMode,
  type MessageSelection,
  type TrimmedMessage,
} from "./threadview.js";
import { restoreTurnTokens, stripHiddenStructured } from "./sanitize.js";
import { markAsDownloaded } from "./motw.js";
import { gmailWebLink } from "./weblink.js";

export interface ThreadSummary {
  threadId: string;
  messageCount: number;
  /** Sender, subject and date of the thread's FIRST message — its origin. */
  from: string;
  subject: string;
  date: string;
  /**
   * Id and `Date` header of the thread's LAST message. `date` above is the first message's,
   * while Gmail's `snippet` is the last one's — so a thread that got a reply this morning
   * showed yesterday's date next to this morning's words, and whether anything was new could
   * only be read off `messageCount` against a remembered count (reported 2026-10-25). The id
   * is what `get_thread`'s `afterMessageId` takes, so "show me what came after this" needs no
   * second lookup. Equal to the first message's on a single-message thread.
   */
  lastMessageId: string;
  lastMessageDate: string;
  /**
   * Who wrote the LAST message, and whether it was this mailbox. `lastMessageDate` alone counts
   * the user's own replies, so "has the other side answered?" — the commonest look at a thread —
   * could not be told from a search row (reported 2026-10-26: the newest message of a thread was
   * the user's own reply). `lastMessageSent` is the SENT label on that message.
   */
  lastMessageFrom: string;
  lastMessageSent: boolean;
  /**
   * Whether any message of the thread is unread, from the live labels `search` re-verifies
   * against — the same fact as `UNREAD` in `labelIds`, as a boolean, because the read gate is
   * the most frequent decision a caller makes and reading it off a list invites slips.
   */
  unread: boolean;
  labelIds: string[];
  snippet: string;
  hasAttachments: boolean;
  /**
   * What the attachments ARE, not only that there are some: name, declared type and size, in
   * thread order, at most `SEARCH_ATTACHMENT_CAP` of them, with `attachmentCount` the full
   * number. `hasAttachments` could not tell a PDF invoice from two HTML copies of the terms of
   * service, so every "is there something to keep before I archive?" took a `get_thread`
   * (reported 2026-10-26). `search` already fetches each hit in `full` format, so this costs no
   * call. No ids: an attachment id is a few hundred characters, and `get_thread` with
   * `bodies: "none"` hands them over when one is to be read.
   */
  attachments: AttachmentSummary[];
  attachmentCount: number;
  /**
   * Header/MIME-derived triage flags of the thread's FIRST message (its origin — a
   * newsletter stays a newsletter after the user replies to it). Empty = nothing declared.
   */
  signals: Signal[];
  /**
   * Opens the thread in Gmail's web interface, in the account this server serves (see weblink.ts).
   * For a person to click; absent when the mailbox address could not be read.
   */
  webLink?: string;
}

export interface Attachment {
  messageId: string;
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
}

/** An attachment of a message in a thread, with the header fields that say whom that message reached. */
export interface ThreadAttachment extends Attachment {
  from?: string;
  to?: string;
  cc?: string;
}

/**
 * Messages of a thread whose attachments a draft may not take: a draft was never sent to anyone, and
 * a message in the trash or in spam is not part of the conversation the person sees.
 */
const NOT_ATTACHABLE = new Set(["DRAFT", "TRASH", "SPAM"]);

/**
 * The MIME type of a Gmail emoji reaction (Google's documented format: a mail with a part of this
 * type). Gmail shows a reaction as a chip on the message it reacts to, not as a message of its own.
 */
export const REACTION_MIME_TYPE = "text/vnd.google.email-reaction+json";

/** Whether a message is an emoji reaction: its payload, or a part of it, has the reaction type. Pure. */
export function isReaction(p: gmail_v1.Schema$MessagePart | undefined): boolean {
  if (!p) return false;
  return p.mimeType?.toLowerCase() === REACTION_MIME_TYPE || (p.parts ?? []).some(isReaction);
}

/**
 * What `replySource` reads: every header, and the MIME type of the parts three levels down, which
 * is where a reaction's part sits — never a body. `metadata` format would give no part types at all.
 * Measured 8 Nov 2026 against a live mailbox: the mask is accepted and no body data comes back.
 */
const REPLY_SOURCE_FIELDS = "messages(id,labelIds,payload(headers,mimeType,parts(mimeType,parts(mimeType,parts(mimeType)))))";

/** An attachment as `search` lists it: enough to judge it, not enough to fetch it. */
export interface AttachmentSummary {
  filename: string;
  mimeType: string;
  size: number;
}

/** How many attachments a search hit lists by name; `attachmentCount` always has the total. */
export const SEARCH_ATTACHMENT_CAP = 10;

/** The attachment fields of a search hit. Pure. */
export function summarizeAttachments(
  all: Attachment[],
  cap = SEARCH_ATTACHMENT_CAP,
): { hasAttachments: boolean; attachments: AttachmentSummary[]; attachmentCount: number } {
  return {
    hasAttachments: all.length > 0,
    attachments: all.slice(0, cap).map(({ filename, mimeType, size }) => ({ filename, mimeType, size })),
    attachmentCount: all.length,
  };
}

export interface ParsedMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  /**
   * What the receiving server said about the sender's authenticity (SPF/DKIM/DMARC),
   * read off headers this fetch already carries. Always present: `unchecked: true`
   * when the message had no `Authentication-Results` header, because "nobody looked"
   * and "looked, found nothing wrong" are not the same answer.
   */
  authentication: Authentication;
  plaintextBody: string;
  htmlBody: string;
  attachments: Attachment[];
  /**
   * Characters of text the HTML body keeps from a reader by inline styles or the `hidden`
   * attribute (display:none, font-size:0, ...). Present only when there is some. A newsletter's
   * preview text is hidden this way; a long stretch is where instructions to an AI reader hide.
   */
  hiddenTextChars?: number;
  /**
   * The HTML part builds more nodes than the reader will (`NODE_BUDGET` in html.ts): hidden text
   * and links were not read. A mail built to make an HTML parser do quadratic work is a warning
   * sign of its own.
   */
  htmlTooComplex?: true;
}

/** A message as Gmail's `metadata` format can answer for it: headers and labels, no content. */
export type MessageHeaders = Omit<ParsedMessage, "plaintextBody" | "htmlBody" | "attachments" | "hiddenTextChars" | "htmlTooComplex">;

/** What `getThread` may be asked for beyond the thread id. */
export interface GetThreadOptions extends MessageSelection {
  /** `false` = Gmail's `metadata` format: headers and labels, no payload at all. */
  full?: boolean;
  /** How much body to keep on a full fetch; ignored when `full` is false (nothing was fetched). */
  bodies?: BodyMode;
  /** Add each message's links, read from its HTML part by `linksOf`; needs a full fetch. */
  links?: boolean;
}

/**
 * `getThread`'s answer. The three shapes are deliberately not interchangeable: the
 * metadata one has no content fields at all rather than empty ones, so "no
 * attachments" cannot be read off a request that never asked for them, and the trimmed
 * one names its `bodies` mode so a missing `htmlBody` reads as "not asked for", never as
 * "the mail had none". `metadataOnly` and `bodies` say which shape came back without
 * the caller having to probe for a missing field. `messageCount` is the whole thread,
 * `omittedMessages` how many of it the selection left out — so "the last two" never
 * passes for "all there is".
 */
/** What `links: true` adds to a message of `get_thread`. */
export interface LinkFields {
  links?: MailLink[];
  /** Links past `MAX_LINKS`, not listed. */
  linksOmitted?: number;
}

export type GetThreadResult = { threadId: string; messageCount: number; omittedMessages: number; webLink?: string } & (
  | { messages: (ParsedMessage & LinkFields)[]; metadataOnly?: undefined; bodies?: undefined }
  | { messages: (TrimmedMessage & LinkFields)[]; metadataOnly?: undefined; bodies: "text" | "new" | "none" }
  | { messages: MessageHeaders[]; metadataOnly: true; bodies?: undefined }
);

export interface LabelInfo {
  id: string;
  name: string;
  type?: string | null;
}

/** The raw headers needed to evaluate a mailing list's opt-out options. */
export interface UnsubscribeHeaders {
  messageId: string;
  from: string;
  subject: string;
  listUnsubscribe: string;
  listUnsubscribePost: string;
}

/** Minimal handle on a message: its id plus the thread it belongs to. */
export interface MessageRef {
  id: string;
  threadId: string;
}

/** What asking Gmail the same question through its label filter turned up. */
export interface CrossCheckResult {
  /** The messages both routes agree on — what a bulk action should act on. */
  kept: MessageRef[];
  /** Messages one route returned and the other contradicted, with the predicate that failed. */
  dropped: { id: string; threadId: string; predicate: string }[];
  /** Predicates that were actually compared. Empty when the query carries none to compare. */
  checked: string[];
  /** True when the match set was capped, which makes the comparison unsound — nothing was dropped. */
  capped: boolean;
  /** Predicates left unchecked because of that cap. */
  skipped?: string[];
}

/** What a re-read after the batch found, per submitted message id. */
export interface VerifiedBatchModify {
  /** Messages whose end state carries the requested change. */
  applied: number;
  /** Submitted ids read back WITHOUT the change — silently ignored by Gmail, or changed back since. */
  notApplied: string[];
  /** Submitted ids whose end state could not be read at all (thread gone, or the re-read failed). */
  unverifiable: string[];
  /**
   * Threads not read back because the call's time budget ran out first (`MAILWARDEN_CALL_BUDGET`).
   * Their messages are in `unverifiable`. Absent when every thread was read or tried.
   */
  notReadInTime?: number;
}

/** Outcome of a chunked batch-modify — partial success is reported, not hidden. */
export interface BatchModifyResult {
  /**
   * Message ids handed to `messages.batchModify` — what was ASKED FOR, not what
   * Gmail did. The API answers `204 No Content` and silently ignores ids it does
   * not recognise, so a submitted count can never double as a modified count.
   * `verified` is the only field that reports an observed outcome.
   */
  submittedMessages: number;
  submittedThreads: string[];
  failed: { messageIds: string[]; error: string }[];
  /** Present only when the caller asked to verify (costs one extra read per thread). */
  verified?: VerifiedBatchModify;
  /**
   * Present only when the caller asked for an undo: the per-message inverse of what was
   * submitted, built from the labels read live just before the write. Messages in a
   * failed chunk are not in it — nothing was changed for them.
   */
  undo?: UndoPlan;
}

/** A Gmail filter's match conditions — the subset mailwarden accepts/surfaces. */
export interface FilterCriteria {
  from?: string;
  to?: string;
  subject?: string;
  query?: string;
  negatedQuery?: string;
  hasAttachment?: boolean;
  excludeChats?: boolean;
  size?: number;
  sizeComparison?: "smaller" | "larger";
}

/**
 * A filter as returned by the API. `forward` is surfaced so existing forwarding
 * filters can be audited — but mailwarden never *creates* one (see createFilter):
 * a forwarding filter would hand prompt-injected mail an exfiltration path, the
 * exact thing the no-send design closes.
 */
export interface FilterSummary {
  id: string;
  criteria: FilterCriteria;
  addLabelIds: string[];
  removeLabelIds: string[];
  forward?: string;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported & API-free so they're unit-testable without a mock).
// The Gmail class methods are thin wrappers around these.
// ---------------------------------------------------------------------------

/**
 * Decode a `From` header for display WITHOUT letting the decoded text gain structure.
 * RFC 2047 §6.2: a decoded encoded-word is text, never syntax — yet a display name that
 * decodes to `<legit@news.example>,` would read as a second mailbox to anything that
 * parses the DECODED string, and `parseSender` does (it is the sender key that groups
 * `triage_digest` / `list_subscriptions` and dedupes `bulk_unsubscribe`): a crafted mail
 * could take a legitimate newsletter's key. So the structure is read off the RAW value
 * (`mailboxOf`), only the display name is decoded, and it is re-emitted QUOTED whenever
 * it contains address syntax. Nothing recognisable as a mailbox → plain decoded text.
 */
export function decodeAddressHeader(raw: string): string {
  const { address, name } = mailboxOf(raw);
  if (!address) return decodeRfc2047(raw);
  const shown = decodeRfc2047(name).trim();
  if (!shown) return address;
  const needsQuoting = /[()<>@,;:\\"[\]]/.test(shown);
  return `${needsQuoting ? `"${shown.replace(/[\\"]/g, "\\$&")}"` : shown} <${address}>`;
}

/**
 * True when an error is Google's `invalid_grant` — the stored refresh token is
 * expired or revoked (e.g. the 7-day expiry of a "Testing" OAuth consent screen).
 * It surfaces only when a request actually tries to refresh, so it's detected
 * here at the API layer rather than eagerly at token load (which would cost a
 * network round-trip on every startup).
 */
export function isInvalidGrant(err: unknown): boolean {
  const e = err as { response?: { data?: { error?: unknown } }; message?: unknown };
  return (
    e?.response?.data?.error === "invalid_grant" ||
    (typeof e?.message === "string" && /invalid_grant/.test(e.message))
  );
}

/** HTTP statuses worth retrying: rate limits and transient server errors. */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * Transient network failures that carry NO HTTP status (the request never got a
 * response) but are still worth retrying — a dropped socket, a timed-out
 * connection, a flaky DNS lookup. Without this, a single `ECONNRESET` mid-sweep
 * (the exact signature seen against flaky upstream infra) fails immediately
 * instead of riding out a blip.
 */
const RETRYABLE_NET_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "EAI_AGAIN",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

/**
 * The network failures that happen before a request reaches Google: the connection was refused or
 * the name did not resolve. Only these, and a rate-limit answer, prove that a call did nothing.
 * A reset, a timeout or a 5xx can come after Google acted on the request.
 */
const UNSENT_NET_CODES = new Set(["ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND"]);

function isUnsentNetworkError(err: unknown): boolean {
  const e = err as { code?: unknown };
  return typeof e?.code === "string" && UNSENT_NET_CODES.has(e.code);
}

const NETWORK_FAILURE = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|socket hang up|aborted|timed? ?out/i;

/**
 * True for the transport-level failures where the request never got an answer — what the error
 * mapper reports as a retryable `network_error`. Wider than `isRetryableNetworkError` (which decides
 * the backoff's own retries): it also takes an abort or a timeout that carries no code. `createDraft`
 * uses it so that no such failure reaches the model as "safe to try again". Every code the backoff
 * retries counts here too, so the narrower check stays a subset by construction (a premature close
 * once slipped between the two: grok-mailwarden L18).
 */
export function isNetworkError(err: unknown): boolean {
  const e = err as { code?: unknown; name?: unknown; message?: unknown };
  if (typeof e?.code === "string" && (RETRYABLE_NET_CODES.has(e.code) || NETWORK_FAILURE.test(e.code))) return true;
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return true;
  return typeof e?.message === "string" && NETWORK_FAILURE.test(e.message);
}

function isRetryableNetworkError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e?.code === "string" && RETRYABLE_NET_CODES.has(e.code)) return true;
  // Some layers surface the reset only in the message (e.g. "socket hang up").
  return typeof e?.message === "string" && /socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(e.message);
}

export function statusOf(err: unknown): number | undefined {
  const e = err as { status?: unknown; code?: unknown; response?: { status?: unknown } };
  for (const s of [e?.status, e?.code, e?.response?.status]) {
    if (typeof s === "number") return s;
    // googleapis error shapes vary by version — the status also appears as "429".
    if (typeof s === "string" && /^\d{3}$/.test(s)) return Number(s);
  }
  return undefined;
}

/**
 * Turn Gmail's refusal of a label colour into a sentence that names the likely cause.
 *
 * Gmail answers an off-palette colour with a plain invalid-argument 400 — the same answer a
 * malformed request gets. Since the shape was already checked before sending, a 400 arriving here
 * is almost certainly the palette, and saying so is the difference between a caller trying another
 * colour and a caller assuming the tool is broken. Anything that is not a 400 is passed through
 * untouched: a 403 or a 404 means something else entirely and must keep its own classification.
 */
function colorRejection(err: unknown): unknown {
  if (statusOf(err) !== 400) return err;
  const detail = err instanceof Error ? err.message : String(err);
  return new ToolError("invalid_input", `${detail} — ${labelColorHint()}`);
}

/**
 * True when a 403 is specifically Google's "the access token lacks the required
 * scope" — NOT a genuine permission denial (e.g. a Workspace admin policy). This
 * distinction matters: a scope shortfall is fixed by re-auth, an admin denial is
 * not, so we key only on the scope-specific signals and deliberately do NOT treat
 * the umbrella `PERMISSION_DENIED` status as sufficient on its own. It surfaces
 * when a token granted before `gmail.settings.basic` was added is used for a filter.
 */
export function isInsufficientScope(err: unknown): boolean {
  if (statusOf(err) !== 403) return false;
  const e = err as {
    errors?: { reason?: unknown }[];
    response?: { data?: { error?: { errors?: { reason?: unknown }[] } } };
    message?: unknown;
  };
  // googleapis surfaces the reason array either at the top level (`err.errors`)
  // or nested under `err.response.data.error.errors`, depending on version.
  const reasons = [...(e?.errors ?? []), ...(e?.response?.data?.error?.errors ?? [])];
  return (
    reasons.some((x) => x?.reason === "insufficientPermissions") ||
    (typeof e?.message === "string" &&
      /insufficient (authentication|permission|scope)|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(
        e.message,
      ))
  );
}

/**
 * True when a 403 or 429 is Google reporting a rate or quota limit rather than a
 * permission problem.
 *
 * Gmail does not confine these to 429. The per-user quota — 6,000 units per
 * minute, where `threads.get` costs 40 and `threads.modify` 10 — comes back as a
 * **403** carrying `rateLimitExceeded`, so a check that reads only the status
 * calls a wait-a-minute condition a permission denial. Reported from a live
 * mailbox twice in one week: a routine sweep hit it, and the failure told the
 * caller not to retry something that succeeded a minute later untouched.
 *
 * A 429 carrying the same reason is the same condition and gets the same
 * minute-scale wait in {@link withBackoff}; a bare 429 keeps the short staffel.
 * Google's newer error body is read as well as the legacy `errors[]` array:
 * `google.rpc.ErrorInfo` entries in `details`, and the status `RESOURCE_EXHAUSTED`.
 *
 * Keyed on the reason, never on the status alone — a genuine permission denial
 * is also a 403 and must keep failing fast. The quota metric is minute-based, so
 * the condition clears on its own; that is why this is the one 403 worth waiting
 * out. Order matters at both call sites: {@link isInsufficientScope} is checked
 * first, since a scope shortfall never clears by waiting.
 */
export function isRateLimitError(err: unknown): boolean {
  const status = statusOf(err);
  if (status !== 403 && status !== 429) return false;
  if (isInsufficientScope(err)) return false;
  const e = err as {
    errors?: { reason?: unknown }[];
    response?: {
      data?: {
        error?: { status?: unknown; errors?: { reason?: unknown }[]; details?: { reason?: unknown }[] };
      };
    };
    message?: unknown;
  };
  const body = e?.response?.data?.error;
  const reasons = [...(e?.errors ?? []), ...(body?.errors ?? []), ...(body?.details ?? [])];
  return (
    reasons.some((x) => typeof x?.reason === "string" && QUOTA_REASONS.has(x.reason)) ||
    body?.status === "RESOURCE_EXHAUSTED" ||
    (typeof e?.message === "string" &&
      /quota exceeded|rate limit exceeded|user-rate limit/i.test(e.message))
  );
}

/** Google's reasons for a rate or quota limit — legacy `errors[]` names and the ErrorInfo one. */
const QUOTA_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "RATE_LIMIT_EXCEEDED",
]);

/**
 * Any rate limit, whatever the reason field says: {@link isRateLimitError}, or a bare 429.
 * What the loops that fetch many threads in one call ask before they swallow a per-thread
 * failure — a throttle is never local to one thread.
 */
export function isThrottled(err: unknown): boolean {
  return isRateLimitError(err) || statusOf(err) === 429;
}

/** Map mailwarden's FilterCriteria to the API's criteria shape, omitting empty fields. */
export function filterCriteriaToApi(c: FilterCriteria): gmail_v1.Schema$FilterCriteria {
  const out: gmail_v1.Schema$FilterCriteria = {};
  if (c.from) out.from = c.from;
  if (c.to) out.to = c.to;
  if (c.subject) out.subject = c.subject;
  if (c.query) out.query = c.query;
  if (c.negatedQuery) out.negatedQuery = c.negatedQuery;
  if (c.hasAttachment != null) out.hasAttachment = c.hasAttachment;
  if (c.excludeChats != null) out.excludeChats = c.excludeChats;
  if (c.size != null) {
    out.size = c.size;
    out.sizeComparison = c.sizeComparison ?? "larger";
  }
  return out;
}

/** Map the API's criteria shape back to mailwarden's FilterCriteria, omitting empty fields. */
export function filterCriteriaFromApi(c: gmail_v1.Schema$FilterCriteria | undefined): FilterCriteria {
  const out: FilterCriteria = {};
  if (!c) return out;
  if (c.from) out.from = c.from;
  if (c.to) out.to = c.to;
  if (c.subject) out.subject = c.subject;
  if (c.query) out.query = c.query;
  if (c.negatedQuery) out.negatedQuery = c.negatedQuery;
  if (c.hasAttachment != null) out.hasAttachment = c.hasAttachment;
  if (c.excludeChats != null) out.excludeChats = c.excludeChats;
  if (c.size != null) out.size = c.size;
  if (c.sizeComparison === "smaller" || c.sizeComparison === "larger")
    out.sizeComparison = c.sizeComparison;
  return out;
}

/**
 * Translate filter criteria into a Gmail search query, so a newly-created filter
 * can also be applied to mail that already arrived (a filter itself only affects
 * future mail). This is a best-effort mapping onto Gmail's search operators —
 * matching parity with the filter engine is not guaranteed (the search index is
 * looser, same caveat as bulk_modify). `query` is already search syntax and is
 * passed through; the size comparison maps to Gmail's `larger:`/`smaller:` (bytes).
 */
export function filterCriteriaToQuery(c: FilterCriteria): string {
  // Plain values (from/to/subject) are double-quoted so a stray ')' or an operator
  // in the value can't break out of the grouping and broaden the match. Gmail has
  // no quote-escaping, so internal double quotes are stripped. `query`/`negatedQuery`
  // are search syntax by contract and pass through as operator expressions.
  const phrase = (v: string) => `"${v.replace(/"/g, "")}"`;
  const parts: string[] = [];
  if (c.from) parts.push(`from:${phrase(c.from)}`);
  if (c.to) parts.push(`to:${phrase(c.to)}`);
  if (c.subject) parts.push(`subject:${phrase(c.subject)}`);
  if (c.query) parts.push(`(${c.query})`);
  if (c.negatedQuery) parts.push(`-(${c.negatedQuery})`);
  if (c.hasAttachment === true) parts.push("has:attachment");
  else if (c.hasAttachment === false) parts.push("-has:attachment");
  if (c.excludeChats) parts.push("-in:chats");
  if (c.size != null && c.sizeComparison) parts.push(`${c.sizeComparison}:${c.size}`);
  return parts.join(" ");
}

/**
 * Run `fn`, retrying 429/5xx responses and transient network errors with exponential backoff +
 * jitter. Anything else (4xx, non-HTTP failures) is thrown immediately. `sleep` is injectable so
 * tests don't have to wait real time.
 *
 * `onlyIfUnsent` is for a call that must not run twice: it is retried only when the failure proves
 * Google did nothing — a rate-limit answer, a refused connection, a name that did not resolve. A
 * 5xx, a reset or a timeout may come after the call took effect, and is thrown at once.
 *
 * Gmail's per-user quota gets its own budget, because it is a different kind of
 * wait. The ordinary staffel — 400ms, 800ms, 1.6s — is built for a blip and is
 * spent inside three seconds; the quota it would be riding out is counted per
 * **minute**, so every one of those attempts fails and the caller ends
 * up waiting three seconds to be told no. One attempt after ~20s is worth more
 * than three inside three seconds, and it is capped at one because the caller is
 * a tool invocation someone is waiting on: past that the honest move is to
 * return `rate_limited` with `retryAfterSeconds` and let the client decide.
 *
 * The two budgets are counted separately on purpose. A dropped socket followed
 * by a quota 403 is two different conditions, and spending the network retries
 * should not silently consume the one quota wait.
 *
 * Jitter scales with the wait rather than staying at 100ms: the reported trigger
 * was parallel subagents against one server process and one user quota, and a
 * fixed jitter would send them all back at nearly the same instant.
 */
export async function withBackoff<T>(
  fn: () => Promise<T>,
  opts: {
    retries?: number;
    baseMs?: number;
    quotaRetries?: number;
    quotaBaseMs?: number;
    onlyIfUnsent?: boolean;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const retries = opts.retries ?? 3;
  const baseMs = opts.baseMs ?? 400;
  const quotaRetries = opts.quotaRetries ?? 1;
  const quotaBaseMs = opts.quotaBaseMs ?? 20_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let attempt = 0;
  let quotaAttempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      const quota = isRateLimitError(err);
      const status = statusOf(err);
      const retryable = opts.onlyIfUnsent
        ? quota || status === 429 || isUnsentNetworkError(err)
        : quota || (status !== undefined && RETRYABLE_STATUS.has(status)) || isRetryableNetworkError(err);
      if (!retryable) throw err;
      if (quota) {
        if (quotaAttempt >= quotaRetries) throw err;
        const wait = quotaBaseMs * 2 ** quotaAttempt;
        quotaAttempt++;
        await sleep(wait + Math.random() * wait * 0.25);
      } else {
        if (attempt >= retries) throw err;
        const wait = baseMs * 2 ** attempt;
        attempt++;
        await sleep(wait + Math.random() * 100);
      }
    }
  }
}

/** The `failed` entry for a write chunk the call's time budget left no time for. */
export function notAttemptedInTime(until: Deadline): string {
  return (
    `Not attempted: this call's time budget (${until.budgetMs / 1000} s, MAILWARDEN_CALL_BUDGET) ran out first, ` +
    "so these messages were not changed. Repeating a label change on a message that already has it changes nothing."
  );
}

/** Read a part header value (case-insensitive name match). */
function partHeader(p: gmail_v1.Schema$MessagePart, name: string): string | undefined {
  return headerValue(p.headers, name);
}

function headerValue(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string | undefined {
  return headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? undefined;
}

function reservedMark(): ToolError {
  return new ToolError(
    "forbidden_operation",
    `${DRAFT_LABEL} marks the drafts mailwarden wrote (as ${LEGACY_DRAFT_LABEL} did before 0.31.0) and is set only by ` +
      "create_draft and update_draft. No label tool may add either; nothing was changed.",
  );
}

const toBase64Url = (raw: string) => Buffer.from(raw, "utf8").toString("base64url");

/** A draft as saved: its ids, and whether the mailwarden mark went on (see `markDraft`). */
export interface DraftRef {
  draftId: string;
  messageId: string;
  threadId: string;
  marked: boolean;
}

/** A saved draft's headers as `update_draft` needs them. Header values are raw, as Gmail holds them. */
export interface DraftInfo {
  draftId: string;
  messageId: string;
  threadId: string;
  ownedByMailwarden: boolean;
  trashed: boolean;
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject: string;
  inReplyTo?: string;
  references?: string;
  /** The files the draft carries now — its own, or ones the user added in Gmail. */
  attachments: Attachment[];
}

/** Normalize a Content-ID header value: strip surrounding `<>`, trim, lowercase. */
function normalizeCid(v?: string): string | undefined {
  if (!v) return undefined;
  const s = v.trim().replace(/^<|>$/g, "").trim().toLowerCase();
  return s || undefined;
}

/**
 * Collect every Content-ID actually referenced as `cid:<id>` in the message
 * bodies (html / plain text). Only a *referenced* Content-ID marks a part as a
 * genuinely inline asset (logo, tracking pixel). An unreferenced Content-ID is
 * not inline — some mailers tag real attachments with one (e.g. maut1 invoices
 * carry the PDF with a Content-ID but no `Content-Disposition`).
 */
export function referencedCids(...bodies: string[]): Set<string> {
  const ids = new Set<string>();
  const re = /cid:([^"'\s)>\]]+)/gi;
  const hay = bodies.join("\n");
  let m: RegExpExecArray | null;
  while ((m = re.exec(hay)) !== null) ids.add(m[1].trim().toLowerCase());
  return ids;
}

/** Walk every nested MIME part of a payload, applying `fn`. */
function walkParts(
  p: gmail_v1.Schema$MessagePart | undefined,
  fn: (p: gmail_v1.Schema$MessagePart) => void,
): void {
  if (!p) return;
  fn(p);
  (p.parts ?? []).forEach((child) => walkParts(child, fn));
}

/**
 * True when a part carries a downloadable file rather than an inline asset
 * (logo / tracking pixel). A real attachment needs a filename + attachmentId.
 *
 * Disposition decides when explicit: `attachment` → keep, `inline` → drop an image, keep any
 * other file (a referenced Content-ID drops either).
 * When the part has no `Content-Disposition` header (common — many mailers omit
 * it), it counts as inline ONLY if its `Content-ID` is actually referenced via
 * `cid:<id>` in the message body (`refCids`). An unreferenced Content-ID — or no
 * Content-ID at all — means a real attachment. This is why maut1 invoice PDFs
 * (Content-ID present, never referenced, no disposition) were previously, and
 * wrongly, dropped.
 *
 * `refCids` defaults to empty for isolated/unit use; callers that have the
 * message body (collectAttachments) pass the real referenced-cid set.
 */
export function isRealAttachment(
  p: gmail_v1.Schema$MessagePart,
  refCids: Set<string> = new Set(),
): boolean {
  if (!p.filename || !p.body?.attachmentId) return false;
  const disposition = partHeader(p, "Content-Disposition")?.trim().toLowerCase();
  if (disposition?.startsWith("attachment")) return true;
  const cid = normalizeCid(partHeader(p, "Content-ID"));
  if (cid && refCids.has(cid)) return false;
  // `inline` drops an image, which a mail shows in its text. A file that is not an image is
  // never shown there, so `inline` on it is the mailer's label and not a fact: a hotel's
  // booking mail carried its PDF as `inline` with an unreferenced Content-ID, and Gmail's own
  // forward of that mail carried the PDF as `attachment` (measured 8 Nov 2026).
  if (disposition?.startsWith("inline")) return !(p.mimeType ?? "").toLowerCase().startsWith("image/");
  // No explicit disposition → inline only if its Content-ID is referenced in the body.
  return true;
}

/** Charset of a part, from the `charset=` parameter of its Content-Type header. */
function partCharset(p: gmail_v1.Schema$MessagePart): string {
  const ct = partHeader(p, "Content-Type");
  const m = ct ? /charset\s*=\s*"?([\w.:-]+)"?/i.exec(ct) : null;
  return m?.[1] ?? "utf-8";
}

/** Decode + concatenate the text/plain and text/html bodies of a message payload. */
export function collectBodies(payload?: gmail_v1.Schema$MessagePart): { text: string; html: string } {
  let text = "";
  let html = "";
  // `body.data` is not reliably in the part's declared charset. Measured 26 Oct 2026:
  // an Outlook part labelled iso-8859-1 came back from format=full as UTF-8, because Gmail
  // had converted it and kept the header. Decoding that by the label double-decodes
  // ("Ã¼" for "ü"). So bytes that are valid UTF-8 and not plain ASCII are read as UTF-8:
  // real ISO-8859-1 / windows-1252 text with any non-ASCII letter is almost never valid
  // UTF-8 (a lone 0xfc is not). Everything else goes by the label, which also keeps 7-bit
  // charsets such as ISO-2022-JP, whose bytes are valid UTF-8 but mean something else.
  const decode = (p: gmail_v1.Schema$MessagePart): string => {
    const d = p.body?.data;
    if (!d) return "";
    const buf = Buffer.from(d, "base64url");
    if (!isAscii(buf) && isUtf8(buf)) return buf.toString("utf8");
    try {
      return decodeCharset(buf, partCharset(p));
    } catch {
      return buf.toString("utf8"); // unknown charset label → best-effort UTF-8
    }
  };
  walkParts(payload, (p) => {
    if (p.mimeType === "text/plain") text += decode(p);
    else if (p.mimeType === "text/html") html += decode(p);
  });
  return { text, html };
}

/** Collect the real (non-inline) attachments of a message. */
export function collectAttachments(m: gmail_v1.Schema$Message): Attachment[] {
  const { text, html } = collectBodies(m.payload ?? undefined);
  const refCids = referencedCids(html, text);
  const out: Attachment[] = [];
  walkParts(m.payload ?? undefined, (p) => {
    if (isRealAttachment(p, refCids)) {
      out.push({
        messageId: m.id!,
        attachmentId: p.body!.attachmentId!,
        filename: p.filename!,
        mimeType: p.mimeType ?? "application/octet-stream",
        size: p.body?.size ?? 0,
      });
    }
  });
  return out;
}

/** Triage signals of one message: its headers plus a flat list of its MIME parts. */
export function messageSignals(m: gmail_v1.Schema$Message | undefined): Signal[] {
  if (!m) return [];
  const parts: { mimeType?: string | null; filename?: string | null }[] = [];
  walkParts(m.payload ?? undefined, (p) => parts.push({ mimeType: p.mimeType, filename: p.filename }));
  return deriveSignals({ headers: m.payload?.headers ?? [], parts });
}

/**
 * The headers `parseMessage` reads — the list a `format=metadata` fetch must ASK for.
 *
 * Without it, `metadata` is at the API's discretion about which headers come back, and a
 * missing `Authentication-Results` would surface as `authentication: { unchecked: true }` —
 * a statement about the MESSAGE ("nobody checked") made from a fact about the REQUEST ("we
 * did not ask"). That is the same confusion `full: false` already avoids by omitting the
 * body and attachment fields instead of reporting them empty, and it nearly archived an
 * invoice as attachment-less once.
 *
 * Keep in step with `parseMessage` and `parseAuthentication`: a header read there and
 * missing here is silently empty on every metadata fetch. A test parses one message both
 * ways and requires the same result, so adding a header without adding it here fails.
 */
export const PARSED_HEADERS = [
  "From",
  "To",
  "Subject",
  "Date",
  "Authentication-Results",
  "Return-Path",
] as const;

/** Parse a raw Gmail message into the flat ParsedMessage shape. */
export function parseMessage(m: gmail_v1.Schema$Message): ParsedMessage {
  const headers = m.payload?.headers ?? [];
  const raw = (n: string) => headers.find((x) => x.name?.toLowerCase() === n.toLowerCase())?.value ?? "";
  const h = (n: string) => decodeRfc2047(raw(n));
  const { text, html } = collectBodies(m.payload ?? undefined);
  const hidden = hiddenTextLength(html);
  return {
    id: m.id!,
    threadId: m.threadId!,
    labelIds: m.labelIds ?? [],
    from: decodeAddressHeader(raw("From")),
    to: h("To"),
    subject: h("Subject"),
    date: h("Date"),
    snippet: m.snippet ?? "",
    authentication: parseAuthentication(headers),
    plaintextBody: text,
    htmlBody: html,
    attachments: collectAttachments(m),
    ...(hidden === undefined ? { htmlTooComplex: true as const } : hidden > 0 ? { hiddenTextChars: hidden } : {}),
  };
}

/** System-label ids and `Label_*` ids pass through modifyLabels unresolved. */
const SYSTEM_LABEL_IDS = new Set([
  "INBOX",
  "UNREAD",
  "STARRED",
  "TRASH",
  "SPAM",
  "IMPORTANT",
  "SENT",
  "DRAFT",
]);

/**
 * The label name a write tool means by `given`. A label of exactly that name wins, so one literally
 * named `&#91;INST]` stays reachable by its name (review MW01-N1); otherwise the turn tokens that
 * listing defanged are restored, since a model passes back the name it was shown (MW01).
 */
function labelNameMeant(given: string, exists: (name: string) => boolean): string {
  return exists(given) ? given : restoreTurnTokens(given);
}

/** True when a string is already a Gmail label *id* (vs. a human-readable name). */
export function looksLikeLabelId(s: string): boolean {
  return SYSTEM_LABEL_IDS.has(s) || s.startsWith("CATEGORY_") || /^Label_/.test(s);
}

/** `category:` query values → their Gmail label id. `primary` is `CATEGORY_PERSONAL`. */
const CATEGORY_IDS: Record<string, string> = {
  primary: "CATEGORY_PERSONAL",
  personal: "CATEGORY_PERSONAL",
  social: "CATEGORY_SOCIAL",
  promotions: "CATEGORY_PROMOTIONS",
  updates: "CATEGORY_UPDATES",
  forums: "CATEGORY_FORUMS",
};

/** A single label predicate to re-verify against a thread's live labels. */
export interface LabelFilter {
  labelId: string;
  /** true = thread must carry this label; false = must NOT carry it. */
  present: boolean;
}

/**
 * Derive label predicates from a Gmail query so search hits can be re-checked
 * against each thread's *live* labels.
 *
 * Why: `threads.list` CAN answer read-state operators from a thread-level copy of
 * that state which lags the mailbox. Measured in a real mailbox (~70k messages): on
 * 15.08.2026 `category:updates is:unread` returned 131 threads through `threads.list`,
 * 114 of which held no unread message at all (87%), and `is:unread -in:inbox` 235 for 99.
 * Re-measured the following night it was 132 for 114 — a message had arrived; both stand,
 * which is why every figure here names its own measurement (`docs/measurements.json`).
 * The predicate is
 * NOT ignored (the same query without it returns 800+) and it is not tied to
 * particular operator combinations — an earlier version of this comment claimed
 * both, on an unmeasured observation.
 *
 * Two limits, both measured rather than assumed. A second mailbox drifted not at all,
 * so it is a property of a mailbox and no server can tell which one it is in without
 * checking. And the SAME query through `users.messages.list` in the SAME mailbox in
 * the same minute returned 19 hits, none stale — the drift sits in the THREAD index,
 * which is exactly what `search()` queries. That is why re-verification belongs here
 * and why the message-level bulk path is a different case (see tools.ts, bulk_modify).
 *
 * Because `search()` already fetches every hit live, we can drop those false positives
 * by comparing the predicates that map 1:1 to a system/category label.
 *
 * Only unambiguous predicates are translated. Anything else (free text,
 * `label:NAME`, `from:`, `newer_than:`, …) yields no filter for that token, and
 * an `OR` / parenthesised / braced / quoted query disables filtering entirely —
 * so the raw index result always passes through unchanged. We only ever ADD
 * precision, never drop a thread the user's boolean logic meant to keep.
 */
export function deriveLabelFilters(query: string): LabelFilter[] {
  // Boolean grouping makes a flat AND post-filter unsafe → don't filter at all.
  // Quotes too: the whitespace tokenizer below would read a literal `is:unread`
  // inside a quoted phrase as a predicate and wrongly drop read hits.
  if (/\bOR\b|["(){}]/.test(query)) return [];

  const filters: LabelFilter[] = [];
  const add = (labelId: string, present: boolean) => filters.push({ labelId, present });

  for (const raw of query.split(/\s+/)) {
    if (!raw) continue;
    const neg = raw.startsWith("-");
    const tok = (neg ? raw.slice(1) : raw).toLowerCase();
    switch (tok) {
      case "is:unread": add("UNREAD", !neg); break;
      case "is:read": add("UNREAD", neg); break;
      case "is:starred": add("STARRED", !neg); break;
      case "is:unstarred": add("STARRED", neg); break;
      case "is:important": add("IMPORTANT", !neg); break;
      case "is:unimportant": add("IMPORTANT", neg); break;
      case "in:inbox": add("INBOX", !neg); break;
      case "in:trash": add("TRASH", !neg); break;
      case "in:spam": add("SPAM", !neg); break;
      default: {
        const cat = /^category:(\w+)$/.exec(tok);
        if (cat && CATEGORY_IDS[cat[1]]) add(CATEGORY_IDS[cat[1]], !neg);
      }
    }
  }
  return filters;
}

/** True when a thread's (union) live labels satisfy every derived predicate. */
export function threadMatchesFilters(labelIds: string[], filters: LabelFilter[]): boolean {
  return filters.every((f) => labelIds.includes(f.labelId) === f.present);
}

/**
 * Does a message's end state carry the requested label change? Both lists are label
 * IDS (already resolved from names), not display names.
 *
 * The check is end-state, not diff: a message that already had the label counts as
 * applied. That is the honest reading of "is it the way the caller asked for it to
 * be" — batchModify itself is idempotent, so no-op and did-something are the same
 * request, and only the end state is observable afterwards.
 */
export function labelChangeApplied(
  labelIds: readonly string[],
  addLabelIds: readonly string[],
  removeLabelIds: readonly string[],
): boolean {
  const have = new Set(labelIds);
  return addLabelIds.every((id) => have.has(id)) && !removeLabelIds.some((id) => have.has(id));
}

/**
 * Split submitted message ids into applied / not applied / unverifiable against the
 * labels read back after a batch. Pure: `endState` maps message id to its live label
 * ids, and an id missing from that map is `unverifiable` — never `notApplied`.
 *
 * That distinction is the whole point. `messages.batchModify` returns `204 No Content`
 * and ignores unknown ids silently, so "we sent 500 ids" and "500 messages changed"
 * are different claims; reporting the first as the second hands an agent a false
 * success, which is worse than an error because it suppresses the retry that would
 * have fixed it.
 */
export function classifyBatchModify(
  submittedIds: readonly string[],
  endState: ReadonlyMap<string, readonly string[]>,
  addLabelIds: readonly string[],
  removeLabelIds: readonly string[],
): VerifiedBatchModify {
  let applied = 0;
  const notApplied: string[] = [];
  const unverifiable: string[] = [];
  for (const id of submittedIds) {
    const labels = endState.get(id);
    if (!labels) unverifiable.push(id);
    else if (labelChangeApplied(labels, addLabelIds, removeLabelIds)) applied++;
    else notApplied.push(id);
  }
  return { applied, notApplied, unverifiable };
}

/**
 * The predicates a query carries that `search` WOULD re-verify — for `bulk_modify`, which acts on
 * the raw index instead.
 *
 * `create_filter`'s applyToExisting sweep acts on the raw index too but deliberately does NOT
 * report this: its query is built by `filterCriteriaToQuery`, whose output always trips a
 * `deriveLabelFilters` bail-out, so the list would be empty for every input it can receive. The
 * reasoning is at the call site in tools.ts and pinned by test/filter-sweep-predicates.test.ts.
 *
 * Those tools cannot afford re-verification: it costs one fetch per hit, and a bulk op is sized in
 * thousands. That trade was always documented as a caveat; the 15.08.2026 measurement turned it into
 * a number. In a drifting mailbox `category:updates is:unread` matches 131 threads of which 17 are
 * genuinely unread — a bulk archive over that query would move 114 threads the caller had already
 * read and never meant to touch. So the caveat is no longer only in prose: the result names the
 * predicates that were taken on the index's word, and a `dryRun` shows the same list, because a
 * rehearsal that reports the same unverified count would otherwise read as confirmation.
 *
 * Formatted as `+LABEL` / `-LABEL` (must be present / must be absent) — the label ids, since that is
 * what a caller can check a thread against.
 */
export function unverifiedPredicates(query: string): string[] {
  return deriveLabelFilters(query).map((f) => `${f.present ? "+" : "-"}${f.labelId}`);
}

/**
 * Upper bound on candidate threads scanned when re-verifying labels.
 *
 * It is a budget, not an expectation: each candidate costs a `threads.get`. What the 15.08.2026
 * measurement added is how thin the yield can be — at an 87% false-positive rate, a 100-candidate
 * window holds roughly 13 true matches, so a caller asking for 25 gets a SHORT page while more
 * genuinely match. That is why the page token still comes back and why the tool description says a
 * short page is not an exhausted result set. Raising this would trade latency and quota for the same
 * information the caller can already page for.
 */
const FILTER_SCAN_CAP = 100;

/** Max concurrent threads.get calls while resolving search candidates. */
const GET_CONCURRENCY = 8;

/**
 * Headers a follow-up decision reads: who, to whom, about what, and the ones the
 * `newsletter` and `automated` signals are derived from.
 */
const TAIL_HEADERS = [
  "From",
  "To",
  "Cc",
  "Subject",
  "List-Id",
  "List-Unsubscribe",
  "Precedence",
  "Auto-Submitted",
  "X-Auto-Response-Suppress",
  "Reply-To",
] as const;

export interface SearchResult {
  threads: ThreadSummary[];
  /** Present when more results exist — pass back to `search` to fetch the next page. */
  nextPageToken?: string;
}

/** Thin wrapper over the native Gmail API. Every call is live — no cache. */
/** The mailbox address per auth client, see `Gmail.ownAddress`. Weak: a dropped client takes its entry with it. */
const ADDRESS_CACHE = new WeakMap<object, Promise<string | null>>();

export class Gmail {
  private api: gmail_v1.Gmail;

  /**
   * Pass an OAuth2 client (normal runtime) or a ready-made gmail_v1.Gmail
   * (tests / injection). The auth-client signature stays backward compatible.
   */
  constructor(authOrApi: OAuth2Client | gmail_v1.Gmail) {
    this.api = isGmailApi(authOrApi)
      ? authOrApi
      : gmailApi({ version: "v1", auth: authOrApi });
    this.identity = authOrApi;
    // An API that is not Gmail (an IMAP mailbox behind src/imap/mailbox.ts) says so: a link into
    // Gmail's web interface would open some other mailbox, or none.
    this.webLinks = (authOrApi as { mailwardenWebLinks?: boolean }).mailwardenWebLinks !== false;
  }

  /** Whether `webLink` may be offered: only for a mailbox that Gmail's web interface shows. */
  private readonly webLinks: boolean;

  /** What the mailbox address is cached under: the auth client, which outlives this wrapper. */
  private readonly identity: object;

  /**
   * The mailbox's own address, for web links: one `getProfile` per auth client and process, not
   * per call (a `Gmail` is built per tool call around the one cached client). Never throws — a link
   * is a convenience, and a search must not fail over it; a failed read is not cached, so the next
   * call tries again.
   */
  private async ownAddress(): Promise<string | null> {
    let pending = ADDRESS_CACHE.get(this.identity);
    if (!pending) {
      pending = this.getProfile().then(
        (p) => p.emailAddress || null,
        () => null,
      );
      ADDRESS_CACHE.set(this.identity, pending);
    }
    const address = await pending;
    if (address === null) ADDRESS_CACHE.delete(this.identity);
    return address;
  }

  /** Every API call goes through here: 429/5xx are retried with backoff (see `withBackoff`). */
  private async req<T>(fn: () => Promise<T>, opts: { onlyIfUnsent?: boolean } = {}): Promise<T> {
    try {
      return await withBackoff(fn, opts);
    } catch (err) {
      // Turn a dead/revoked refresh token into an actionable message instead of
      // a cryptic OAuth error on the first Gmail call.
      if (isInvalidGrant(err)) {
        throw new ToolError(
          "needs_reauth",
          "mailwarden's saved authorization has expired or been revoked. Run `mailwarden --auth` to re-authorize.",
        );
      }
      // A token authorized before the settings scope was added can't manage
      // filters — tell the user exactly which scope is missing and how to fix it,
      // rather than surfacing a raw 403 "insufficient authentication scopes".
      if (isInsufficientScope(err)) {
        throw new ToolError(
          "insufficient_scope",
          "mailwarden's saved authorization is missing a Gmail scope this operation needs. " +
            "Filter management (list_filters/preview_filter/create_filter/delete_filter) needs 'gmail.settings.basic'; " +
            "a change to mail (label/archive/trash/snooze/sweep) needs 'gmail.messages.modify' (or 'gmail.modify'), and creating a label 'gmail.labels', which a read-only grant lacks; " +
            "saving a draft needs 'gmail.modify'. " +
            "Re-run `mailwarden --auth` with the tiers you need enabled (MAILWARDEN_TOOLS), then retry.",
        );
      }
      throw err;
    }
  }

  async search(query: string, maxResults = 25, pageToken?: string): Promise<SearchResult> {
    // Re-verify read-state/category predicates against live labels (the index's
    // read-state lags the mailbox). When filtering, the index may return false
    // positives, so scan a full page of candidates and stop once enough genuinely
    // match — keeping `maxResults` meaningful instead of silently short.
    const filters = deriveLabelFilters(query);
    const scanCap = filters.length ? FILTER_SCAN_CAP : maxResults;

    // A single list page may return fewer threads than requested even when more
    // exist — follow pageTokens until the scan cap is reached or pages run out.
    const candidates: gmail_v1.Schema$Thread[] = [];
    let nextToken: string | undefined = pageToken;
    do {
      const token = nextToken;
      const list = await this.req(() =>
        this.api.users.threads.list({
          userId: "me",
          q: query,
          maxResults: scanCap - candidates.length,
          ...(token ? { pageToken: token } : {}),
        }),
      );
      candidates.push(...(list.data.threads ?? []));
      nextToken = list.data.nextPageToken ?? undefined;
    } while (nextToken && candidates.length < scanCap);

    // 'full' (not 'metadata') so the MIME parts are present — otherwise attachment
    // detection always returns false (metadata format omits payload.parts). The
    // gets run in small parallel chunks; the early break past maxResults can
    // overshoot by at most one chunk.
    const out: ThreadSummary[] = [];
    for (let i = 0; i < candidates.length && out.length < maxResults; i += GET_CONCURRENCY) {
      const chunk = candidates.slice(i, i + GET_CONCURRENCY);
      // A single hit that vanished between the list and this get (deleted/moved —
      // e.g. by another client or an auto-trashing filter) must not sink the whole
      // search: the list call already proved auth works, so a per-thread failure is
      // local. Swallow it and drop that one candidate. (`threads.list` above is NOT
      // wrapped this way, so a systemic auth/network failure still surfaces.)
      const settled = await Promise.allSettled(
        chunk.map((t) =>
          this.req(() => this.api.users.threads.get({ userId: "me", id: t.id!, format: "full" })),
        ),
      );
      // A quota failure is the exception to "local": it hits every candidate alike, and each
      // one has already waited out the quota once inside req(). Swallowing it would repeat that
      // wait once per chunk and then return a list shortened by the quota rather than by the
      // query — which reads exactly like "nothing else matches". Fail the search instead, after
      // one wait, as `rate_limited`. allSettled rather than all, so no fetch of this chunk is
      // still retrying in the background when the error leaves.
      const throttled = settled.find((s) => s.status === "rejected" && isThrottled(s.reason));
      if (throttled) throw (throttled as PromiseRejectedResult).reason;
      const metas = settled.map((s) => (s.status === "fulfilled" ? s.value : null));
      for (let j = 0; j < chunk.length && out.length < maxResults; j++) {
        const meta = metas[j];
        if (!meta) continue; // thread vanished or errored after retries — skip it
        const t = chunk[j];
        const msgs = meta.data.messages ?? [];
        const labelIds = [...new Set(msgs.flatMap((m) => m.labelIds ?? []))];
        if (!threadMatchesFilters(labelIds, filters)) continue; // drop index false positives
        const headers = msgs[0]?.payload?.headers ?? [];
        const raw = (n: string) => headers.find((x) => x.name?.toLowerCase() === n.toLowerCase())?.value ?? "";
        const h = (n: string) => decodeRfc2047(raw(n));
        const last = msgs[msgs.length - 1];
        const lastRaw = (n: string) =>
          last?.payload?.headers?.find((x) => x.name?.toLowerCase() === n.toLowerCase())?.value ?? "";
        const lastDate = lastRaw("Date");
        out.push({
          threadId: t.id!,
          messageCount: msgs.length,
          from: decodeAddressHeader(raw("From")),
          subject: h("Subject"),
          date: h("Date"),
          lastMessageId: last?.id ?? "",
          lastMessageDate: decodeRfc2047(lastDate),
          lastMessageFrom: decodeAddressHeader(lastRaw("From")),
          lastMessageSent: (last?.labelIds ?? []).includes("SENT"),
          unread: labelIds.includes("UNREAD"),
          labelIds,
          // Gmail's thread snippet is the last message's; a list without one (the IMAP adapter
          // gives none it has not read) falls back to the same message.
          snippet: t.snippet ?? msgs.at(-1)?.snippet ?? "",
          ...summarizeAttachments(msgs.flatMap((m) => collectAttachments(m))),
          signals: messageSignals(msgs[0]),
        });
      }
    }
    if (out.length && this.webLinks) {
      const address = await this.ownAddress();
      for (const t of out) {
        const webLink = gmailWebLink(t.threadId, address);
        if (webLink) t.webLink = webLink;
      }
    }
    // The token resumes AFTER the last list page fetched. Exact for unfiltered
    // queries (scanCap == maxResults, every candidate is consumed). With active
    // filters the scan window (FILTER_SCAN_CAP) may hold more true matches than
    // maxResults — resuming then skips those between-window threads. Documented
    // approximation; narrow the query or raise maxResults for exhaustive sweeps.
    return { threads: out, ...(nextToken ? { nextPageToken: nextToken } : {}) };
  }

  /**
   * All thread ids currently carrying a label. Filters via the exact `labelIds`
   * parameter — not the search index, which can lag behind recent label changes —
   * and needs only cheap list pages, no per-thread fetch.
   */
  /**
   * Candidate threads for `follow_ups`, each with every message's labels, sender, recipients,
   * internal date and header signals — what deciding "who wrote last" needs, and no body.
   *
   * `format=metadata` with the headers named, as `getThread(…, false)` does, so a header
   * cannot be missing because it was not asked for. The calendar signal needs MIME parts,
   * which this format omits; it plays no part in the follow-up decision.
   *
   * Returns `hasMore` when the listing had further pages. A thread that vanished between
   * list and get is skipped; a quota refusal fails the call, as in `search`, because a list
   * shortened by the quota reads exactly like a list with nothing more to show.
   */
  async listThreadTails(query: string, max: number): Promise<{ threads: ThreadTail[]; hasMore: boolean }> {
    const ids: string[] = [];
    let token: string | undefined;
    do {
      const pageToken = token;
      const list = await this.req(() =>
        this.api.users.threads.list({
          userId: "me",
          q: query,
          maxResults: max - ids.length,
          ...(pageToken ? { pageToken } : {}),
        }),
      );
      ids.push(...(list.data.threads ?? []).map((t) => t.id!));
      token = list.data.nextPageToken ?? undefined;
    } while (token && ids.length < max);

    const threads: ThreadTail[] = [];
    for (let i = 0; i < ids.length; i += GET_CONCURRENCY) {
      const chunk = ids.slice(i, i + GET_CONCURRENCY);
      const settled = await Promise.allSettled(
        chunk.map((id) =>
          this.req(() =>
            this.api.users.threads.get({
              userId: "me",
              id,
              format: "metadata",
              metadataHeaders: [...TAIL_HEADERS],
            }),
          ),
        ),
      );
      const throttled = settled.find((s) => s.status === "rejected" && isThrottled(s.reason));
      if (throttled) throw (throttled as PromiseRejectedResult).reason;
      for (const [j, s] of settled.entries()) {
        if (s.status !== "fulfilled") continue;
        const msgs = s.value.data.messages ?? [];
        const header = (m: gmail_v1.Schema$Message, n: string) =>
          m.payload?.headers?.find((x) => x.name?.toLowerCase() === n.toLowerCase())?.value ?? "";
        threads.push({
          threadId: chunk[j],
          subject: msgs[0] ? decodeRfc2047(header(msgs[0], "Subject")) : "",
          messages: msgs.map((m) => {
            const ms = Number(m.internalDate);
            return {
              labelIds: m.labelIds ?? [],
              from: decodeAddressHeader(header(m, "From")),
              // The whole address list, not the first mailbox: deciding "a note to myself"
              // needs every recipient, and the result names who the mail went to.
              to: decodeRfc2047(header(m, "To")),
              cc: decodeRfc2047(header(m, "Cc")),
              ...(Number.isFinite(ms) && ms > 0 ? { dateMs: ms } : {}),
              signals: messageSignals(m),
            };
          }),
        });
      }
    }
    return { threads, hasMore: token !== undefined };
  }

  async listThreadIdsByLabel(labelId: string): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const token = pageToken;
      const res = await this.req(() =>
        this.api.users.threads.list({
          userId: "me",
          labelIds: [labelId],
          maxResults: 100,
          ...(token ? { pageToken: token } : {}),
        }),
      );
      for (const t of res.data.threads ?? []) ids.push(t.id!);
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    return ids;
  }

  /** Subject of a thread's first message, via a metadata-only fetch. */
  async getThreadSubject(threadId: string): Promise<string> {
    const res = await this.req(() =>
      this.api.users.threads.get({
        userId: "me",
        id: threadId,
        format: "metadata",
        metadataHeaders: ["Subject"],
      }),
    );
    const headers = res.data.messages?.[0]?.payload?.headers ?? [];
    return decodeRfc2047(headers.find((h) => h.name?.toLowerCase() === "subject")?.value ?? "");
  }

  /**
   * The List-Unsubscribe headers of a thread's most recent message that actually
   * carries one, via a metadata-only fetch. Newest-first because opt-out endpoints
   * are per-mailing and older ones may already be dead — but skipping messages
   * without the header matters: a reply you sent sits at the end of the thread and
   * advertises nothing, which would otherwise read as "this list has no opt-out".
   * With no such message anywhere, the newest one is used so From/Subject still
   * describe the thread.
   */
  async getUnsubscribeHeaders(threadId: string): Promise<UnsubscribeHeaders> {
    const res = await this.req(() =>
      this.api.users.threads.get({
        userId: "me",
        id: threadId,
        format: "metadata",
        metadataHeaders: ["List-Unsubscribe", "List-Unsubscribe-Post", "From", "Subject"],
      }),
    );
    const messages = res.data.messages ?? [];
    if (!messages.length) throw new Error(`Thread ${threadId} has no messages.`);
    const headerOf = (m: gmail_v1.Schema$Message, n: string) =>
      m.payload?.headers?.find((h) => h.name?.toLowerCase() === n.toLowerCase())?.value ?? "";
    // Newest first, preferring one that advertises an opt-out at all.
    const last =
      [...messages].reverse().find((m) => headerOf(m, "List-Unsubscribe").trim() !== "") ??
      messages[messages.length - 1];
    // Raw for the two List-* headers: they carry URIs, not RFC 2047 encoded words.
    const raw = (n: string) => headerOf(last, n);
    return {
      messageId: last.id!,
      from: decodeAddressHeader(raw("From")),
      subject: decodeRfc2047(raw("Subject")),
      listUnsubscribe: raw("List-Unsubscribe"),
      listUnsubscribePost: raw("List-Unsubscribe-Post"),
    };
  }

  /**
   * A thread's messages. `full` fetches bodies and attachment metadata; `full: false`
   * uses Gmail's `metadata` format, which carries headers and labels but no payload
   * parts at all.
   *
   * That difference is why the metadata answer OMITS `plaintextBody`, `htmlBody` and
   * `attachments` instead of returning `""` / `[]`: those values were never fetched,
   * and an empty attachment list is indistinguishable from a message that genuinely
   * has none. A caller acting on "no attachments" would be acting on a value nobody
   * measured — reported 2026-08-26 after an invoice with a 203 KB PDF came back as
   * `attachments: []` and was nearly archived as attachment-less.
   */
  /**
   * The decoded bodies of one message in a thread.
   *
   * A `full` thread fetch is the only way to reach a body: `messages.get` is not on the egress
   * allowlist, because everything else here reads threads. That makes this the expensive call in
   * the unsubscribe path, which is why its one caller reaches for it only when the cheap
   * metadata fetch found no opt-out header at all.
   */
  async getMessageBodies(
    threadId: string,
    messageId: string,
  ): Promise<{ text: string; html: string }> {
    const res = await this.req(() =>
      this.api.users.threads.get({ userId: "me", id: threadId, format: "full" }),
    );
    const message = (res.data.messages ?? []).find((m) => m.id === messageId);
    return collectBodies(message?.payload ?? undefined);
  }

  async getThread(threadId: string, options: boolean | GetThreadOptions = true): Promise<GetThreadResult> {
    const opts: GetThreadOptions = typeof options === "boolean" ? { full: options } : options;
    checkThreadOptions(opts);
    const full = opts.full ?? true;
    const bodies: BodyMode = opts.bodies ?? "full";
    const parsed = await this.fetchThread(threadId, full);
    // Selection happens here, after the fetch: Gmail hands over the whole thread whatever is
    // asked, so `lastN` changes the size of the answer, never the cost of the call.
    const { messages, omitted } = selectMessages(parsed, opts);
    const webLink = this.webLinks ? gmailWebLink(threadId, await this.ownAddress()) : undefined;
    const counts = { threadId, messageCount: parsed.length, omittedMessages: omitted, ...(webLink ? { webLink } : {}) };
    if (!full) {
      return {
        ...counts,
        metadataOnly: true,
        messages: messages.map(({ plaintextBody, htmlBody, attachments, ...header }) => header),
      };
    }
    // Links are read from the HTML before trimming takes it away; added only when asked for,
    // because a newsletter's list is long (tracking URLs), and the answer is the reader's context.
    const withLinks = <T extends object>(trimmed: T, m: ParsedMessage): T & LinkFields => {
      if (opts.links !== true) return trimmed;
      // The first parse already gave up: not again (it says htmlTooComplex).
      if (m.htmlTooComplex) return { ...trimmed, links: [] };
      const { links, omitted } = linksOf(m.htmlBody);
      return { ...trimmed, links, ...(omitted > 0 ? { linksOmitted: omitted } : {}) };
    };
    if (bodies === "full") return { ...counts, messages: messages.map((m) => withLinks(m, m)) };
    return { ...counts, bodies, messages: messages.map((m) => withLinks(trimBodies(m, bodies), m)) };
  }

  /** The parsed messages of a thread, oldest first, in the format `full` selects. */
  private async fetchThread(threadId: string, full: boolean): Promise<ParsedMessage[]> {
    const res = await this.req(() =>
      this.api.users.threads.get({
        userId: "me",
        id: threadId,
        format: full ? "full" : "metadata",
        // Named explicitly so a metadata fetch cannot come back missing a header the
        // parse then reports as an absence — see PARSED_HEADERS.
        ...(full ? {} : { metadataHeaders: [...PARSED_HEADERS] }),
      }),
    );
    return (res.data.messages ?? []).map((m) => parseMessage(m));
  }

  /**
   * Add/remove labels on a thread. Accepts label *ids* (INBOX, Label_7, …) or
   * human-readable *names* ("ToDo", "MCP/Snoozed"). Names are resolved to ids via
   * listLabels(); an unknown name in `add` is created (ensureLabel), an unknown
   * name in `remove` is skipped. listLabels() is only fetched when a non-id
   * string is present.
   */
  async modifyLabels(threadId: string, add: string[] = [], remove: string[] = []): Promise<void> {
    const { addLabelIds, removeLabelIds } = await this.resolveLabelIds(add, remove);
    await this.modifyThreadLabelIds(threadId, addLabelIds, removeLabelIds);
  }

  /** One thread, label IDS already resolved — the step `modifyThreads` repeats per thread. */
  async modifyThreadLabelIds(threadId: string, addLabelIds: string[], removeLabelIds: string[]): Promise<void> {
    // With the change journal on, the labels are read first: the inverse needs the state before.
    const rec = recorder();
    const before = rec ? await this.readLabelsBack([threadId]) : undefined;
    await this.req(() =>
      this.api.users.threads.modify({
        userId: "me",
        id: threadId,
        requestBody: { addLabelIds, removeLabelIds },
      }),
    );
    if (rec && before) {
      if (before.size === 0) rec.notRecorded.push(`thread ${threadId}: its labels could not be read before the change`);
      else this.recordLabels(rec, [...before.keys()].map((id) => ({ id, threadId })), addLabelIds, removeLabelIds, before);
    }
  }

  /** Put the inverse of a label change into the journal entry of the running tool call. */
  private recordLabels(
    rec: NonNullable<ReturnType<typeof recorder>>,
    refs: MessageRef[],
    addLabelIds: string[],
    removeLabelIds: string[],
    before: Map<string, string[]>,
  ): void {
    const plan = buildUndo(refs, addLabelIds, removeLabelIds, before);
    for (const step of plan.steps) rec.ops.push({ kind: "labels", ...step });
    if (plan.unknown.length > 0) {
      rec.notRecorded.push(`${plan.unknown.length} message(s) whose labels could not be read before the change`);
    }
  }

  /**
   * Which of `names` a modify call's `add` would have to CREATE — label names (not ids)
   * that don't exist yet, case-insensitively, as resolveLabelIds decides it. Read-only:
   * this is the dry-run counterpart of the auto-create, so a rehearsal can say "would
   * create label X" without creating it. Order and duplicates as given.
   */
  async unknownLabelNames(given: string[]): Promise<string[]> {
    if (given.every(looksLikeLabelId)) return [];
    const existing = new Set((await this.listLabels()).map((l) => l.name.toLowerCase()));
    const candidates = given
      .filter((s) => !looksLikeLabelId(s))
      .map((s) => labelNameMeant(s, (n) => existing.has(n.toLowerCase())));
    return candidates.filter((s) => !existing.has(s.toLowerCase()));
  }

  /** Resolve label ids/names for modify calls (names created in `add`, skipped in `remove`). */
  async resolveLabelIds(
    addGiven: string[],
    removeGiven: string[],
  ): Promise<{ addLabelIds: string[]; removeLabelIds: string[] }> {
    const needsLookup = [...addGiven, ...removeGiven].some((s) => !looksLikeLabelId(s));
    // Keyed lowercase: Gmail label names are unique case-insensitively, and a
    // case-sensitive miss would send `add` into ensureLabel, whose create the
    // API then rejects as a name conflict.
    const byName = new Map<string, string>();
    if (needsLookup) {
      for (const l of await this.listLabels()) byName.set(l.name.toLowerCase(), l.id);
    }
    // A name as the model was shown it: `[INST]` is listed as `&#91;INST]` (MW01).
    const meant = (s: string) => labelNameMeant(s, (n) => byName.has(n.toLowerCase()));
    const add = addGiven.map(meant);
    const remove = removeGiven.map(meant);

    // The draft mark is what lets update_draft overwrite a draft, so no label tool may set it:
    // a prompt-injected "label that draft MCP/Composed" would otherwise hand a draft the user wrote
    // to the next update. Both names, the current and the one honoured from before 0.31.0; by name
    // here, by id below, once the ids are known.
    if (add.some((s) => DRAFT_MARKS.includes(s.trim().toLowerCase()))) throw reservedMark();
    if (!needsLookup && add.some((s) => /^Label_/.test(s))) {
      for (const l of await this.listLabels()) byName.set(l.name.toLowerCase(), l.id);
    }
    for (const key of DRAFT_MARKS) {
      const markId = byName.get(key);
      if (markId && add.includes(markId)) throw reservedMark();
    }

    const addLabelIds: string[] = [];
    for (const s of add) {
      if (looksLikeLabelId(s)) addLabelIds.push(s);
      else addLabelIds.push(byName.get(s.toLowerCase()) ?? (await this.ensureLabel(s)));
    }

    const removeLabelIds: string[] = [];
    for (const s of remove) {
      if (looksLikeLabelId(s)) removeLabelIds.push(s);
      else {
        const id = byName.get(s.toLowerCase());
        if (id) removeLabelIds.push(id); // unknown name → nothing to remove, skip
      }
    }
    return { addLabelIds, removeLabelIds };
  }

  /**
   * Message refs matching a query and/or label filter, paginated up to `max`.
   * Cheap: one list page covers up to 500 messages, no per-message fetch.
   */
  async listMessageRefs(
    opts: { query?: string; labelIds?: string[]; max?: number } = {},
  ): Promise<MessageRef[]> {
    const max = opts.max ?? 1000;
    const refs: MessageRef[] = [];
    let pageToken: string | undefined;
    do {
      const token = pageToken;
      const res = await this.req(() =>
        this.api.users.messages.list({
          userId: "me",
          ...(opts.query ? { q: opts.query } : {}),
          ...(opts.labelIds?.length ? { labelIds: opts.labelIds } : {}),
          maxResults: Math.min(500, max - refs.length),
          ...(token ? { pageToken: token } : {}),
        }),
      );
      for (const m of res.data.messages ?? []) refs.push({ id: m.id!, threadId: m.threadId! });
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken && refs.length < max);
    return refs;
  }

  /**
   * Ask Gmail the same question a second way, through its label filter instead of its query
   * parser, and report where the two answers disagree.
   *
   * **What this is for.** `search` re-verifies its hits by fetching each one's live labels, which
   * `bulk_modify` cannot afford: one fetch per hit, over a set sized in thousands. This costs one
   * extra `messages.list` per predicate instead — flat in the number of predicates, independent
   * of how many messages match. `labelIds` is Gmail's structured filter and `q` is its query
   * parser, so `q: "… is:unread"` and `labelIds: ["UNREAD"]` are two routes to the same claim.
   * Where they disagree, one of them is wrong about the mailbox and the message is left alone.
   *
   * **What this is NOT.** Agreement proves nothing. Both routes read Gmail's index, and an index
   * that is stale can be stale consistently; only fetching the message settles it. So this can
   * find contradictions and can never confirm correctness, and `unverifiedPredicates` keeps
   * saying what it always said — those conditions still rest on the index, cross-checked or not.
   * Whether the two routes ever diverge at all is unmeasured: `scripts/probe-crosscheck.mjs`
   * measures it in a real mailbox, and until someone runs it there, this is a cheap safety net of
   * unknown yield rather than a demonstrated one.
   *
   * **Why a capped match set is refused rather than checked.** Every cross-check list is a subset
   * of the match set (it is the same query plus a label), so as long as the match set came back
   * short of `max` it is complete and so is the comparison. Once the match set is capped, a
   * message can be absent from a page rather than absent from the label — and reporting that as a
   * contradiction would drop mail on an artefact of pagination. Capped therefore means not
   * checked, and says so.
   */
  async crossCheckPredicates(
    query: string,
    refs: MessageRef[],
    max: number,
  ): Promise<CrossCheckResult> {
    const filters = deriveLabelFilters(query);
    const predicates = filters.map((f) => `${f.present ? "+" : "-"}${f.labelId}`);
    if (filters.length === 0) return { kept: refs, dropped: [], checked: [], capped: false };
    if (refs.length >= max) {
      return { kept: refs, dropped: [], checked: [], capped: true, skipped: predicates };
    }

    const dropped: CrossCheckResult["dropped"] = [];
    const out = new Set<string>();
    for (const [i, f] of filters.entries()) {
      const withLabel = new Set(
        (await this.listMessageRefs({ query, labelIds: [f.labelId], max })).map((r) => r.id),
      );
      for (const ref of refs) {
        // Present: the label route must also return it. Absent: it must not.
        if (withLabel.has(ref.id) === f.present) continue;
        if (out.has(ref.id)) continue; // already dropped by an earlier predicate
        out.add(ref.id);
        dropped.push({ id: ref.id, threadId: ref.threadId, predicate: predicates[i] });
      }
    }
    return {
      kept: refs.filter((r) => !out.has(r.id)),
      dropped,
      checked: predicates,
      capped: false,
    };
  }

  /** Max ids per messages.batchModify request (Gmail API limit). */
  static readonly BATCH_MODIFY_CHUNK = 1000;

  /**
   * Batch label changes via `messages.batchModify` — one request per 1000
   * messages instead of one modify per thread. A failed chunk is reported in
   * `failed` and does NOT abort the remaining chunks (partial success).
   *
   * A chunk that returns without throwing proves the REQUEST was accepted, not
   * that any label moved: `batchModify` answers `204 No Content` and drops ids it
   * does not recognise without a word. The counts below therefore say "submitted",
   * and `opts.verify` is what turns a claim into a measurement.
   */
  async batchModifyMessages(
    refs: MessageRef[],
    add: string[] = [],
    remove: string[] = [],
    opts: {
      verify?: boolean;
      /** Read every affected thread's labels before writing and return the exact inverse. */
      undo?: boolean;
      /**
       * Threads to read back for `verify`, when `refs` carry no thread ids — as when an undo
       * plan is replayed, which names its threads per step rather than per message. The change
       * journal reads the same threads before the write, with or without `verify`.
       */
      verifyThreads?: string[];
      /**
       * When the call stops: a write chunk not yet started is reported in `failed` as not
       * attempted, the read-back of `verify` stops and leaves the rest `unverifiable`, and an
       * undo whose prior state was not read in time writes nothing.
       */
      until?: Deadline;
    } = {},
  ): Promise<BatchModifyResult> {
    // Read BEFORE the first write — and before resolving labels, which creates any unknown
    // name in `add`: an undo that cannot be built must leave the mailbox exactly as it was,
    // labels included. Live labels, not the index — this is the state being restored.
    const beforeRead = opts.undo
      ? await this.readLabelsUntil([...new Set(refs.map((r) => r.threadId))], opts.until)
      : undefined;
    if (beforeRead && beforeRead.notReadInTime > 0) {
      throw new ToolError(
        "upstream_unavailable",
        `An undo was requested, and this call's time budget (${opts.until!.budgetMs / 1000} s, MAILWARDEN_CALL_BUDGET) ran out before the labels of ${beforeRead.notReadInTime} threads were read, so nothing was written. Lower maxMessages, or run without undo.`,
      );
    }
    const before = beforeRead?.labels;
    // Out of time before the first write (a long listing or cross-check before this call): write
    // nothing, and spend no more time on the journal's read or on creating a label nothing gets.
    if (passed(opts.until)) {
      const failed: BatchModifyResult["failed"] = [];
      for (let i = 0; i < refs.length; i += Gmail.BATCH_MODIFY_CHUNK) {
        failed.push({ messageIds: refs.slice(i, i + Gmail.BATCH_MODIFY_CHUNK).map((r) => r.id), error: notAttemptedInTime(opts.until!) });
      }
      return { submittedMessages: 0, submittedThreads: [], failed };
    }
    // An undo was asked for, so a change without one is not what the caller wanted: if any
    // message's prior state could not be read (out of quota, thread gone), write nothing.
    const unread = before ? refs.filter((r) => !before.has(r.id)).length : 0;
    if (unread > 0) {
      throw new ToolError(
        "upstream_unavailable",
        `An undo was requested, and the labels of ${unread} of ${refs.length} messages could not be read before the change, so nothing was written. Retry in a minute, or run without undo.`,
      );
    }
    // The change journal needs the same prior state. A change too large to read first is recorded
    // as not undoable rather than slowed down: 500 messages, the size of an undo plan.
    const rec = recorder();
    const threadOf = new Map<string, string>();
    let journalBefore: Map<string, string[]> | undefined;
    if (rec && refs.length > UNDO_LIMIT) {
      rec.notRecorded.push(`${refs.length} messages changed at once, more than the journal records per change (${UNDO_LIMIT})`);
    } else if (rec) {
      const threads = new Set([...refs.map((r) => r.threadId), ...(opts.verifyThreads ?? [])].filter((t) => t !== ""));
      journalBefore = before ?? (await this.readLabelsBack([...threads], threadOf));
    }
    const { addLabelIds, removeLabelIds } = await this.resolveLabelIds(add, remove);
    const submittedThreads = new Set<string>();
    const submittedIds: string[] = [];
    const failed: BatchModifyResult["failed"] = [];
    for (let i = 0; i < refs.length; i += Gmail.BATCH_MODIFY_CHUNK) {
      const chunk = refs.slice(i, i + Gmail.BATCH_MODIFY_CHUNK);
      if (passed(opts.until)) {
        failed.push({ messageIds: chunk.map((r) => r.id), error: notAttemptedInTime(opts.until!) });
        continue;
      }
      try {
        await this.req(() =>
          this.api.users.messages.batchModify({
            userId: "me",
            requestBody: { ids: chunk.map((r) => r.id), addLabelIds, removeLabelIds },
          }),
        );
        for (const r of chunk) {
          submittedIds.push(r.id);
          submittedThreads.add(r.threadId);
        }
      } catch (err) {
        failed.push({
          messageIds: chunk.map((r) => r.id),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const result: BatchModifyResult = {
      submittedMessages: submittedIds.length,
      submittedThreads: [...submittedThreads],
      failed,
    };
    if (opts.verify && submittedIds.length > 0) {
      const read = await this.readLabelsUntil(opts.verifyThreads ?? [...submittedThreads], opts.until);
      result.verified = {
        ...classifyBatchModify(submittedIds, read.labels, addLabelIds, removeLabelIds),
        ...(read.notReadInTime > 0 ? { notReadInTime: read.notReadInTime } : {}),
      };
    }
    if (rec && journalBefore) {
      const submitted = new Set(submittedIds);
      this.recordLabels(
        rec,
        refs.filter((r) => submitted.has(r.id)).map((r) => ({ id: r.id, threadId: r.threadId || threadOf.get(r.id) || "" })),
        addLabelIds,
        removeLabelIds,
        journalBefore,
      );
    }
    if (before) {
      const submitted = new Set(submittedIds);
      result.undo = buildUndo(
        refs.filter((r) => submitted.has(r.id)),
        addLabelIds,
        removeLabelIds,
        before,
      );
    }
    return result;
  }

  /** Every message's live labels in these threads — see `readLabelsBack`. */
  async readLabels(threadIds: string[], threadOf?: Map<string, string>): Promise<Map<string, string[]>> {
    return this.readLabelsBack(threadIds, threadOf);
  }

  /** As `readLabels`, stopping at `until`: the threads left unread for time are counted. */
  async readLabelsUntil(
    threadIds: string[],
    until: Deadline | undefined,
    threadOf?: Map<string, string>,
  ): Promise<{ labels: Map<string, string[]>; notReadInTime: number }> {
    let notReadInTime = 0;
    const labels = await this.readLabelsBack(threadIds, threadOf, until, (left) => (notReadInTime = left));
    return { labels, notReadInTime };
  }

  /**
   * Read every message's labels back for the given threads, as `messageId -> labelIds`.
   *
   * `threads.get` with format `minimal` answers for ALL messages of a thread in one
   * request, so verifying a query-driven bulk change costs one read per THREAD, not
   * one per message. It also stays inside what the egress guard already allows
   * (`GET /threads/{id}`) — `GET /messages/{id}` is deliberately not on that list,
   * and adding an endpoint just to verify would widen the allow list for a read we
   * can already make.
   *
   * A thread that cannot be re-read is simply absent from the map, which lands its
   * messages in `unverifiable`: not knowing an outcome and knowing a bad one are
   * different answers, and only one of them justifies a retry.
   */
  private async readLabelsBack(
    threadIds: string[],
    threadOf?: Map<string, string>,
    until?: Deadline,
    outOfTime?: (left: number) => void,
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (let i = 0; i < threadIds.length; i += GET_CONCURRENCY) {
      // Out of time: the threads not read land in `unverifiable`, and the count says why.
      if (passed(until)) {
        outOfTime?.(threadIds.length - i);
        break;
      }
      const chunk = threadIds.slice(i, i + GET_CONCURRENCY);
      const settled = await Promise.allSettled(
        chunk.map((id) =>
          this.req(() => this.api.users.threads.get({ userId: "me", id, format: "minimal" })),
        ),
      );
      for (const s of settled) {
        if (s.status !== "fulfilled") continue;
        for (const m of s.value.data.messages ?? []) {
          if (!m.id) continue;
          out.set(m.id, m.labelIds ?? []);
          if (threadOf && m.threadId) threadOf.set(m.id, m.threadId);
        }
      }
      // Out of quota: stop reading rather than wait once more per chunk. The write has already
      // happened, so failing the call would hide it; the threads not read back land in
      // `unverifiable` — not known, worth a second look — which is the honest answer.
      if (settled.some((s) => s.status === "rejected" && isThrottled(s.reason))) break;
    }
    return out;
  }

  // Trash and untrash move the TRASH label with threads.modify rather than call threads.trash and
  // threads.untrash: those two need gmail.modify, a scope Google also accepts for messages.send,
  // while threads.modify is open to gmail.messages.modify, which cannot send. Measured 5 December
  // 2026 (scripts/probe-scopes.mjs --trash-compare) on a received-looking message: both routes
  // leave the same labels behind — INBOX removed, UNREAD, STARRED, IMPORTANT and the category
  // kept — and both ways out leave INBOX off. Measured the same day (--trash-mixed) on a thread with
  // a reply in SPAM, one already in the trash and a reply draft: identical on both routes too — SPAM
  // is removed and not restored, the draft is trashed and comes back a draft, and the way out takes
  // the already-trashed reply out as well (undo_since, which goes by message, does not).
  async trash(threadId: string): Promise<void> {
    const rec = recorder();
    const before = rec ? await this.readLabelsBack([threadId]) : undefined;
    await this.req(() =>
      this.api.users.threads.modify({ userId: "me", id: threadId, requestBody: { addLabelIds: ["TRASH"] } }),
    );
    if (rec && before) await this.recordTrash(rec, "trashed", threadId, before);
  }

  async untrash(threadId: string): Promise<void> {
    const rec = recorder();
    const before = rec ? await this.readLabelsBack([threadId]) : undefined;
    await this.req(() =>
      this.api.users.threads.modify({ userId: "me", id: threadId, requestBody: { removeLabelIds: ["TRASH"] } }),
    );
    if (rec && before) await this.recordTrash(rec, "untrashed", threadId, before);
  }

  /**
   * A thread moved into or out of the trash, for the journal. Only the messages that actually
   * moved are recorded — a message already in the trash before a trash stays there on undo — and
   * the labels the move took along come after it as a label change: trashing takes INBOX off
   * (measured), so the undo puts INBOX back once the message is out of the trash. The labels are
   * read again after the write; if that read fails, the measured effect stands in for it.
   */
  private async recordTrash(
    rec: NonNullable<ReturnType<typeof recorder>>,
    kind: "trashed" | "untrashed",
    threadId: string,
    before: Map<string, string[]>,
  ): Promise<void> {
    if (before.size === 0) {
      rec.notRecorded.push(`thread ${threadId}: its labels could not be read before it was ${kind}`);
      return;
    }
    const moved = [...before.keys()].filter((id) => before.get(id)!.includes("TRASH") !== (kind === "trashed"));
    if (moved.length === 0) return;
    rec.ops.push({ kind, threadId, messageIds: moved });
    const after = await this.readLabelsBack([threadId]);
    const groups = new Map<string, { add: string[]; remove: string[]; messageIds: string[]; threadIds: string[] }>();
    for (const id of moved) {
      const was = before.get(id)!.filter((l) => l !== "TRASH");
      const now = (after.get(id) ?? (kind === "trashed" ? was.filter((l) => l !== "INBOX") : was)).filter((l) => l !== "TRASH");
      const lost = was.filter((l) => !now.includes(l)).sort();
      const gained = now.filter((l) => !was.includes(l)).sort();
      if (lost.length === 0 && gained.length === 0) continue;
      const key = JSON.stringify([lost, gained]);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { add: lost, remove: gained, messageIds: [], threadIds: [threadId] }));
      g.messageIds.push(id);
    }
    for (const g of groups.values()) rec.ops.push({ kind: "labels", ...g });
  }

  /**
   * The authorized account's identity + mailbox totals — a cheap authenticated call,
   * doubling as the post-auth smoke test (callers that only need the address destructure it).
   * historyId is deliberately NOT surfaced: it is the incremental-sync cursor, and syncing
   * is a hard non-goal (every call stays live against the API).
   */
  async getProfile(): Promise<{
    emailAddress: string;
    messagesTotal: number;
    threadsTotal: number;
    historyId: string;
  }> {
    const res = await this.req(() => this.api.users.getProfile({ userId: "me" }));
    return {
      emailAddress: res.data.emailAddress ?? "",
      messagesTotal: res.data.messagesTotal ?? 0,
      threadsTotal: res.data.threadsTotal ?? 0,
      // The mailbox's current position in its own event log — the starting point for
      // `what_changed`. Returned here because a caller needs a first one from somewhere,
      // and this is the cheapest call that has it.
      historyId: res.data.historyId ?? "",
    };
  }

  /**
   * Mailbox events since a history id, folded into a summary.
   *
   * Nothing is stored: the caller supplies the id it was given last time, which is the whole of
   * the state involved. See `history.ts` for why that keeps the no-cache rule intact.
   *
   * A `startHistoryId` Gmail no longer holds — roughly a week — comes back as a 404, and that
   * needs to reach the caller as its own answer rather than as an empty result. "Nothing changed"
   * and "I can no longer tell you what changed" call for opposite reactions, and only one of them
   * is safe to act on.
   */
  async listHistory(
    startHistoryId: string,
    opts: { labelId?: string; max?: number } = {},
  ): Promise<HistorySummary> {
    const max = opts.max ?? 500;
    const records: RawHistoryRecord[] = [];
    let historyId = startHistoryId;
    let pageToken: string | undefined;
    try {
      do {
        const token = pageToken;
        const res = await this.req(() =>
          this.api.users.history.list({
            userId: "me",
            startHistoryId,
            ...(opts.labelId ? { labelId: opts.labelId } : {}),
            maxResults: Math.min(500, max - records.length),
            ...(token ? { pageToken: token } : {}),
          }),
        );
        records.push(...(res.data.history ?? []));
        // Gmail reports the mailbox's current id on every page; the last one seen is the
        // one to resume from, and it is correct even when no record came back at all.
        if (res.data.historyId) historyId = res.data.historyId;
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken && records.length < max);
    } catch (err) {
      if (statusOf(err) === 404) {
        throw new ToolError(
          "invalid_input",
          `Gmail no longer holds history from ${startHistoryId} — it keeps roughly a week, and ` +
            "anything older is gone. This does NOT mean nothing changed: it means the question " +
            "cannot be answered incrementally any more. Take a fresh historyId from get_profile " +
            "and establish the current state with search instead.",
        );
      }
      throw err;
    }
    return summarizeHistory(records, historyId);
  }

  async listLabels(): Promise<LabelInfo[]> {
    const res = await this.req(() => this.api.users.labels.list({ userId: "me" }));
    return (res.data.labels ?? []).map((l) => ({ id: l.id!, name: l.name!, type: l.type }));
  }

  /**
   * Returns the id of an existing label by name, creating it (and any parent path) if missing.
   *
   * With a `color`, the label ends up carrying that colour whether it existed or not: a new label
   * is created with it, an existing one is patched to it. That is the only way to colour the label
   * a mailbox already has — and the one that matters, since the label worth seeing at a glance
   * (the snooze label, a triage bucket) was created long before anyone wanted it coloured.
   */
  async ensureLabel(given: string, color?: LabelColor): Promise<string> {
    return (await this.ensureLabelNamed(given, color)).id;
  }

  /** `ensureLabel` with the name the label carries in Gmail, which `create_label` reports (MW01-N2). */
  async ensureLabelNamed(given: string, color?: LabelColor): Promise<{ id: string; name: string }> {
    const labels = await this.listLabels();
    const find = (n: string) => labels.find((l) => l.name.toLowerCase() === n.toLowerCase());
    const name = labelNameMeant(given, (n) => find(n) !== undefined);
    const existing = find(name);
    if (existing) {
      if (color) await this.setLabelColor(existing.id, color, existing.type);
      return { id: existing.id, name: existing.name };
    }
    const res = await this.req(() =>
      this.api.users.labels
        .create({
          userId: "me",
          requestBody: {
            name,
            labelListVisibility: "labelShow",
            messageListVisibility: "show",
            ...(color ? { color } : {}),
          },
        })
        .catch((err: unknown) => {
          throw color ? colorRejection(err) : err;
        }),
    );
    return { id: res.data.id!, name: res.data.name ?? name };
  }

  /**
   * Set an existing label's colour.
   *
   * `type` is the label's own type when the caller already knows it, which saves a lookup and
   * lets the system-label case be answered before the request: Gmail colours only `user` labels,
   * and refuses the rest without saying that is why.
   */
  async setLabelColor(id: string, color: LabelColor, type?: string | null): Promise<void> {
    if (!canCarryColor(type)) {
      throw new ToolError(
        "invalid_input",
        `Label '${id}' is a system label, and Gmail allows colours only on labels you created ` +
          "yourself. Apply a colour to one of your own labels instead.",
      );
    }
    await this.req(() =>
      this.api.users.labels
        .patch({ userId: "me", id, requestBody: { color } })
        .catch((err: unknown) => {
          throw colorRejection(err);
        }),
    );
  }

  async deleteLabel(id: string): Promise<void> {
    await this.req(() => this.api.users.labels.delete({ userId: "me", id }));
  }

  async listFilters(): Promise<FilterSummary[]> {
    const res = await this.req(() => this.api.users.settings.filters.list({ userId: "me" }));
    return (res.data.filter ?? []).map((f) => {
      const a = f.action ?? {};
      return {
        id: f.id!,
        criteria: filterCriteriaFromApi(f.criteria ?? undefined),
        addLabelIds: a.addLabelIds ?? [],
        removeLabelIds: a.removeLabelIds ?? [],
        ...(a.forward ? { forward: a.forward } : {}),
      };
    });
  }

  /**
   * Create a filter with label actions only. Label names in the actions are
   * resolved (and unknown names in `addLabels` auto-created) exactly as
   * modify_labels does. The `forward` action is intentionally unsupported — a
   * forwarding filter is a send/exfiltration path, which this server does not offer.
   */
  async createFilter(
    criteria: FilterCriteria,
    action: { addLabels?: string[]; removeLabels?: string[] },
  ): Promise<FilterSummary> {
    // Guard with the SAME mapping the request uses, so the "is it empty?" question
    // can't be answered one way here and another way when the body is built (an
    // empty-string field, e.g. from:"", is dropped by filterCriteriaToApi and would
    // otherwise reach Gmail as empty criteria → a cryptic 400).
    const apiCriteria = filterCriteriaToApi(criteria);
    if (Object.keys(apiCriteria).length === 0) {
      throw new Error(
        "create_filter has no usable match criteria — provide at least one of " +
          "from/to/subject/query/negatedQuery/hasAttachment/size.",
      );
    }
    const { addLabelIds, removeLabelIds } = await this.resolveLabelIds(
      action.addLabels ?? [],
      action.removeLabels ?? [],
    );
    // An unknown name in removeLabels is dropped (nothing to remove), so the input
    // action count can be non-zero yet the EFFECTIVE action set empty — Gmail rejects
    // an action-less filter. Catch it here with a name-pointing message.
    if (addLabelIds.length === 0 && removeLabelIds.length === 0) {
      throw new Error(
        "create_filter resolved to no label action: addLabels was empty and the names in " +
          "removeLabels don't exist (nothing to remove). Check the label names with list_labels.",
      );
    }
    const res = await this.req(() =>
      this.api.users.settings.filters.create({
        userId: "me",
        requestBody: {
          criteria: apiCriteria,
          action: { addLabelIds, removeLabelIds },
        },
      }),
    );
    const a = res.data.action ?? {};
    return {
      id: res.data.id!,
      criteria: filterCriteriaFromApi(res.data.criteria ?? undefined),
      addLabelIds: a.addLabelIds ?? addLabelIds,
      removeLabelIds: a.removeLabelIds ?? removeLabelIds,
    };
  }

  async deleteFilter(id: string): Promise<void> {
    await this.req(() => this.api.users.settings.filters.delete({ userId: "me", id }));
  }

  /**
   * The message a reply answers, with the headers `draft.ts` derives recipients and threading from.
   * `messageId` picks one message of the thread; without it, the newest one that is not a draft. A
   * draft is never the answered message, named or not: a reply to one would take its recipients
   * from a mail nobody sent (Grok review N34, 6 Nov 2026).
   */
  async replySource(
    threadId: string,
    messageId?: string,
  ): Promise<{ messageId: string; source: ReplySource }> {
    const res = await this.req(() =>
      this.api.users.threads.get({ userId: "me", id: threadId, format: "full", fields: REPLY_SOURCE_FIELDS }),
    );
    // Neither a draft nor an emoji reaction is a message a reply answers: a reply to a reaction would
    // hang off a chip Gmail does not show as a message, so the newest real message is answered.
    const messages = (res.data.messages ?? []).filter((m) => !(m.labelIds ?? []).includes("DRAFT") && !isReaction(m.payload));
    const pick = messageId ? messages.find((m) => m.id === messageId) : messages[messages.length - 1];
    if (!pick?.id) {
      throw new ToolError(
        "not_found",
        messageId
          ? `Message ${messageId} is not part of thread ${threadId}, or it is a draft or an emoji reaction; a reply answers a sent or received message.`
          : `Thread ${threadId} has no message to reply to (only drafts and emoji reactions).`,
      );
    }
    const h = (name: string) => headerValue(pick.payload?.headers, name);
    return {
      messageId: pick.id,
      source: {
        from: h("From"),
        replyTo: h("Reply-To"),
        to: h("To"),
        cc: h("Cc"),
        subject: decodeRfc2047(h("Subject") ?? ""),
        messageId: h("Message-ID"),
        references: h("References"),
      },
    };
  }

  /**
   * The message a reply quotes, with its text: by Gmail id (`messageId`), by its `Message-ID`
   * header (`rfcMessageId`, what a saved draft's `In-Reply-To` names), or else the newest message.
   * Drafts and emoji reactions are left out whichever way the message is named, as `replySource`
   * leaves them out.
   * `undefined` when nothing in the thread matches. A second `threads.get`, in `full` format, made
   * only when a quote or a forward is asked for.
   */
  async quoteSource(
    threadId: string,
    which: { messageId?: string; rfcMessageId?: string },
  ): Promise<
    | { name: string; address: string; date: Date; plaintextBody: string; htmlBody: string; subject: string; to?: string; cc?: string }
    | undefined
  > {
    const res = await this.req(() => this.api.users.threads.get({ userId: "me", id: threadId, format: "full" }));
    const messages = (res.data.messages ?? []).filter((m) => !(m.labelIds ?? []).includes("DRAFT") && !isReaction(m.payload));
    const pick = which.messageId
      ? messages.find((m) => m.id === which.messageId)
      : which.rfcMessageId
        ? messages.find((m) => headerValue(m.payload?.headers, "Message-ID")?.trim() === which.rfcMessageId)
        : messages[messages.length - 1];
    if (!pick?.id || !pick.threadId) return undefined;
    const parsed = parseMessage(pick);
    const { address, name } = mailboxOf(headerValue(pick.payload?.headers, "From"));
    return {
      name: decodeRfc2047(name).trim(),
      address: address || parsed.from,
      date: new Date(Number(pick.internalDate ?? 0)),
      plaintextBody: parsed.plaintextBody,
      htmlBody: parsed.htmlBody,
      // What a forward's header block names; header text, decoded, never parsed as addresses here.
      subject: decodeRfc2047(headerValue(pick.payload?.headers, "Subject") ?? ""),
      to: decodeRfc2047(headerValue(pick.payload?.headers, "To") ?? "") || undefined,
      cc: decodeRfc2047(headerValue(pick.payload?.headers, "Cc") ?? "") || undefined,
    };
  }

  /**
   * Save a draft and mark it as mailwarden's. Gmail refuses labels in `drafts.create` itself
   * ("Cannot set labels on drafts", measured 29 Oct 2026), so the mark goes on afterwards through
   * the message's own `batchModify`. If that second step fails the draft exists unmarked — which
   * only means mailwarden cannot change it later, the safe side of the two.
   */
  async createDraft(raw: string, threadId?: string): Promise<DraftRef> {
    let draft: gmail_v1.Schema$Draft;
    try {
      // Not retried blindly: a reset or a 5xx can come after Gmail saved the draft, and a second
      // create would save it twice. Most likely with a large attachment, whose upload takes long.
      const res = await this.req(
        () =>
          this.api.users.drafts.create({
            userId: "me",
            requestBody: { message: { raw: toBase64Url(raw), ...(threadId ? { threadId } : {}) } },
          }),
        { onlyIfUnsent: true },
      );
      draft = res.data;
    } catch (err) {
      const status = statusOf(err);
      const upstream = status !== undefined && status >= 500;
      // A refused connection that outlasted its retries still proves nothing was saved: it fails
      // as the network error it is, safe to try again, not as "look in Drafts first". Every other
      // network failure — with or without a code, an abort and a timeout too — may have saved it.
      if (isUnsentNetworkError(err) || (!upstream && !isNetworkError(err))) throw err;
      const why = err instanceof Error ? err.message : String(err);
      throw new ToolError(
        upstream ? "upstream_unavailable" : "network_error",
        `Saving the draft failed in a way that does not say whether Gmail saved it (${why}). Do not call ` +
          "create_draft again yet: ask the user to look in Gmail's Drafts first, or a second copy may be saved.",
        false,
      );
    }
    return this.markDraft(draft);
  }

  /**
   * Replace a draft's content. Every update gives the draft a new message id and drops its user
   * labels, and an update without `threadId` takes it out of its thread (both measured 29 Oct
   * 2026) — so the thread is passed again and the mark is set again.
   */
  async updateDraft(draftId: string, raw: string, threadId?: string): Promise<DraftRef> {
    const res = await this.req(() =>
      this.api.users.drafts.update({
        userId: "me",
        id: draftId,
        requestBody: { message: { raw: toBase64Url(raw), ...(threadId ? { threadId } : {}) } },
      }),
    );
    return this.markDraft(res.data);
  }

  /** A draft's recipients, subject, threading and attachments, and whether mailwarden wrote it. */
  async getDraft(draftId: string): Promise<DraftInfo> {
    const [res, labels] = await Promise.all([
      this.req(() =>
        this.api.users.drafts.get({
          userId: "me",
          id: draftId,
          // "full" for the attachment list, which update_draft keeps; the text it returns is small,
          // and an attachment's bytes come only by attachmentId, fetched when one is kept.
          format: "full",
        }),
      ),
      this.listLabels(),
    ]);
    const m = res.data.message ?? {};
    // The current mark or the one from before 0.31.0: a draft saved under the old name stays
    // mailwarden's, and the next update marks it under the new one (Gmail drops user labels on
    // drafts.update, markDraft sets the current name).
    const marks = labels.filter((l) => DRAFT_MARKS.includes(l.name.toLowerCase())).map((l) => l.id);
    const labelIds = m.labelIds ?? [];
    const h = (name: string) => headerValue(m.payload?.headers, name);
    return {
      draftId: res.data.id ?? draftId,
      messageId: m.id ?? "",
      threadId: m.threadId ?? "",
      ownedByMailwarden: marks.some((id) => labelIds.includes(id)),
      trashed: labelIds.includes("TRASH"),
      from: h("From"),
      to: h("To"),
      cc: h("Cc"),
      // Gmail returns a draft's Bcc header (measured 7 Nov 2026, also after an edit in Gmail), so an
      // update that leaves bcc out keeps it.
      bcc: h("Bcc"),
      subject: decodeRfc2047(h("Subject") ?? ""),
      inReplyTo: h("In-Reply-To"),
      references: h("References"),
      attachments: collectAttachments(m),
    };
  }

  /**
   * The send-as addresses a draft may name as its sender: the primary one and every alias Gmail has
   * verified (`verificationStatus: accepted`), lower-cased. Read live on every call that needs it;
   * a list kept from earlier would still allow an alias removed since. `gmail.modify` suffices
   * (measured 4 Nov 2026 with a token narrowed to that one scope), and only the drafts tier may make
   * the call (src/egress.ts).
   */
  async sendAsAddresses(): Promise<{ address: string; primary: boolean; signature?: string }[]> {
    const res = await this.req(() => this.api.users.settings.sendAs.list({ userId: "me" }));
    return (res.data.sendAs ?? [])
      .filter((s) => s.sendAsEmail && (s.isPrimary || s.verificationStatus === "accepted"))
      .map((s) => ({
        address: (s.sendAsEmail ?? "").toLowerCase(),
        primary: s.isPrimary === true,
        ...(s.signature ? { signature: s.signature } : {}),
      }));
  }

  /**
   * Whether a mail of this account went to `address` before, as To, Cc or Bcc: one `messages.list`
   * of the sent mail, one result. `messages.list`, not `threads.list`, which can answer from a
   * stale thread state (docs/gmail-thread-read-state-drift.md). The address goes into the query
   * unquoted, so only one `searchableAddress` (src/draft.ts) accepts may be passed: a checked
   * addr-spec can still carry `{` or `}`, which the query would read as syntax (N38).
   */
  async sentTo(address: string): Promise<boolean> {
    const res = await this.req(() =>
      this.api.users.messages.list({ userId: "me", q: `in:sent {to:${address} cc:${address} bcc:${address}}`, maxResults: 1 }),
    );
    return (res.data.messages ?? []).length > 0;
  }

  /**
   * The attachments a reply in this thread may take, each with whom its message went between. A
   * Gmail thread is a conversation, not a group of recipients: it also holds the owner's forwards to
   * others (measured 4 Nov 2026: a sent forward sits in the thread of the mail it forwards), drafts
   * and trashed mail. Drafts, trash and spam are left out; who a message reached travels along. The
   * attachment ids are fresh from this read: Gmail issues a new one for the same part on every fetch
   * (measured 4 Nov 2026, three reads, three ids), so a draft names one by message and filename.
   */
  async threadAttachments(threadId: string): Promise<ThreadAttachment[]> {
    const res = await this.req(() => this.api.users.threads.get({ userId: "me", id: threadId, format: "full" }));
    return (res.data.messages ?? [])
      .filter((m) => m.id && !(m.labelIds ?? []).some((l) => NOT_ATTACHABLE.has(l)))
      .flatMap((m) => {
        const h = (name: string) => headerValue(m.payload?.headers, name);
        return collectAttachments(m).map((a) => ({ ...a, from: h("From"), to: h("To"), cc: h("Cc") }));
      });
  }

  private async markDraft(d: gmail_v1.Schema$Draft): Promise<DraftRef> {
    const ref = { draftId: d.id ?? "", messageId: d.message?.id ?? "", threadId: d.message?.threadId ?? "" };
    try {
      const label = await this.ensureLabel(DRAFT_LABEL);
      await this.req(() =>
        this.api.users.messages.batchModify({
          userId: "me",
          requestBody: { ids: [ref.messageId], addLabelIds: [label] },
        }),
      );
      return { ...ref, marked: true };
    } catch {
      return { ...ref, marked: false };
    }
  }

  /** An attachment's raw bytes, for reading in memory (read_attachment). Nothing touches the disk. */
  async attachmentBytes(messageId: string, attachmentId: string): Promise<Buffer> {
    const res = await this.req(() =>
      this.api.users.messages.attachments.get({ userId: "me", messageId, id: attachmentId }),
    );
    if (!res.data.data) throw new Error("Attachment has no data.");
    return Buffer.from(res.data.data, "base64url");
  }

  /**
   * Save an attachment and mark it as downloaded from the Internet (see motw.ts).
   * `markedAsDownloaded` is absent where the platform has no mark this server writes.
   */
  async downloadAttachment(
    messageId: string,
    attachmentId: string,
    destPath: string,
  ): Promise<{ saved: string; markedAsDownloaded?: boolean }> {
    const dest = await resolveLocalDest(destPath);
    const res = await this.req(() =>
      this.api.users.messages.attachments.get({ userId: "me", messageId, id: attachmentId }),
    );
    if (!res.data.data) throw new Error("Attachment has no data.");
    const saved = await writeUnique(dest, Buffer.from(res.data.data, "base64url"));
    const marked = await markAsDownloaded(saved);
    return marked === undefined ? { saved } : { saved, markedAsDownloaded: marked };
  }

  /** Write a full thread to a local file, under the same path rules as an attachment. */
  async exportThread(threadId: string, destPath: string, format: ExportFormat): Promise<{
    saved: string;
    messageCount: number;
    bytes: number;
  }> {
    // Fetch first: a thread that does not exist must not leave empty directories behind.
    const fetched = await this.fetchThread(threadId, true);
    // The same hidden-character stripping every tool result gets: zero-width and bidi
    // controls the sender put in a header or body must not survive into a file either. Turn
    // tokens stay as written: a file on disk is no model context, and the export is a copy (MW03).
    const messages = stripHiddenStructured(fetched);
    const dest = await resolveLocalDest(destPath);
    const buf = Buffer.from(renderThread(threadId, messages, format, new Date()), "utf8");
    return { saved: await writeUnique(dest, buf), messageCount: messages.length, bytes: buf.length };
  }
}

/**
 * The local path a client-chosen `destPath` resolves to, created if missing and fenced
 * by MAILWARDEN_DOWNLOAD_DIR when that is set. Shared by every tool that writes a file.
 */
async function resolveLocalDest(destPath: string): Promise<string> {
  // destPath is MCP-client-controlled. With MAILWARDEN_DOWNLOAD_DIR set,
  // relative paths resolve inside it and the result must stay inside it —
  // without the fence, an HTTP-hosted deployment would hand every client an
  // arbitrary file write on the server.
  const root = process.env.MAILWARDEN_DOWNLOAD_DIR;
  // Never into the folder drafts attach files from: only the person fills it, or any attachment
  // of the mailbox could be fetched there and attached to a draft for anyone (SECURITY.md, 11).
  const refuseAttachDir = async (p: string) => {
    if (await inAttachDir(p)) {
      throw new ToolError(
        "forbidden_operation",
        "That path is in MAILWARDEN_ATTACH_DIR, the folder drafts attach files from. mailwarden never writes there; " +
          "only the person puts files into it. Save the file somewhere else. Nothing was written.",
      );
    }
  };
  let dest: string;
  if (root) {
    await fs.mkdir(root, { recursive: true });
    // realpath-canonicalize the fence so `..`/symlinks in the ROOT itself
    // can't shift the boundary. Containment is checked as a relative path —
    // against the root as configured AND its canonical form, so an absolute
    // destPath under either spelling passes (e.g. /tmp/dl/x when /tmp is a
    // symlink to /private/tmp) while anything outside both is rejected.
    const givenRoot = path.resolve(root);
    const fence = await fs.realpath(root);
    const escapes = (rel: string) => rel === "" || rel.startsWith("..") || path.isAbsolute(rel);
    let rel = path.relative(givenRoot, path.resolve(givenRoot, destPath));
    if (escapes(rel)) rel = path.relative(fence, path.resolve(fence, destPath));
    if (escapes(rel)) {
      throw new Error(`destPath escapes MAILWARDEN_DOWNLOAD_DIR (${fence}).`);
    }
    dest = path.join(fence, rel);
    await refuseAttachDir(dest);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    // …and again against the REAL parent directory: a symlinked subdirectory
    // inside the fence pointing outside would pass the lexical check above.
    const realDir = await fs.realpath(path.dirname(dest));
    if (realDir !== fence && !realDir.startsWith(fence + path.sep)) {
      throw new Error(`destPath escapes MAILWARDEN_DOWNLOAD_DIR via a symlink (${fence}).`);
    }
    dest = path.join(realDir, path.basename(dest));
  } else {
    dest = path.resolve(destPath);
    await refuseAttachDir(dest);
    await fs.mkdir(path.dirname(dest), { recursive: true });
  }
  // Again on the real parent: a link elsewhere may lead into the attachment folder.
  await refuseAttachDir(path.join(await fs.realpath(path.dirname(dest)), path.basename(dest)));
  return dest;
}

/**
 * Write `buf` to `dest` without ever overwriting: `wx` fails on any existing
 * file (or symlink — so a planted link can't redirect the write either), and a
 * collision falls back to `name-1.ext`, `name-2.ext`, … Returns the path used.
 */
async function writeUnique(dest: string, buf: Buffer): Promise<string> {
  const dir = path.dirname(dest);
  const ext = path.extname(dest);
  const stem = path.basename(dest, ext);
  for (let i = 0; i < 100; i++) {
    const candidate = i === 0 ? dest : path.join(dir, `${stem}-${i}${ext}`);
    try {
      await fs.writeFile(candidate, buf, { flag: "wx" });
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error(`No free filename for ${dest} after 100 attempts.`);
}

/** Heuristic: a ready-made gmail_v1.Gmail exposes a `users` resource; an OAuth2Client doesn't. */
function isGmailApi(x: OAuth2Client | gmail_v1.Gmail): x is gmail_v1.Gmail {
  return typeof (x as gmail_v1.Gmail).users === "object" && (x as gmail_v1.Gmail).users !== null;
}

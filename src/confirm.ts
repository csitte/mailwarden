import { CliError } from "./cli.js";
import { cutText, stripHiddenChars } from "./sanitize.js";

/**
 * A human's yes before the actions that outlast the conversation, asked through MCP elicitation —
 * the client puts the question to the person at the keyboard, not to the model.
 *
 * Which actions: the ones a model cannot take back and a user would want to have seen. A filter keeps
 * acting on every future arrival with nobody in the loop; an unsubscribe is a request to someone
 * else's server that no undo reaches. A label change is not on the list — it is reversible, exactly so
 * with `undo: true`.
 *
 * Why the yes has to come from elicitation and not from the conversation: a "yes" typed in chat is
 * text the model reads, and a prompt-injected mail can produce text. An elicitation answer travels
 * from the client's own dialog to this server and never passes through the model.
 *
 * Off by default, on purpose. Many deployments run unattended — a scheduled sweep, a headless agent —
 * and a client that cannot show a dialog there answers an elicitation with a cancel, which would turn
 * every filter and unsubscribe into an error overnight. `ask` asks where the client can and proceeds
 * where it cannot; `require` refuses where it cannot. Pure, apart from what `askUser` is handed.
 */

export type ConfirmMode = "off" | "ask" | "require";

const MODES: readonly ConfirmMode[] = ["off", "ask", "require"];

export function resolveConfirmMode(env: NodeJS.ProcessEnv): ConfirmMode {
  const raw = env.MAILWARDEN_CONFIRM;
  if (raw === undefined || raw.trim() === "") return "off";
  const v = raw.trim().toLowerCase();
  if (!MODES.includes(v as ConfirmMode)) {
    throw new CliError(`MAILWARDEN_CONFIRM is invalid (${raw}). Set it to one of: ${MODES.join(", ")}.`);
  }
  return v as ConfirmMode;
}

/**
 * `MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG=1`: let the drafts tier save a draft whose new recipients
 * are all the mailbox owner's own address without any dialog, whether or not the client says it can
 * show one: some clients advertise elicitation and decline every request.
 * Only the exact string `1` turns it on, as with the other switches; anything else is off.
 * See `modeFor` in draft-flow.ts for what it does and does not relax.
 */
export function resolveDraftSelfWithoutDialog(env: NodeJS.ProcessEnv): boolean {
  return env.MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG === "1";
}

/**
 * `MAILWARDEN_DRAFT_CONFIRM=off`: the drafts tier asks nobody — not for a new recipient, a file from
 * the disk, a mail's attachment or a sender other than the main address. For an operator who reads
 * every draft in Gmail before pressing Send and wants that review to be the check (asked for by the
 * gmail deployment, 5 Nov 2026). Unset or empty keeps the dialogs; any other value stops the start,
 * like an unknown `MAILWARDEN_CONFIRM`: a value meant as "on" must not be read as anything.
 */
export function resolveDraftDialogOff(env: NodeJS.ProcessEnv): boolean {
  const raw = env.MAILWARDEN_DRAFT_CONFIRM;
  if (raw === undefined || raw.trim() === "") return false;
  if (raw.trim().toLowerCase() === "off") return true;
  throw new CliError(`MAILWARDEN_DRAFT_CONFIRM is invalid (${raw}). Set it to off, or leave it unset.`);
}

/**
 * The mode a draft's question is put in, once `modeFor` (draft-flow.ts) has chosen one. With
 * `MAILWARDEN_DRAFT_CONFIRM=off` nothing is asked, so a decline is never read as a yes; an explicit
 * `MAILWARDEN_CONFIRM=require` still wins, as it does over the self switch.
 */
export function draftConfirmMode(mode: ConfirmMode, configured: ConfirmMode, dialogOff: boolean): ConfirmMode {
  return dialogOff && configured !== "require" ? "off" : mode;
}

export type ConfirmPlan = "proceed" | "ask" | "refuse";

/**
 * The first protocol revision without server-to-client requests. On it a tool cannot put a question
 * mid-call: it returns the dialog as an `input_required` result, and the client calls the tool again
 * with the answer (multi-round confirmation, `src/dialog.ts`).
 */
export const FIRST_MULTI_ROUND_ERA = "2026-07-28";

/**
 * Whether a negotiated protocol revision is one where the dialog travels as `input_required`.
 * Revisions are dates, so they compare as strings. `undefined` (nothing negotiated on this instance)
 * is not such a revision.
 */
export function multiRoundEra(protocolVersion: string | undefined): boolean {
  return protocolVersion !== undefined && protocolVersion >= FIRST_MULTI_ROUND_ERA;
}

/**
 * For an instance serving the 2025 revisions: the protocol revision that rules its push-style dialog
 * out for this one request, or `undefined` when none does. Two sources, and either is enough:
 *
 * - the revision negotiated on the connection (`multiRoundEra`);
 * - the request's own per-request `_meta` envelope (`io.modelcontextprotocol/*` keys, which the
 *   SDK lifts into `ctx.mcpReq.envelope`). Those keys exist only from 2026-07-28 on. A 2025 instance
 *   that never saw a handshake still serves such a request, with nothing negotiated and no
 *   capabilities, and `ask` would read that as "cannot show a dialog" and go ahead unasked (Grok
 *   review of 0.32.0, 21 Nov 2026, measured on stdio, in-memory and stateless HTTP). Any envelope key
 *   counts, whatever revision it claims: a 2025 request carries none.
 *
 * An instance the SDK serves on 2026-07-28 does not come here: it asks through `input_required`.
 */
export function requestEraWithoutDialog(
  negotiated: string | undefined,
  envelope: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (multiRoundEra(negotiated)) return negotiated;
  if (envelope !== undefined && Object.keys(envelope).length > 0) return FIRST_MULTI_ROUND_ERA;
  return undefined;
}

/**
 * What to do before a confirmable action, given the mode, whether this client can show a form, and
 * whether the protocol revision rules the dialog out.
 *
 * The last one refuses even under `ask`. On such a connection the client's capabilities read as
 * absent, and `ask` would take that for "cannot show a dialog" and go ahead unasked — a dialog the
 * operator configured would disappear without a word.
 */
export function confirmPlan(mode: ConfirmMode, clientCanAsk: boolean, noDialogInThisEra = false): ConfirmPlan {
  if (mode === "off") return "proceed";
  if (noDialogInThisEra) return "refuse";
  if (clientCanAsk) return "ask";
  return mode === "require" ? "refuse" : "proceed";
}

/** An elicitation result as the SDK returns it — only the fields this reads. */
export interface ElicitAnswer {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

/**
 * Only an accepted form whose box was ticked counts. `accept` with the box left unticked is the
 * user submitting the dialog while saying no, and is read as no.
 */
export function confirmed(answer: ElicitAnswer): boolean {
  return answer.action === "accept" && answer.content?.confirm === true;
}

/** The form every confirmation shows: one required checkbox, default unticked. */
export const CONFIRM_SCHEMA = {
  type: "object",
  properties: {
    confirm: { type: "boolean", title: "Yes, do this", default: false },
  },
  required: ["confirm"],
} as const;

/**
 * What travels in `requestState` between the rounds of a multi-round confirmation (protocol
 * 2026-07-28). The client holds it in the clear and echoes it back, so it is signed (src/dialog.ts)
 * and carries nothing secret: digests of dialogs, never their text.
 *
 * - `tool`: the tool that asked; a state from another tool's dialog is no state here.
 * - `nonce`: single use. A state is spent the first time a round reads it, so one yes cannot be
 *   replayed into a second action within its lifetime.
 * - `approved`: digests of the dialogs already answered yes in earlier rounds of this call — a tool
 *   that asks twice must not lose the first yes while it asks the second question.
 * - `pending`: the digest of the dialog this state was minted with. Only an answer to exactly that
 *   dialog counts as its yes.
 */
export interface DialogState {
  v: 1;
  tool: string;
  nonce: string;
  approved: string[];
  pending: string;
  /**
   * When it was minted, in the minting process's monotonic milliseconds (src/dialog.ts). The key is
   * per process too, so no other clock could ever read it.
   */
  at: number;
}

/** Shape check for a decoded state; the signature proves who wrote it, this proves what it is. */
export function isDialogState(x: unknown): x is DialogState {
  if (typeof x !== "object" || x === null) return false;
  const s = x as Record<string, unknown>;
  return (
    s.v === 1 &&
    typeof s.tool === "string" &&
    typeof s.nonce === "string" &&
    typeof s.pending === "string" &&
    typeof s.at === "number" &&
    Number.isFinite(s.at) &&
    Array.isArray(s.approved) &&
    s.approved.every((d) => typeof d === "string")
  );
}

/** JSON with object keys sorted at every level, so equal values always give the same text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
      : v,
  );
}

/**
 * The material a dialog's digest is taken over: which tool, the call's arguments, the text the
 * person reads, and what the action will act on that the text does not spell out (`binding` — an
 * unsubscribe shows a host, the request goes to a full URL).
 *
 * On 2026-07-28 the handler runs again for the answer, with the arguments the client sends again
 * and with mail read again. A yes counts only when all four come out the same as in the round that
 * asked: a changed argument, a new message in the thread that changes the recipients, or an
 * endpoint that moved within the same host each make it a different question (docs/SDK-2-PLAN.md,
 * Risk 2).
 */
export function dialogMaterial(tool: string, args: unknown, message: string, binding?: unknown): string {
  return canonicalJson({ tool, args: args ?? null, message, binding: binding ?? null });
}

/** An entry of a retried request's `inputResponses`, as the SDK's `inputResponse()` reads it. */
export type AnswerView =
  | { kind: "missing" }
  | { kind: "elicit"; action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }
  | { kind: "sampling" | "roots" };

export type RoundVerdict = "approved" | "declined" | "ask";

/**
 * What one dialog decides on re-entry, given the verified state of this call (or none), the digest
 * of the dialog as computed now, and the client's answer.
 *
 * - Already answered yes in an earlier round of this call: approved.
 * - No state (first round, a forged, foreign, spent or unreadable one): ask. An answer that arrives
 *   without a state of ours is not an answer to any question of ours.
 * - A no, a cancel, or a form sent back with the box unticked: declined, whichever dialog it
 *   answered. Nothing is done after a no, even when the question has changed since.
 * - A ticked yes: approved only when it answers exactly this dialog. A yes to a different dialog —
 *   other arguments, other recipients, another endpoint — asks again.
 * - Anything else (no answer, an answer of another kind): ask.
 */
export function roundVerdict(state: DialogState | undefined, digest: string, answer: AnswerView): RoundVerdict {
  if (state === undefined) return "ask";
  if (state.approved.includes(digest)) return "approved";
  if (answer.kind !== "elicit") return "ask";
  if (!confirmed(answer)) return "declined";
  return state.pending === digest ? "approved" : "ask";
}

/**
 * Sender-chosen text as the dialog may show it: hidden characters stripped, every run of white
 * space or control characters (line breaks included) folded to one space, at most `max`
 * characters. The dialog is the one channel that does not pass through the model, and a display
 * name decoded from RFC 2047 can carry paragraphs and BiDi overrides of the sender's own, such as
 * a made-up "mailwarden checked this unsubscribe" (review grok-mailwarden, 26 Oct).
 */
export function dialogText(s: string, max = 80): string {
  const flat = stripHiddenChars(s)
    .replace(/[\s\u0000-\u001f\u007f-\u009f\u2800]+/g, " ")
    // Stacked combining marks ("Zalgo") fill the line without saying anything; two stay.
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .trim();
  return cutText(flat, max);
}

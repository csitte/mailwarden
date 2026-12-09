import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { ToolError } from "./cli.js";
import {
  CONFIRM_SCHEMA,
  dialogMaterial,
  isDialogState,
  roundVerdict,
  type DialogState,
} from "./confirm.js";

/**
 * Multi-round confirmation for protocol revision 2026-07-28 (docs/SDK-2-PLAN.md, step 2).
 *
 * On that revision a tool cannot ask mid-call. The handler runs, reaches the dialog, and ends the
 * round by throwing `NeedsConfirmation`; `guarded()` in tools.ts turns that into an
 * `input_required` result carrying the form and a signed `requestState`. The client shows the form
 * and calls the tool again, with the same arguments, the answer and the state. The handler then runs
 * from the start — reads the mail again, works out the dialog again — and the dialog counts the
 * answer as a yes only when the question it computes now is the one that was asked (`roundVerdict`).
 *
 * Nothing here runs on a 2025 connection: there the dialog stays a push-style `elicitInput`, exactly
 * as before, with its ten-minute wait, its cancellation and its error texts.
 */

/**
 * How long a dialog stays answerable, the same ten minutes the 2025 dialog waits (tools.ts). After
 * that the state no longer verifies and a late yes is no yes.
 */
export const DIALOG_TTL_SECONDS = 10 * 60;

/**
 * The key that signs every `requestState`. Random per process and never stored: one process serves
 * every round of a call (one stdio connection, or the HTTP server, whose per-request instances share
 * this module). A restart in between makes the old states unverifiable, and the next round asks again.
 */
const codec = createRequestStateCodec<DialogState>({
  key: randomBytes(32),
  ttlSeconds: DIALOG_TTL_SECONDS,
  // A state minted for a tools/call answers only a tools/call.
  bind: (ctx) => ctx.mcpReq.method,
});

/**
 * The process's monotonic clock, in milliseconds. A state's age and the memory of spent nonces both
 * run on it, not on the wall clock: the codec's own expiry reads `Date`, and a wall clock set back
 * after a nonce was forgotten would let a spent state count again (review 949, MW05).
 */
let monotonic = (): number => performance.now();

/** Test seam: replace the monotonic clock; no argument restores it. */
export function setMonotonicClockForTests(clock?: () => number): void {
  monotonic = clock ?? (() => performance.now());
}

const TTL_MS = DIALOG_TTL_SECONDS * 1000;

/** Whether a state minted at `at` (monotonic) is past its ten minutes, or from a clock ahead of ours. */
function tooOld(at: number): boolean {
  const age = monotonic() - at;
  return age < 0 || age > TTL_MS;
}

/**
 * Nonces of states a round has read, kept until the state could no longer pass `tooOld`: each state
 * is good for one round.
 *
 * Check and set are one synchronous step with no `await` between them, which is what makes two
 * retries racing with one state settle on a single action (test/dialog.test.ts, review 949, MW02).
 */
const spent = new Map<string, number>();

function spend(nonce: string, at: number): boolean {
  const now = monotonic();
  for (const [n, mintedAt] of spent) if (now - mintedAt > TTL_MS) spent.delete(n);
  if (spent.has(nonce)) return false;
  spent.set(nonce, at);
  return true;
}

/** Test seam: a fresh process has spent nothing. */
export function resetSpentDialogStates(): void {
  spent.clear();
}

/** Thrown by a dialog that has to be asked; never leaves `guarded()`. */
export class NeedsConfirmation extends Error {
  constructor(
    readonly question: string,
    readonly digest: string,
  ) {
    super("A confirmation dialog has to be answered first.");
    this.name = "NeedsConfirmation";
  }
}

function elicitationOf(ctx: Pick<ServerContext, "mcpReq">): unknown {
  const caps = ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY as never] as { elicitation?: unknown } | undefined;
  return caps?.elicitation;
}

/**
 * Whether this client says, on this very request, that it can show a dialog at all — the same
 * reading as `getClientCapabilities()?.elicitation` on 2025, so `ask` and `require` decide alike.
 */
export function requestCanAsk(ctx: Pick<ServerContext, "mcpReq">): boolean {
  return elicitationOf(ctx) !== undefined;
}

/**
 * Whether this request comes back with an answer to a dialog: an echoed state, or input responses.
 * A request that does, from a client that says it cannot show one, is refused (tools.ts, MW03).
 */
export function answersADialog(ctx: Pick<ServerContext, "mcpReq">): boolean {
  return typeof ctx.mcpReq.requestState?.() === "string" || ctx.mcpReq.inputResponses !== undefined;
}

/**
 * Whether that dialog can be a form, the kind mailwarden puts. Per the spec an empty `elicitation`
 * object means form; one that names modes must name `form`. A client that offers only URL mode is
 * refused cleanly (in tools.ts), as `elicitInput` refuses it on 2025, instead of the SDK's -32021
 * protocol error for an input request the client did not declare (review of b9c4a2e).
 */
export function requestCanShowForm(ctx: Pick<ServerContext, "mcpReq">): boolean {
  return elicitationCanShowForm(elicitationOf(ctx));
}

/**
 * The same reading of a declared `elicitation` capability, wherever it came from: the request's
 * envelope on 2026-07-28, `getClientCapabilities()` on 2025. Pure, so the modes are a unit test.
 */
export function elicitationCanShowForm(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const modes = Object.keys(e);
  return modes.length === 0 || modes.includes("form");
}

/**
 * One tool call's view of its dialogs: the call's tool and arguments, the state the client echoed
 * (read and spent at most once), and the dialogs answered yes so far.
 */
export class DialogRound {
  private loaded?: Promise<{ state?: DialogState; expired: boolean }>;
  private readonly approvedNow: string[] = [];

  constructor(
    readonly tool: string,
    readonly args: unknown,
    private readonly ctx: ServerContext,
  ) {}

  private load(): Promise<{ state?: DialogState; expired: boolean }> {
    return (this.loaded ??= (async () => {
      const raw = this.ctx.mcpReq.requestState();
      // No verify hook is configured on the server, so the SDK hands over the raw wire string and
      // the check is here, where a failure can ask again instead of failing the call.
      if (typeof raw !== "string") return { expired: false };
      let state: unknown;
      try {
        state = await codec.verify(raw, this.ctx);
      } catch (err) {
        // The codec's reasons are fixed codes; only an expired state is worth telling apart.
        return { expired: err instanceof Error && err.message === "expired" };
      }
      // The tool check is a second line: every digest already names its tool (dialogMaterial), so a
      // state from another tool's dialog could not match one of these anyway.
      if (!isDialogState(state) || state.tool !== this.tool) return { expired: false };
      if (tooOld(state.at)) return { expired: true };
      if (!spend(state.nonce, state.at)) return { expired: false };
      return { state, expired: false };
    })());
  }

  /**
   * The dialog for this call: returns when it is answered yes, throws `declined_by_user` on a no,
   * and throws `NeedsConfirmation` when the question has to be put (again).
   */
  async confirm(message: string, binding?: unknown): Promise<true> {
    const digest = createHash("sha256").update(dialogMaterial(this.tool, this.args, message, binding)).digest("hex");
    const { state, expired } = await this.load();
    const answer = inputResponse(this.ctx.mcpReq.inputResponses, "confirm");
    if (expired && answer.kind !== "missing") {
      throw new ToolError(
        "declined_by_user",
        `The confirmation dialog was answered after more than ${DIALOG_TTL_SECONDS / 60} minutes, so there was no yes. ` +
          "Nothing was done; calling again puts the question again.",
        true,
      );
    }
    const verdict = roundVerdict(state, digest, answer);
    if (verdict === "approved") {
      if (!this.approvedNow.includes(digest)) this.approvedNow.push(digest);
      return true;
    }
    if (verdict === "declined") {
      throw new ToolError("declined_by_user", "The user did not confirm this action. Nothing was done.");
    }
    throw new NeedsConfirmation(message, digest);
  }

  /** The `input_required` result that puts `need`'s question, with a fresh single-use state. */
  async inputRequiredFor(need: NeedsConfirmation): Promise<InputRequiredResult> {
    const { state } = await this.load();
    const approved = [...new Set([...(state?.approved ?? []), ...this.approvedNow])];
    const requestState = await codec.mint(
      { v: 1, tool: this.tool, nonce: randomUUID(), approved, pending: need.digest, at: monotonic() },
      this.ctx,
    );
    return inputRequired({
      inputRequests: {
        confirm: inputRequired.elicit({ message: need.question, requestedSchema: CONFIRM_SCHEMA as never }),
      },
      requestState,
    });
  }
}

const rounds = new WeakMap<object, DialogRound>();

/** Called by `guarded()` for every tool call: the call's dialogs find their round through its context. */
export function beginRound(tool: string, args: unknown, ctx: ServerContext): DialogRound {
  const round = new DialogRound(tool, args, ctx);
  rounds.set(ctx, round);
  return round;
}

export function roundOf(ctx: ServerContext): DialogRound {
  const round = rounds.get(ctx);
  // A dialog reached outside guarded() would have no arguments to bind its answer to.
  if (!round) throw new Error("mailwarden: a confirmation dialog was reached outside a tool call.");
  return round;
}

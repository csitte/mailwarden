/**
 * How long one tool call may run before it stops and reports what it finished.
 *
 * A client gives up on a tool call after its own timeout, and then the answer is lost even where
 * the work was done: a `bulk_modify` that wrote its labels and was still reading them back for
 * `verify` returns nothing, and the model cannot tell which part happened. OpenClaw ends a call
 * after 60 seconds unless the server's `requestTimeoutMs` says otherwise (read 9 December 2026).
 * The default here stays well inside that, with room for the listing before and the answer after.
 *
 * Only the long loops check it: the label writes of a bulk change (between chunks of 1000), the
 * read-back of `verify` and of `undo`, and `bulk_unsubscribe`'s requests. What is left over is
 * reported as not attempted or not read, never dropped.
 */
import { CliError } from "./cli.js";

/** Seconds, when `MAILWARDEN_CALL_BUDGET` is unset. */
export const DEFAULT_CALL_BUDGET_SECONDS = 45;
const MIN_SECONDS = 10;
const MAX_SECONDS = 3600;

/**
 * `MAILWARDEN_CALL_BUDGET`: whole seconds from 10 to 3600; unset or empty is the default. Any other
 * value stops the start, as `MAILWARDEN_JOURNAL` does: a typo must not run as some other limit.
 */
export function resolveCallBudgetMs(env: NodeJS.ProcessEnv): number {
  const raw = env.MAILWARDEN_CALL_BUDGET?.trim();
  if (raw === undefined || raw === "") return DEFAULT_CALL_BUDGET_SECONDS * 1000;
  const seconds = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(seconds) || seconds < MIN_SECONDS || seconds > MAX_SECONDS) {
    throw new CliError(
      `MAILWARDEN_CALL_BUDGET is invalid (${env.MAILWARDEN_CALL_BUDGET}). Set it to whole seconds from ${MIN_SECONDS} to ${MAX_SECONDS}, or leave it unset (${DEFAULT_CALL_BUDGET_SECONDS}).`,
    );
  }
  return seconds * 1000;
}

/** The point in time a call stops at, and the clock it is read against (injected in tests). */
export interface Deadline {
  at: number;
  now: () => number;
  /** The budget it was made from, for the words of a report. */
  budgetMs: number;
}

export function deadlineIn(budgetMs: number, now: () => number = Date.now): Deadline {
  return { at: now() + budgetMs, now, budgetMs };
}

export function passed(d: Deadline | undefined): boolean {
  return d !== undefined && d.now() >= d.at;
}

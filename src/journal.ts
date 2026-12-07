/**
 * The change journal: a record, on this machine, of the label changes mailwarden made, so that
 * "undo what you did this morning" still works after the conversation that did it has ended.
 *
 * Opt-in (`MAILWARDEN_JOURNAL=1`), because it is local state beyond the token, which the design kept
 * to the token alone until 4 December 2026. What it keeps is the least an exact undo needs: message
 * and thread ids, label ids, a time and the tool's name. No subject, no sender, no text. Entries older
 * than 30 days are dropped when the server starts.
 *
 * Each entry holds the INVERSE of one tool call, built from the labels read just before the write
 * (see undo.ts for why swapping add and remove is not an inverse). Reverting is planned against the
 * labels as they are NOW, and a message whose labels no longer show the change — someone moved it
 * by hand since — is left alone and reported. That check is what makes an undo hours later safe;
 * `undo_bulk_modify`, which runs minutes later, does not need it.
 *
 * Pure planning (`planUndo`, `parseSince`, `parseJournal`) is separate from the file IO, as usual.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { CliError } from "./cli.js";
import type { UndoStep } from "./undo.js";

/** Days an entry is kept. */
export const JOURNAL_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One reversible operation, in the order it happened within its tool call. */
export type JournalOp =
  /** Label change: `add` the labels these messages lost, `remove` the ones they gained. */
  | ({ kind: "labels" } & UndoStep)
  /** The call trashed these messages of the thread (those not in the trash before): the inverse is untrash. */
  | { kind: "trashed"; threadId: string; messageIds: string[] }
  /** The call took these messages of the thread out of the trash: the inverse is trash. */
  | { kind: "untrashed"; threadId: string; messageIds: string[] };

export interface JournalEntry {
  at: string;
  tool: string;
  ops: JournalOp[];
  /** Changes made without a recorded inverse, said in words (too many messages, a read that failed). */
  notRecorded?: string[];
}

/**
 * `MAILWARDEN_JOURNAL=1` turns the journal on; unset, empty or `0` leaves it off. Any other value
 * stops the start, as with `MAILWARDEN_DRAFT_CONFIRM`: a value meant as "on" must not run as off.
 */
export function resolveJournal(env: NodeJS.ProcessEnv): boolean {
  const raw = env.MAILWARDEN_JOURNAL?.trim();
  if (raw === undefined || raw === "" || raw === "0") return false;
  if (raw === "1") return true;
  throw new CliError(`MAILWARDEN_JOURNAL is invalid (${env.MAILWARDEN_JOURNAL}). Set it to 1, or leave it unset.`);
}

// ---- Recording: one entry per tool call -------------------------------------------------------

interface Pending {
  tool: string;
  at: string;
  ops: JournalOp[];
  notRecorded: string[];
  suppressed: boolean;
}

const scope = new AsyncLocalStorage<Pending>();
let journalFile: string | undefined;
/** The prune started with the server; every append waits for it, so none lands in its gap. */
let pruning: Promise<void> = Promise.resolve();

/** Turn recording on for this process, writing to `file`; `undefined` turns it off (tests). */
export function setJournalFile(file: string | undefined): void {
  journalFile = file;
}

/**
 * Drop expired entries at start, in the background. The first tool call often comes at once, and an
 * entry appended between the prune's read and its rename would be lost; appends wait for it.
 */
export function startPrune(file: string): Promise<void> {
  pruning = pruneJournal(file).then(
    () => undefined,
    (err: Error) => console.error(`mailwarden: could not prune the change journal (${err.message}).`),
  );
  return pruning;
}

export function journalOn(): boolean {
  return journalFile !== undefined;
}

/**
 * Run one tool call, collecting what it changes, and append that as one entry when it ends —
 * also when it fails halfway, because the writes before the failure did happen.
 */
export async function runJournaled<T>(tool: string, fn: () => Promise<T>): Promise<T> {
  const file = journalFile;
  if (file === undefined) return fn();
  const pending: Pending = { tool, at: new Date().toISOString(), ops: [], notRecorded: [], suppressed: false };
  try {
    return await scope.run(pending, fn);
  } finally {
    if (pending.ops.length > 0 || pending.notRecorded.length > 0) {
      const entry: JournalEntry = {
        at: pending.at,
        tool,
        ops: pending.ops,
        ...(pending.notRecorded.length > 0 ? { notRecorded: pending.notRecorded } : {}),
      };
      try {
        await appendEntry(file, entry);
      } catch (err) {
        // The mailbox change happened; failing the call would hide it. Say it where the operator looks.
        console.error(`mailwarden: could not write the change journal (${(err as Error).message}); this change cannot be undone with undo_since.`);
      }
    }
  }
}

/** Run `fn` with recording off — for undo_since's own writes, which are not themselves recorded. */
export function withoutJournal<T>(fn: () => Promise<T>): Promise<T> {
  const p = scope.getStore();
  if (!p) return fn();
  return scope.run({ ...p, ops: [], notRecorded: [], suppressed: true }, fn);
}

/** Where a write records its inverse, or `undefined` when nothing is being recorded. */
export function recorder(): { ops: JournalOp[]; notRecorded: string[] } | undefined {
  const p = scope.getStore();
  return p && !p.suppressed ? p : undefined;
}

// ---- The file -------------------------------------------------------------------------------

export function journalPath(dir: string, account: string | null): string {
  return path.join(dir, account ? `journal.${account}.jsonl` : "journal.jsonl");
}

async function appendEntry(file: string, entry: JournalEntry): Promise<void> {
  await pruning;
  await fs.mkdir(path.dirname(file), { recursive: true });
  // One line per call, appended: two servers on the same account interleave whole lines.
  await fs.appendFile(file, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** One op in the form the planner expects; anything else would plan the wrong move or throw. */
function isOp(op: unknown): op is JournalOp {
  if (typeof op !== "object" || op === null) return false;
  const o = op as Record<string, unknown>;
  if (o.kind === "labels") return isStrings(o.add) && isStrings(o.remove) && isStrings(o.messageIds) && isStrings(o.threadIds);
  if (o.kind === "trashed" || o.kind === "untrashed") return typeof o.threadId === "string" && isStrings(o.messageIds);
  return false;
}

/**
 * Entries in the file, oldest first. A line that does not parse, or whose ops are not in the form
 * mailwarden writes, is skipped whole, not fatal: one bad line must not block every undo for 30 days.
 */
export function parseJournal(text: string): JournalEntry[] {
  const out: JournalEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as JournalEntry;
      if (
        typeof e === "object" && e !== null &&
        typeof e.at === "string" && typeof e.tool === "string" && !Number.isNaN(Date.parse(e.at)) &&
        Array.isArray(e.ops) && e.ops.every(isOp) &&
        (e.notRecorded === undefined || isStrings(e.notRecorded))
      ) {
        out.push(e);
      }
    } catch {
      // A torn last line from a crash; the rest stays readable.
    }
  }
  return out;
}

export function readJournal(file: string): JournalEntry[] {
  try {
    return parseJournal(readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Drop entries older than the retention, at start. Written to a temporary file and renamed, so a
 * crash leaves the old file or the new one, never half of one. This server's own appends wait for
 * it (`startPrune`); a line ANOTHER server on the same account appends in the moment between
 * reading and renaming is lost — one entry, once a start, and said here. Lines that do not
 * parse are dropped with the expired ones: they were skipped on every read already.
 */
export async function pruneJournal(file: string, now: number = Date.now()): Promise<number> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  const entries = parseJournal(text);
  const keep = entries.filter((e) => now - Date.parse(e.at) <= JOURNAL_RETENTION_DAYS * DAY_MS);
  const lines = text.split("\n").filter((l) => l.trim()).length;
  if (keep.length === lines) return 0;
  const tmp = `${file}.tmp.${process.pid}`;
  await fs.writeFile(tmp, keep.map((e) => JSON.stringify(e) + "\n").join(""), { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, file);
  return lines - keep.length;
}

// ---- Planning an undo (pure) ----------------------------------------------------------------

/**
 * `since` as the caller gives it: a duration back from now (`90m`, `3h`, `2d`) or an ISO 8601
 * time. Returns epoch ms, or throws a message fit for the caller.
 */
export function parseSince(since: string, now: number): number {
  const s = since.trim();
  const rel = /^(\d{1,5})\s*(m|min|h|d)$/i.exec(s);
  let at: number;
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    at = now - n * (unit === "d" ? DAY_MS : unit === "h" ? 3_600_000 : 60_000);
  } else {
    at = Date.parse(s);
    if (Number.isNaN(at)) {
      throw new Error(`since must be a duration like 90m, 3h or 2d, or an ISO 8601 time; got "${since}".`);
    }
  }
  if (at > now) throw new Error(`since lies in the future (${new Date(at).toISOString()}).`);
  return at;
}

export interface UndoPlanStep {
  add: string[];
  remove: string[];
  messageIds: string[];
  threadIds: string[];
}

export interface SinceUndoPlan {
  /**
   * Label changes to make, grouped by identical change. TRASH appears here only for a message
   * whose thread moves in part: the rest of that thread stays where it is.
   */
  steps: UndoPlanStep[];
  /** Threads to take out of the trash, and to put back in it, as a whole. */
  untrash: string[];
  trash: string[];
  /**
   * Messages whose labels show neither the recorded change nor the state before it: changed since,
   * by hand or otherwise, and left alone.
   */
  changedSince: string[];
  /**
   * Messages already showing the state from before every recorded change to them — undone earlier,
   * or set back by hand. Nothing to do. Labels cannot tell those two apart, so the name does not try.
   */
  alreadyBack: string[];
  /** Messages that could not be read now (deleted, or the read failed): left alone. */
  unreadable: string[];
}

/**
 * Plan the undo of `entries` (oldest first) against `current`, every involved message's labels as
 * read now, and `threadOf`, the thread each of those messages is in. Entries are reverted newest first on a simulated copy, each operation only where the
 * message still shows it; the result is the net difference between the simulation and now, so a
 * message touched by several entries gets one change.
 */
export function planUndo(
  entries: JournalEntry[],
  current: Map<string, string[]>,
  threadOf: Map<string, string>,
): SinceUndoPlan {
  const sim = new Map<string, Set<string>>();
  for (const [id, labels] of current) sim.set(id, new Set(labels));
  const changedSince = new Set<string>();
  const unreadable = new Set<string>();
  // Messages with at least one change still to revert, and with at least one change already back.
  const pending = new Set<string>();
  const back = new Set<string>();

  const ops = entries.flatMap((e) => e.ops);
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op.kind === "labels") {
      for (const id of op.messageIds) {
        const labels = sim.get(id);
        if (!labels) {
          unreadable.add(id);
          continue;
        }
        // Still applied: every gained label still there, every lost label still gone.
        if (op.remove.every((l) => labels.has(l)) && op.add.every((l) => !labels.has(l))) {
          for (const l of op.remove) labels.delete(l);
          for (const l of op.add) labels.add(l);
          pending.add(id);
        } else if (op.add.every((l) => labels.has(l)) && op.remove.every((l) => !labels.has(l))) {
          // Already as before the change: the inverse holds, the simulation needs nothing.
          back.add(id);
        } else {
          changedSince.add(id);
        }
      }
    } else {
      const want = op.kind === "trashed"; // trashed -> it must still be in the trash to untrash
      const present = op.messageIds.filter((id) => sim.has(id));
      for (const id of op.messageIds) if (!sim.has(id)) unreadable.add(id);
      if (present.length === 0) continue;
      if (present.every((id) => sim.get(id)!.has("TRASH") === want)) {
        for (const id of present) {
          if (want) sim.get(id)!.delete("TRASH");
          else sim.get(id)!.add("TRASH");
          pending.add(id);
        }
      } else if (present.every((id) => sim.get(id)!.has("TRASH") !== want)) {
        for (const id of present) back.add(id);
      } else {
        for (const id of present) changedSince.add(id);
      }
    }
  }

  // TRASH moves by thread (trash/untrash) when every message of the thread that could move does,
  // and by message otherwise, so a message the change did not move stays where it is.
  const untrash = new Set<string>();
  const trash = new Set<string>();
  const out = new Map<string, { want: number; all: number }>();
  const into = new Map<string, { want: number; all: number }>();
  for (const [id, now] of current) {
    const thread = threadOf.get(id) ?? "";
    if (!thread) continue;
    const inTrash = now.includes("TRASH");
    const wants = sim.get(id)!.has("TRASH");
    const tally = inTrash ? out : into;
    const t = tally.get(thread) ?? { want: 0, all: 0 };
    t.all++;
    if (wants !== inTrash) t.want++;
    tally.set(thread, t);
  }
  for (const [thread, t] of out) if (t.want > 0 && t.want === t.all) untrash.add(thread);
  for (const [thread, t] of into) if (t.want > 0 && t.want === t.all) trash.add(thread);

  const groups = new Map<string, UndoPlanStep>();
  for (const [id, now] of current) {
    const after = sim.get(id)!;
    const before = new Set(now);
    const thread = threadOf.get(id) ?? "";
    const byThread = thread !== "" && (before.has("TRASH") ? untrash.has(thread) : trash.has(thread));
    const keep = (l: string) => l !== "TRASH" || (!byThread && thread !== "");
    const add = [...after].filter((l) => !before.has(l) && keep(l)).sort();
    const remove = [...before].filter((l) => !after.has(l) && keep(l)).sort();
    if (add.length === 0 && remove.length === 0) continue;
    const key = JSON.stringify([add, remove]);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { add, remove, messageIds: [], threadIds: [] }));
    g.messageIds.push(id);
    if (thread && !g.threadIds.includes(thread)) g.threadIds.push(thread);
  }
  return {
    steps: [...groups.values()],
    untrash: [...untrash],
    trash: [...trash],
    changedSince: [...changedSince].filter((id) => !unreadable.has(id)),
    alreadyBack: [...back].filter((id) => !pending.has(id) && !changedSince.has(id) && !unreadable.has(id)),
    unreadable: [...unreadable],
  };
}

/** Every thread and message an entry list names — what has to be read before planning. */
export function involved(entries: JournalEntry[]): { threadIds: string[]; messageIds: string[] } {
  const threads = new Set<string>();
  const messages = new Set<string>();
  for (const e of entries) {
    for (const op of e.ops) {
      if (op.kind === "labels") op.threadIds.forEach((t) => threads.add(t));
      else threads.add(op.threadId);
      op.messageIds.forEach((m) => messages.add(m));
    }
  }
  return { threadIds: [...threads], messageIds: [...messages] };
}

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  involved,
  journalPath,
  parseJournal,
  parseSince,
  planUndo,
  pruneJournal,
  startPrune,
  readJournal,
  recorder,
  resolveJournal,
  runJournaled,
  setJournalFile,
  withoutJournal,
  type JournalEntry,
} from "../src/journal.js";

const NOW = Date.parse("2026-12-04T18:00:00Z");

afterEach(() => setJournalFile(undefined));

describe("resolveJournal", () => {
  it("is on only for 1, off for unset, empty and 0", () => {
    expect(resolveJournal({ MAILWARDEN_JOURNAL: "1" })).toBe(true);
    expect(resolveJournal({ MAILWARDEN_JOURNAL: " 1 " })).toBe(true);
    expect(resolveJournal({})).toBe(false);
    expect(resolveJournal({ MAILWARDEN_JOURNAL: "" })).toBe(false);
    expect(resolveJournal({ MAILWARDEN_JOURNAL: "0" })).toBe(false);
  });

  it("stops the start on any other value, rather than read an intended on as off", () => {
    for (const v of ["true", "yes", "on", "2"]) {
      expect(() => resolveJournal({ MAILWARDEN_JOURNAL: v })).toThrow(/MAILWARDEN_JOURNAL is invalid/);
    }
  });
});

describe("parseSince", () => {
  it("reads durations back from now", () => {
    expect(parseSince("90m", NOW)).toBe(NOW - 90 * 60_000);
    expect(parseSince("3h", NOW)).toBe(NOW - 3 * 3_600_000);
    expect(parseSince("2d", NOW)).toBe(NOW - 2 * 86_400_000);
    expect(parseSince("15 min", NOW)).toBe(NOW - 15 * 60_000);
  });

  it("reads an ISO time", () => {
    expect(parseSince("2026-12-04T08:00:00Z", NOW)).toBe(Date.parse("2026-12-04T08:00:00Z"));
  });

  it("refuses the future and what it cannot read", () => {
    expect(() => parseSince("2026-12-05T08:00:00Z", NOW)).toThrow(/future/);
    expect(() => parseSince("this morning", NOW)).toThrow(/duration like 90m/);
    expect(() => parseSince("-3h", NOW)).toThrow();
  });
});

describe("parseJournal", () => {
  it("skips a torn last line and malformed entries, keeps the rest", () => {
    const good: JournalEntry = { at: "2026-12-04T09:00:00.000Z", tool: "archive", ops: [] };
    const text = [JSON.stringify(good), '{"at":"nope","tool":"x","ops":[]}', '{"tool":"x"}', '{"at":"2026-12-04T10:00'].join("\n");
    expect(parseJournal(text)).toEqual([good]);
  });

  it("skips a whole line whose ops are not in the form mailwarden writes", () => {
    const at = "2026-12-04T09:00:00.000Z";
    const good: JournalEntry = {
      at,
      tool: "trash",
      ops: [
        { kind: "trashed", threadId: "t1", messageIds: ["m1"] },
        { kind: "labels", add: ["INBOX"], remove: [], messageIds: ["m1"], threadIds: ["t1"] },
      ],
    };
    const bad = [
      { at, tool: "x", ops: [{ kind: "moved", threadId: "t1", messageIds: ["m1"] }] }, // unknown kind
      { at, tool: "x", ops: [null] },
      { at, tool: "x", ops: [{ kind: "trashed", threadId: "t1" }] }, // no messageIds
      { at, tool: "x", ops: [{ kind: "labels", add: "INBOX", remove: [], messageIds: ["m1"], threadIds: ["t1"] }] },
      { at, tool: "x", ops: [{ kind: "labels", add: [1], remove: [], messageIds: ["m1"], threadIds: ["t1"] }] },
      { at, tool: "x", ops: [], notRecorded: "text" },
      null,
    ];
    const text = [JSON.stringify(good), ...bad.map((b) => JSON.stringify(b))].join("\n");
    const parsed = parseJournal(text);
    expect(parsed).toEqual([good]);
    // What used to throw on a malformed op now plans without it.
    expect(() => involved(parsed)).not.toThrow();
  });
});

const labels = (add: string[], remove: string[], messageIds: string[], threadIds: string[]) =>
  ({ kind: "labels", add, remove, messageIds, threadIds }) as const;
const entry = (at: string, tool: string, ops: JournalEntry["ops"]): JournalEntry => ({ at, tool, ops });
const map = (o: Record<string, string[]>) => new Map(Object.entries(o));

describe("planUndo", () => {
  it("reverts an archive where the message is still archived", () => {
    // archive: lost INBOX -> inverse adds INBOX back
    const e = entry("2026-12-04T09:00:00Z", "archive", [labels(["INBOX"], [], ["m1", "m2"], ["t1"])]);
    const plan = planUndo([e], map({ m1: [], m2: ["STARRED"] }), map({ m1: "t1", m2: "t1" }));
    expect(plan.steps).toEqual([{ add: ["INBOX"], remove: [], messageIds: ["m1", "m2"], threadIds: ["t1"] }]);
    expect(plan.changedSince).toEqual([]);
  });

  it("counts as already back a message set back by hand, and leaves it alone", () => {
    const e = entry("2026-12-04T09:00:00Z", "archive", [labels(["INBOX"], [], ["m1", "m2"], ["t1", "t2"])]);
    // m2 was moved back to the inbox by hand since.
    const plan = planUndo([e], map({ m1: [], m2: ["INBOX"] }), map({ m1: "t1", m2: "t2" }));
    expect(plan.steps).toEqual([{ add: ["INBOX"], remove: [], messageIds: ["m1"], threadIds: ["t1"] }]);
    expect(plan.changedSince).toEqual([]);
    expect(plan.alreadyBack).toEqual(["m2"]);
  });

  it("leaves alone a message that shows neither the change nor the state before it", () => {
    // The change took Label_7 off and put Label_21 on; since then Label_7 came back by hand,
    // Label_21 stayed. Reverting would be a guess.
    const e = entry("2026-12-04T09:00:00Z", "modify_labels", [labels(["Label_7"], ["Label_21"], ["m1"], ["t1"])]);
    const plan = planUndo([e], map({ m1: ["Label_7", "Label_21"] }), map({ m1: "t1" }));
    expect(plan.steps).toEqual([]);
    expect(plan.changedSince).toEqual(["m1"]);
    expect(plan.alreadyBack).toEqual([]);
  });

  it("reverts several changes to one message newest first, as one net change", () => {
    const e1 = entry("2026-12-04T09:00:00Z", "archive", [labels(["INBOX"], [], ["m1"], ["t1"])]);
    // later: a label added and UNREAD removed
    const e2 = entry("2026-12-04T10:00:00Z", "modify_labels", [labels(["UNREAD"], ["Label_9"], ["m1"], ["t1"])]);
    const plan = planUndo([e1, e2], map({ m1: ["Label_9"] }), map({ m1: "t1" }));
    expect(plan.steps).toEqual([{ add: ["INBOX", "UNREAD"], remove: ["Label_9"], messageIds: ["m1"], threadIds: ["t1"] }]);
  });

  it("judges each change on its own when a newer one was overridden", () => {
    const e1 = entry("2026-12-04T09:00:00Z", "archive", [labels(["INBOX"], [], ["m1"], ["t1"])]);
    const e2 = entry("2026-12-04T10:00:00Z", "modify_labels", [labels([], ["Label_9"], ["m1"], ["t1"])]);
    // Label_9 was removed by hand: the newer change no longer shows; the archive still does.
    const plan = planUndo([e1, e2], map({ m1: [] }), map({ m1: "t1" }));
    expect(plan.changedSince).toEqual([]);
    // m1 still has a change to revert, so it is not "already back" as a whole.
    expect(plan.alreadyBack).toEqual([]);
    expect(plan.steps).toEqual([{ add: ["INBOX"], remove: [], messageIds: ["m1"], threadIds: ["t1"] }]);
  });

  it("is a no-op the second time, and says the change is already back", () => {
    const e = entry("2026-12-04T09:00:00Z", "archive", [labels(["INBOX"], [], ["m1"], ["t1"])]);
    const plan = planUndo([e], map({ m1: ["INBOX"] }), map({ m1: "t1" }));
    expect(plan.steps).toEqual([]);
    expect(plan.changedSince).toEqual([]);
    expect(plan.alreadyBack).toEqual(["m1"]);
  });

  it("a message with one change back and one changed since is changed since, not back", () => {
    const e1 = entry("2026-12-04T09:00:00Z", "archive", [labels(["INBOX"], [], ["m1"], ["t1"])]);
    const e2 = entry("2026-12-04T10:00:00Z", "modify_labels", [labels(["Label_7"], ["Label_21"], ["m1"], ["t1"])]);
    // e2 half undone by hand (Label_7 back, Label_21 still on); e1 back (INBOX there).
    const plan = planUndo([e1, e2], map({ m1: ["INBOX", "Label_7", "Label_21"] }), map({ m1: "t1" }));
    expect(plan).toMatchObject({ steps: [], changedSince: ["m1"], alreadyBack: [] });
  });

  it("untrashes a thread the change trashed, while it is still in the trash", () => {
    const e = entry("2026-12-04T09:00:00Z", "trash", [{ kind: "trashed", threadId: "t1", messageIds: ["m1", "m2"] }]);
    const plan = planUndo([e], map({ m1: ["TRASH"], m2: ["TRASH"] }), map({ m1: "t1", m2: "t1" }));
    expect(plan).toMatchObject({ untrash: ["t1"], trash: [], steps: [], changedSince: [] });
  });

  it("does not untrash a thread someone took out of the trash since", () => {
    const e = entry("2026-12-04T09:00:00Z", "trash", [{ kind: "trashed", threadId: "t1", messageIds: ["m1"] }]);
    const plan = planUndo([e], map({ m1: ["INBOX"] }), map({ m1: "t1" }));
    expect(plan).toMatchObject({ untrash: [], changedSince: [], alreadyBack: ["m1"] });
  });

  it("leaves a thread alone when only part of what was trashed is back out", () => {
    const e = entry("2026-12-04T09:00:00Z", "trash", [{ kind: "trashed", threadId: "t1", messageIds: ["m1", "m2"] }]);
    const plan = planUndo([e], map({ m1: ["TRASH"], m2: [] }), map({ m1: "t1", m2: "t1" }));
    expect(plan).toMatchObject({ untrash: [], steps: [], changedSince: ["m1", "m2"], alreadyBack: [] });
  });

  it("puts back in the trash a thread the change took out", () => {
    const e = entry("2026-12-04T09:00:00Z", "untrash", [{ kind: "untrashed", threadId: "t1", messageIds: ["m1"] }]);
    expect(planUndo([e], map({ m1: ["INBOX"] }), map({ m1: "t1" }))).toMatchObject({ trash: ["t1"], untrash: [] });
  });

  it("never moves TRASH as a label: trash and labels in one thread stay apart", () => {
    const e = entry("2026-12-04T09:00:00Z", "trash", [
      labels(["INBOX"], [], ["m1"], ["t1"]),
      { kind: "trashed", threadId: "t1", messageIds: ["m1"] },
    ]);
    const plan = planUndo([e], map({ m1: ["TRASH"] }), map({ m1: "t1" }));
    expect(plan.untrash).toEqual(["t1"]);
    expect(plan.steps).toEqual([{ add: ["INBOX"], remove: [], messageIds: ["m1"], threadIds: ["t1"] }]);
  });

  it("moves TRASH by message when only part of the thread moves", () => {
    const e = entry("2026-12-04T09:00:00Z", "untrash", [{ kind: "untrashed", threadId: "t1", messageIds: ["m1"] }]);
    const plan = planUndo([e], map({ m1: [], m2: [] }), map({ m1: "t1", m2: "t1" }));
    expect(plan).toMatchObject({ trash: [], untrash: [] });
    expect(plan.steps).toEqual([{ add: ["TRASH"], remove: [], messageIds: ["m1"], threadIds: ["t1"] }]);
  });

  it("reports messages it cannot read now and does not guess for them", () => {
    const e = entry("2026-12-04T09:00:00Z", "archive", [labels(["INBOX"], [], ["m1", "gone"], ["t1"])]);
    const plan = planUndo([e], map({ m1: [] }), map({ m1: "t1" }));
    expect(plan.unreadable).toEqual(["gone"]);
    expect(plan.steps[0].messageIds).toEqual(["m1"]);
  });
});

describe("the journal file", () => {
  const dir = () => mkdtempSync(path.join(os.tmpdir(), "mw-journal-"));

  it("names one file per account", () => {
    expect(journalPath("/x", null)).toBe(path.join("/x", "journal.jsonl"));
    expect(journalPath("/x", "work")).toBe(path.join("/x", "journal.work.jsonl"));
  });

  it("appends one entry per tool call, with ids and labels only", async () => {
    const file = path.join(dir(), "journal.jsonl");
    setJournalFile(file);
    await runJournaled("archive", async () => {
      recorder()!.ops.push(labels(["INBOX"], [], ["m1"], ["t1"]));
      recorder()!.ops.push(labels(["INBOX"], [], ["m2"], ["t2"]));
    });
    await runJournaled("search", async () => undefined);
    const entries = readJournal(file);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ tool: "archive", ops: [{ messageIds: ["m1"] }, { messageIds: ["m2"] }] });
    expect(Object.keys(entries[0]).sort()).toEqual(["at", "ops", "tool"]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("records what a call changed before it failed", async () => {
    const file = path.join(dir(), "journal.jsonl");
    setJournalFile(file);
    await expect(
      runJournaled("bulk_modify", async () => {
        recorder()!.ops.push(labels(["INBOX"], [], ["m1"], ["t1"]));
        throw new Error("quota");
      }),
    ).rejects.toThrow("quota");
    expect(readJournal(file)).toHaveLength(1);
  });

  it("records nothing inside withoutJournal, and nothing at all when off", async () => {
    const file = path.join(dir(), "journal.jsonl");
    setJournalFile(file);
    await runJournaled("undo_since", () =>
      withoutJournal(async () => {
        expect(recorder()).toBeUndefined();
      }),
    );
    setJournalFile(undefined);
    await runJournaled("archive", async () => expect(recorder()).toBeUndefined());
    expect(readJournal(file)).toEqual([]);
  });

  it("prunes entries older than 30 days and keeps the rest", async () => {
    const file = path.join(dir(), "journal.jsonl");
    const old = entry(new Date(NOW - 31 * 86_400_000).toISOString(), "archive", []);
    const fresh = entry(new Date(NOW - 29 * 86_400_000).toISOString(), "archive", []);
    writeFileSync(file, [old, fresh].map((e) => JSON.stringify(e) + "\n").join(""));
    expect(await pruneJournal(file, NOW)).toBe(1);
    expect(readJournal(file)).toEqual([fresh]);
    expect(await pruneJournal(file, NOW)).toBe(0);
    expect(readFileSync(file, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
  });

  it("keeps an entry appended while the start's prune runs", async () => {
    const file = path.join(dir(), "journal.jsonl");
    const old = entry(new Date(Date.now() - 31 * 86_400_000).toISOString(), "archive", []);
    // Many lines, so the prune's read, write and rename take a while.
    const fresh = Array.from({ length: 2000 }, () => entry(new Date().toISOString(), "archive", []));
    writeFileSync(file, [old, ...fresh].map((e) => JSON.stringify(e) + "\n").join(""));
    setJournalFile(file);
    const pruned = startPrune(file);
    await runJournaled("archive", async () => {
      recorder()!.ops.push({ kind: "labels", add: ["INBOX"], remove: [], messageIds: ["m1"], threadIds: ["t1"] });
    });
    await pruned;
    setJournalFile(undefined);
    const after = readJournal(file);
    expect(after).toHaveLength(2001);
    expect(after.at(-1)!.ops[0]).toMatchObject({ messageIds: ["m1"] });
  });

  it("reads a missing file as empty", async () => {
    const file = path.join(dir(), "none.jsonl");
    expect(readJournal(file)).toEqual([]);
    expect(await pruneJournal(file, NOW)).toBe(0);
  });
});

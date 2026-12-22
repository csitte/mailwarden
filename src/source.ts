/**
 * Where the tools get their mailbox: Google, through the stored authorization — or, after
 * `enterDemoMode()`, the in-memory demo mailbox. One switch for the whole process, set once at
 * startup by `--demo` and never turned back, so no call can reach Google in a run that started as
 * a demo, and no demo answer can appear in a run that did not.
 */
import { getAuth } from "./auth.js";
import { Gmail } from "./gmail.js";
import { createDemoMailbox, demoUnsubscribeDeps, type DemoMailbox } from "./demo-api.js";
import { defaultUnsubscribeDeps, type UnsubscribeDeps } from "./unsubscribe.js";
import { ImapMailbox, type ImapAccount } from "./imap/mailbox.js";

let demo: DemoMailbox | undefined;
let imap: { name: string; account: ImapAccount; writable: boolean } | undefined;

/**
 * Serve the IMAP account `name` from now on (`MAILWARDEN_IMAP`). Set once at startup, before any
 * call, and never turned back: a run that serves an IMAP mailbox never opens a Google token.
 */
export function enterImapMode(name: string, account: ImapAccount, writable: boolean): void {
  imap = { name, account, writable };
}

/** The IMAP account this process serves, or `undefined` when it serves Gmail or the demo. */
export function imapMode(): string | undefined {
  return imap?.name;
}

/** Serve the demo mailbox from now on. Idempotent: the mailbox is created once per process. */
export function enterDemoMode(now: number = Date.now()): DemoMailbox {
  demo ??= createDemoMailbox(now);
  return demo;
}

/** Whether this process serves the demo mailbox. */
export function demoMode(): boolean {
  return demo !== undefined;
}

/** A Gmail client for one call: fresh auth per call for Google, the one mailbox for the demo. */
export async function gmailClient(): Promise<Gmail> {
  if (demo) return new Gmail(demo.api());
  // One connection per call, opened on the first request and closed after the last. Flags are read
  // live by every call; headers, which IMAP never changes, stay in memory (src/imap/mailbox.ts).
  if (imap) return new Gmail(new ImapMailbox(imap.account, { writable: imap.writable }).api());
  return new Gmail(await getAuth(false));
}

/** The network the unsubscribe tools use: the real one, or the demo's, which never leaves. */
export function unsubscribeDeps(): UnsubscribeDeps {
  return demo ? demoUnsubscribeDeps : defaultUnsubscribeDeps;
}

/** Tests only: leave demo mode again. */
export function leaveDemoModeForTests(): void {
  demo = undefined;
  imap = undefined;
}

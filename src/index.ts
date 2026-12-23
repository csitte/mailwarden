#!/usr/bin/env node
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerTools, servedTiers } from "./tools.js";
import { registerPrompts } from "./prompts.js";
import { demoMode, enterDemoMode } from "./source.js";
import {
  getAuth,
  hasModifyScope,
  readGrantedScopes,
  activeAccount,
  revokeStoredToken,
  tokenPath,
  CRED_PATH,
} from "./auth.js";
import { Gmail } from "./gmail.js";
import { sweepSnoozed } from "./snooze.js";
import { enterImapMode, gmailClient } from "./source.js";
import { imapAccountName, loadImapAccount, readSetupArgs, runImapSetup } from "./imap/config.js";
import { applyImapToolDefault, resolveImapTiers, runImapDoctor } from "./imap/doctor.js";
import { setTrustedAuthservId } from "./authentication.js";
import { startHttp } from "./http.js";
import { resolveEnabledTiers, scopeGapMessage, serverInstructions } from "./tiers.js";
import { checkServerEnv } from "./server-env.js";
import { runDoctor } from "./doctor.js";
import { resolveAttachDir } from "./attach.js";
import { readToolsArg, serverConfigHint, tiersConfigured, toolsValue } from "./onboarding.js";
import {
  chooseTiers,
  credentialsAbsent,
  defaultGuideDeps,
  guideToCredentials,
  interactiveTerminal,
  terminalPrompter,
} from "./onboarding-io.js";
import {
  CliError,
  debugEnabled,
  demoRequested,
  manualRequested,
  findStrayPositional,
  helpFooter,
  readAccountArg,
  resolveMode,
} from "./cli.js";

const VERSION: string = createRequire(import.meta.url)("../package.json").version;

/**
 * Report a gap between the granted scopes and the enabled tiers, once, at startup.
 *
 * Fired after `connect()` on stdio and before `startHttp()` in HTTP mode — that call does not
 * return while the server is listening, so there is no "after" there to fire from.
 *
 * Registration cannot do this. `hasFilterScope()` reads the token synchronously and never decrypts,
 * so it returns `undefined` for every passphrase-encrypted deployment — which then advertises its full tier
 * surface and discovers the gap only when Google refuses a call. This read is asynchronous and can
 * decrypt, so it sees what the token really carries and can say so in advance.
 *
 * Deliberately not awaited by the caller: a client gives the server a fixed window to finish its
 * handshake, and a diagnostic must never compete with it. Never throws, for the same reason a
 * warning must not be able to break a server that works.
 */
async function warnAboutScopeGap(): Promise<void> {
  try {
    const granted = await readGrantedScopes();
    // `known: false` is not a gap — no token, an encrypted one with no passphrase in the
    // environment, or one written before scopes were recorded. `--check` tells those apart and
    // says what to do; guessing here would produce a false alarm on a healthy setup.
    if (!granted.known) return;
    const account = activeAccount();
    const message = scopeGapMessage(
      granted.scopes,
      servedTiers(),
      `mailwarden --auth${account ? ` --account ${account}` : ""}`,
    );
    if (message) console.error(`mailwarden: ${message}`);
  } catch {
    // A diagnostic that fails stays silent; the call it warns about will still report for itself.
  }
}

/**
 * Said first, before anything about the tools: an assistant that reports on this mailbox must not
 * let anyone think it is theirs.
 */
const DEMO_INSTRUCTIONS =
  "DEMO MODE: this server is connected to an invented mailbox (you@example.com) held in memory, not to Gmail. " +
  "Nothing it does reaches Google or any other server, and every change to this mailbox is gone when the server stops; " +
  "only a file a tool writes to disk (download_attachment, export_thread) stays. " +
  "When you report on this mail, say that it is demo mail. ";

function makeServer(): McpServer {
  // `instructions` is what a tool-search client reads at session start to decide whether to look
  // for our tools at all — derived from the same tier set that decides which tools get registered.
  const server = new McpServer(
    { name: "mailwarden", version: VERSION },
    { instructions: (demoMode() ? DEMO_INSTRUCTIONS : "") + serverInstructions(servedTiers()) },
  );
  registerTools(server);
  registerPrompts(server, servedTiers());
  return server;
}

/**
 * stdio through the SDK's serving entry, which picks the protocol era from the client's opening: a
 * `server/discover` gets 2026-07-28, where the confirmation dialog travels as `input_required`
 * (src/dialog.ts); an `initialize` gets the 2025 revisions and the push-style dialog as before.
 * One server instance per connection, plus one for a `server/discover` probe the client then drops.
 */
function serveOnStdio(): void {
  serveStdio(() => makeServer(), {
    onerror: (err) => {
      if (debugEnabled(process.env)) console.error("mailwarden (stdio):", err);
    },
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  // Resolve an explicit `--account <name>` once and make it the account for this WHOLE invocation
  // (so --auth, --check, --sweep and the running server all agree). Setting the env is the single
  // source of truth downstream (activeAccount/tokenPath/getAuth/runDoctor all read it). The value
  // is stored RAW and validated below — the doctor must be able to *report* a malformed name
  // instead of being pre-empted by a throw.
  const accountArg = readAccountArg(args);
  if (accountArg !== undefined) process.env.MAILWARDEN_ACCOUNT = accountArg;
  // `--tools <list>` the same way, for MAILWARDEN_TOOLS: one value for the consent and the server.
  const toolsArg = readToolsArg(args);
  if (toolsArg !== undefined) process.env.MAILWARDEN_TOOLS = toolsArg;

  // `--imap-setup <name>`: store an IMAP account (host, user; the password in the OS keystore).
  // A mode of its own, before everything that is about Google.
  if (args.includes("--imap-setup")) {
    await runImapSetup(readSetupArgs(args));
    return;
  }

  const mode = resolveMode(args);
  // Refused next to any mode but `--auth`, so it is read before `--demo` and `--check` take over.
  const manual = manualRequested(args, mode);

  // `--demo`: an invented mailbox in memory instead of Google. Decided before anything reads a
  // token, so a demo run never opens one; `demoRequested` refuses `--account` and every mode that
  // acts on a real authorization.
  if (demoRequested(args)) {
    enterDemoMode();
    // A bad MAILWARDEN_TOOLS or other server switch fails at start, as in every mode.
    // MAILWARDEN_ATTACH_DIR is not read: the demo attaches no file from the disk.
    checkServerEnv(process.env);
    if (mode === "http") {
      await startHttp(makeServer);
      return;
    }
    serveOnStdio();
    console.error("mailwarden MCP server running on stdio — DEMO: an invented mailbox in memory; nothing reaches Gmail.");
    return;
  }

  // `MAILWARDEN_IMAP=<name>`: an IMAP mailbox (GMX and the like) instead of Gmail. Decided before
  // anything reads a Google token, so such a run never opens one.
  const imapName = imapAccountName(process.env);
  if (imapName !== undefined) {
    if (mode !== "serve" && mode !== "http" && mode !== "sweep" && mode !== "check") {
      throw new CliError(`MAILWARDEN_IMAP serves an IMAP mailbox; --auth and --revoke are for Gmail. Unset MAILWARDEN_IMAP for them.`);
    }
    if (accountArg !== undefined || process.env.MAILWARDEN_ACCOUNT) {
      throw new CliError("MAILWARDEN_IMAP and MAILWARDEN_ACCOUNT name two different mailboxes; set only one.");
    }
    if (mode === "check") {
      process.exitCode = await runImapDoctor(imapName);
      return;
    }
    // No MAILWARDEN_TOOLS: the read tier (the Gmail default holds filters, which IMAP lacks).
    applyImapToolDefault(process.env);
    const imapTiers = resolveImapTiers(process.env);
    const imapAccount = loadImapAccount(imapName);
    enterImapMode(imapName, imapAccount, imapTiers.has("manage"));
    setTrustedAuthservId(imapAccount.authservId);
    if (mode === "sweep") {
      if (!imapTiers.has("manage")) throw new CliError("--sweep moves mail back to the inbox and needs the manage tier (MAILWARDEN_TOOLS=read,manage).");
      const res = await sweepSnoozed(await gmailClient());
      const failNote = res.failedCount ? ` (${res.failedCount} message(s) failed — label kept)` : "";
      console.error(`mailwarden: sweep (IMAP "${imapName}"): ${res.wokenCount} thread(s) resurfaced.${failNote}`);
      return;
    }
    checkServerEnv(process.env);
    if (mode === "http") {
      await startHttp(makeServer);
      return;
    }
    serveOnStdio();
    console.error(`mailwarden MCP server running on stdio — IMAP account "${imapName}"${imapTiers.has("manage") ? "" : ", read-only"}.`);
    if (process.env.MAILWARDEN_AUTO_SWEEP === "1") {
      if (imapTiers.has("manage")) autoSweep(gmailClient);
      else console.error("mailwarden: MAILWARDEN_AUTO_SWEEP is on but the IMAP mailbox is served read-only, so no sweep runs. Add manage to MAILWARDEN_TOOLS.");
    }
    return;
  }

  // Setup doctor first: it diagnoses a malformed MAILWARDEN_ACCOUNT / MAILWARDEN_TOOLS itself
  // (with a formatted report) rather than crashing on the misconfiguration it exists to explain.
  if (mode === "check") {
    process.exitCode = await runDoctor();
    return;
  }

  // Every other mode: fail fast on a misconfigured environment. MAILWARDEN_TOOLS must be validated
  // here too — in --http, registration otherwise runs per-request and a bad value would hang the
  // first request instead of failing at boot.
  // The same for MAILWARDEN_ATTACH_DIR, which only the drafts tier reads.
  if (resolveEnabledTiers(process.env).has("drafts")) resolveAttachDir(process.env);
  const account = activeAccount();

  // One-time interactive OAuth consent. Named accounts go via `--account <name>` (→ token.<name>.json);
  // otherwise MAILWARDEN_ACCOUNT / the default token.json.
  if (mode === "auth") {
    // A bare positional (e.g. `mailwarden --auth work`) is almost certainly a forgotten `--account`;
    // refuse it rather than silently authorizing — and overwriting — the DEFAULT token.
    // `!== undefined`, not truthiness: an EMPTY positional (`--auth "$UNSET"`) is present
    // and must be refused — the same falsy-empty accident fixed in readAccountArg.
    const stray = findStrayPositional(args);
    if (stray !== undefined) {
      throw new CliError(
        `Unexpected argument '${stray}'. To authorize a named account use: mailwarden --auth --account <name>.`,
      );
    }
    // `--force` deliberately replaces a token that belongs to a DIFFERENT mailbox. Without it,
    // that case aborts before anything is written (auth.ts, tokenOverwriteVerdict).
    const force = args.includes("--force");
    // A person at the terminal is guided (ROADMAP Next 9): to a credentials.json when there is
    // none, then to a choice of tiers when nothing configured them. Through a pipe nothing is
    // asked; the run reports what is missing, as before.
    if (interactiveTerminal()) {
      const prompter = terminalPrompter();
      if (await credentialsAbsent(CRED_PATH)) {
        if (!(await guideToCredentials(CRED_PATH, defaultGuideDeps(prompter)))) {
          throw new CliError("Setup stopped before an OAuth client was saved. Run `mailwarden --auth` again to continue.");
        }
      }
      if (!tiersConfigured(process.env)) {
        const tiers = await chooseTiers(prompter);
        if (!tiers) throw new CliError("Setup stopped before the tools were chosen; nothing was authorized.");
        process.env.MAILWARDEN_TOOLS = toolsValue(tiers);
      }
    }
    const client = await getAuth(true, { force, manual });
    // Prove the credential works end-to-end before declaring success — catches a
    // consent that completed but can't actually call Gmail (wrong scope, etc.).
    try {
      const { emailAddress } = await new Gmail(client).getProfile();
      const label = account ? ` (account: ${account})` : "";
      // Name the file, not just the address. "authorized as X" was formally true even when the
      // token landed in another mailbox's file — the report that could not show the accident.
      console.error(
        `✓ mailwarden authorized as ${emailAddress}${label} — refresh token stored in ${tokenPath(account)}.`,
      );
      // The server reads its tiers and account from its own environment, not from this run.
      const hint = serverConfigHint(resolveEnabledTiers(process.env), account);
      if (hint) console.error(hint);
      console.error(helpFooter("ok"));
    } catch (err) {
      console.error(
        "⚠ Token was stored, but a test call to Gmail failed:",
        err instanceof Error ? err.message : err,
      );
      console.error(helpFooter("problem"));
      process.exitCode = 1;
    }
    return;
  }

  // Withdraw the stored authorization at Google, then delete the token and its key.
  if (mode === "revoke") {
    const stray = findStrayPositional(args);
    if (stray !== undefined) {
      throw new CliError(
        `Unexpected argument '${stray}'. To revoke a named account use: mailwarden --revoke --account <name>.`,
      );
    }
    const r = await revokeStoredToken();
    const who = r.email ? ` for ${r.email}` : account ? ` (account: ${account})` : "";
    console.error(
      r.outcome === "revoked"
        ? `mailwarden: Google revoked the token${who}.`
        : `mailwarden: Google reports the token${who} as already expired or revoked.`,
    );
    console.error(`  Deleted ${r.file}${r.keyRemoved ? " and its key in the OS keystore" : ""}.`);
    if (r.outcome === "already-invalid") {
      console.error(
        "  Google gives the same answer for a token it never issued, such as a damaged file: if mailwarden " +
          "still shows at https://myaccount.google.com/permissions, remove it there.",
      );
    }
    if (r.journal) {
      console.error(`  The change journal ${r.journal} stays (message ids and labels, 30 days); delete it too if you want nothing left.`);
    }
    console.error(
      "  Google may end every token it issued to this OAuth client for this Google account, not only this one: " +
        "a second machine or token file for the same account may need `mailwarden --auth` again.",
    );
    console.error(`  To use mailwarden with this mailbox again: mailwarden --auth${account ? ` --account ${account}` : ""}`);
    return;
  }

  // Cron-friendly: resurface due snoozes and exit.
  if (mode === "sweep") {
    if (hasModifyScope() === false) {
      console.error(
        "mailwarden: the stored token is read-only (no gmail.messages.modify) — snooze sweeping writes labels. " +
          "Re-run `mailwarden --auth` with the manage tier enabled (MAILWARDEN_TOOLS includes 'manage', the default).",
      );
    }
    const res = await sweepSnoozed(new Gmail(await getAuth(false)));
    const failNote = res.failedCount ? ` (${res.failedCount} message(s) failed — label kept)` : "";
    console.error(`✓ sweep: ${res.wokenCount} thread(s) resurfaced.${failNote}`);
    return;
  }

  // The switches the tool layer reads, before the server says it runs (MW02).
  checkServerEnv(process.env);

  if (mode === "http") {
    void warnAboutScopeGap();
    await startHttp(makeServer);
    return;
  }

  serveOnStdio();
  console.error("mailwarden MCP server running on stdio.");
  void warnAboutScopeGap();

  // Optional snooze sweep while the (long-lived) server runs: once at startup
  // (the first interval tick would otherwise be an hour away), then hourly.
  if (process.env.MAILWARDEN_AUTO_SWEEP === "1") {
    if (hasModifyScope() === false) {
      console.error(
        "mailwarden: MAILWARDEN_AUTO_SWEEP is on but the stored token is read-only (no gmail.messages.modify) — " +
          "the hourly snooze sweep will fail. Re-run `mailwarden --auth` with the manage tier enabled.",
      );
    }
    autoSweep(async () => new Gmail(await getAuth(false)));
  }
}

/** The snooze sweep once now (the first hourly tick would be an hour away), then every hour. */
function autoSweep(client: () => Promise<Gmail>): void {
  const sweep = async () => {
    try {
      await sweepSnoozed(await client());
    } catch (err) {
      console.error("auto-sweep error:", err);
    }
  };
  void sweep();
  setInterval(sweep, 60 * 60 * 1000).unref(); // don't keep a closing server alive
}

main().catch((err) => {
  // Errors written for the user (bad flag, bad env, not authorized) print as a plain line; an
  // internal fault keeps its stack, because a bare one-liner is not a usable bug report.
  if (debugEnabled(process.env) || !(err instanceof Error)) {
    console.error(err); // full object + stack
  } else {
    console.error(`mailwarden: ${err.message}`);
    // An unexpected fault needs its stack to be reportable; say how to get it either way.
    console.error(
      err instanceof CliError
        ? "(set MAILWARDEN_DEBUG=1 for the full error)"
        : "(unexpected error — set MAILWARDEN_DEBUG=1 for the stack trace)",
    );
  }
  process.exit(1);
});

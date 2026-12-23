/**
 * `--check` for an IMAP account (`MAILWARDEN_IMAP=<name>`): the account file, the tiers, the
 * password in the OS keystore, one login, and what the server offers that the tools need. The
 * report is built by a pure function from gathered inputs; one read-only connection gathers them.
 */
import { CliError } from "../cli.js";
import { ICON, reportExitCode, type DoctorCheck } from "../doctor.js";
import { resolveEnabledTiers, type ToolTier } from "../tiers.js";
import { ImapCommandError, ImapSession, type Connector } from "./client.js";
import { loadImapAccount } from "./config.js";
import { folderRole } from "./mailbox.js";
import { asText, parseValues } from "./protocol.js";

/** The tiers an IMAP mailbox offers. */
export const IMAP_TIERS: readonly ToolTier[] = ["read", "manage"];

/**
 * With `MAILWARDEN_IMAP` and no `MAILWARDEN_TOOLS`, the tools are the read tier: the Gmail default
 * holds `filters`, which IMAP has no such thing as, and a start that fails on a setting nobody made
 * helps no one. Changing the mailbox stays a choice (`MAILWARDEN_TOOLS=read,manage`). Sets the env,
 * the one source the server and the consent read; returns whether it did.
 */
export function applyImapToolDefault(env: NodeJS.ProcessEnv): boolean {
  if (env.MAILWARDEN_TOOLS !== undefined) return false;
  env.MAILWARDEN_TOOLS = "read";
  return true;
}

/** The enabled tiers of an IMAP run, or why they are not valid there. */
export function resolveImapTiers(env: NodeJS.ProcessEnv): Set<ToolTier> {
  const tiers = resolveEnabledTiers(env);
  const unsupported = [...tiers].filter((t) => !IMAP_TIERS.includes(t));
  if (unsupported.length) {
    throw new CliError(`An IMAP mailbox offers the read and manage tiers; remove ${unsupported.join(", ")} from MAILWARDEN_TOOLS (for example MAILWARDEN_TOOLS=read,manage).`);
  }
  return tiers;
}

export interface ImapDoctorInputs {
  name: string;
  config: { ok: true; host: string; port: number; user: string; authservId?: string } | { ok: false; error: string };
  tiers: { ok: true; tiers: Set<ToolTier>; defaulted: boolean } | { ok: false; error: string };
  /** Whether the password could be read; `null` when the account file already failed. */
  password: { ok: true } | { ok: false; error: string } | null;
  /** The login and what the server said after it; `null` when it was not attempted. */
  login: { ok: true; capabilities: string[]; roles: string[] } | { ok: false; error: string } | null;
}

/** The report from gathered inputs. Pure; exported for tests. */
export function buildImapReport(i: ImapDoctorInputs): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const setup = (host = "<host>", user = "<address>") => `mailwarden --imap-setup ${i.name} --host ${host} --user ${user}`;
  if (!i.config.ok) {
    checks.push({ name: "Account file", status: "fail", detail: i.config.error });
  } else {
    const c = i.config;
    checks.push({ name: "Account file", status: "ok", detail: `${c.user} at ${c.host}:${c.port}` });
  }
  if (!i.tiers.ok) {
    checks.push({ name: "Tools", status: "fail", detail: i.tiers.error });
  } else {
    const list = [...i.tiers.tiers].join(", ");
    checks.push({ name: "Tools", status: "ok", detail: i.tiers.defaulted ? `${list} (the default with MAILWARDEN_IMAP; MAILWARDEN_TOOLS=read,manage lets it change the mailbox)` : list });
  }
  if (i.password) {
    checks.push(
      i.password.ok
        ? { name: "Password", status: "ok", detail: "in the OS keystore" }
        : { name: "Password", status: "fail", detail: i.password.error },
    );
  }
  if (i.login) {
    if (!i.login.ok) {
      const c = i.config.ok ? i.config : undefined;
      checks.push({ name: "Login", status: "fail", detail: `${i.login.error} — store the right (app) password with: ${setup(c?.host, c?.user)}` });
    } else {
      checks.push({ name: "Login", status: "ok", detail: "the server accepted the password" });
      const caps = new Set(i.login.capabilities.map((c) => c.toUpperCase()));
      const manage = i.tiers.ok && i.tiers.tiers.has("manage");
      if (caps.has("MOVE")) checks.push({ name: "MOVE", status: "ok", detail: "offered: archive, trash and folder labels can move mail" });
      else checks.push({ name: "MOVE", status: manage ? "fail" : "warn", detail: "not offered: mailwarden never copies and deletes instead, so the manage tier can change flags and keywords but move nothing" });
      if (caps.has("LITERAL+") || caps.has("LITERAL-")) checks.push({ name: "Search", status: "ok", detail: "free words with umlauts and other non-ASCII letters can be searched on the server" });
      else checks.push({ name: "Search", status: "warn", detail: "the server offers no non-synchronizing literals (LITERAL+ or LITERAL-): a search for a non-ASCII free word may fail" });
      for (const [role, label, use] of [
        ["archive", "Archive folder", "archive"],
        ["trash", "Trash folder", "trash"],
      ] as const) {
        if (i.login.roles.includes(role)) checks.push({ name: label, status: "ok", detail: "found (marked by the server)" });
        else checks.push({ name: label, status: manage ? "warn" : "ok", detail: `none marked by the server${manage ? `: \`${use}\` is refused on this mailbox` : " (only the manage tier needs it)"}` });
      }
    }
  }
  if (i.config.ok) {
    checks.push(
      i.config.authservId
        ? { name: "SPF/DKIM/DMARC", status: "ok", detail: `read from ${i.config.authservId}'s own report only` }
        : { name: "SPF/DKIM/DMARC", status: "warn", detail: `not read: no authserv-id set (for GMX: ${setup(i.config.host, i.config.user)} --authserv-id gmx.net)` },
    );
  }
  return checks;
}

/** Gathers the inputs with one read-only connection, prints the report, returns the exit code. */
export async function runImapDoctor(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: { connector?: Connector; load?: typeof loadImapAccount } = {},
): Promise<number> {
  const { connector, load = loadImapAccount } = deps;
  console.error(`mailwarden --check (IMAP account "${name}")\n`);
  const defaulted = applyImapToolDefault(env);
  let tiers: ImapDoctorInputs["tiers"];
  try {
    tiers = { ok: true, tiers: resolveImapTiers(env), defaulted };
  } catch (e) {
    tiers = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  let config: ImapDoctorInputs["config"];
  let password: ImapDoctorInputs["password"] = null;
  let login: ImapDoctorInputs["login"] = null;
  try {
    const account = load(name);
    config = { ok: true, ...account.endpoint, ...(account.authservId ? { authservId: account.authservId } : {}) };
    let credential;
    try {
      credential = await account.credential();
      password = { ok: true };
    } catch (e) {
      password = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (credential) {
      const s = new ImapSession(account.endpoint, { set: "read", connector });
      try {
        await s.open(credential);
        const roles: string[] = [];
        for (const r of await s.cmd(`LIST "" "*"`)) {
          const v = parseValues(r);
          if (v[1] !== "LIST" || !Array.isArray(v[2])) continue;
          roles.push(folderRole(v[2].map(asText), asText(v[4])));
        }
        login = { ok: true, capabilities: [...s.capabilities], roles };
      } catch (e) {
        login = { ok: false, error: e instanceof ImapCommandError ? `${e.status} ${e.serverText}` : e instanceof Error ? e.message : String(e) };
      } finally {
        await s.close();
      }
    }
  } catch (e) {
    config = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const checks = buildImapReport({ name, config, tiers, password, login });
  for (const c of checks) console.error(`  ${ICON[c.status]} ${c.name}: ${c.detail}`);
  const code = reportExitCode(checks);
  console.error(code ? `\n${ICON.fail} Setup has problems — see the lines marked ${ICON.fail}.` : `\n${ICON.ok} Ready.`);
  return code;
}

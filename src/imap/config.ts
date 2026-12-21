/**
 * Which IMAP account a server serves, and the one-time setup that stores it.
 *
 * `MAILWARDEN_IMAP=<name>` switches the server from Gmail to the IMAP account `<name>`: host, port
 * and user stand in `~/.mailwarden/imap.<name>.json`, the password (an app password, as GMX wants
 * one) in the OS keystore, entry `secret-imap.<name>`. Never in a file, never in the environment.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { openSecretStore } from "../keystore-io.js";
import { ImapSession, type Connector, type ImapCredential } from "./client.js";
import type { ImapAccount } from "./mailbox.js";

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface ImapConfigFile {
  host: string;
  port: number;
  user: string;
  /**
   * The authserv-id the provider stamps on `Authentication-Results` when it receives a message
   * (GMX: `gmx.net`). Only its reports are read; without it SPF/DKIM/DMARC stay `unchecked`.
   */
  authservId?: string;
}

const configDir = () => process.env.MAILWARDEN_DIR ?? path.join(os.homedir(), ".mailwarden");
export const imapConfigPath = (name: string) => path.join(configDir(), `imap.${name}.json`);
const secretName = (name: string) => `imap.${name}`;

/** The account name `MAILWARDEN_IMAP` names, checked; `undefined` when the variable is unset. */
export function imapAccountName(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.MAILWARDEN_IMAP;
  if (raw === undefined || raw === "") return undefined;
  if (!NAME_RE.test(raw)) throw new Error(`MAILWARDEN_IMAP must be a short lowercase name (letters, digits, dashes), got ${JSON.stringify(raw)}`);
  return raw;
}

/** Reads and checks a config file's content. Pure; exported for tests. */
export function parseImapConfig(text: string, where: string): ImapConfigFile {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    throw new Error(`${where} is not valid JSON`);
  }
  const c = o as Partial<ImapConfigFile>;
  if (typeof c.host !== "string" || !/^[a-z0-9.-]+$/i.test(c.host)) throw new Error(`${where}: "host" must be a host name`);
  if (typeof c.user !== "string" || !c.user) throw new Error(`${where}: "user" is missing`);
  const port = c.port ?? 993;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${where}: "port" must be a port number`);
  if (port === 143) throw new Error(`${where}: port 143 is plain IMAP; mailwarden only speaks IMAP over TLS (993)`);
  if (c.authservId !== undefined && (typeof c.authservId !== "string" || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(c.authservId))) {
    throw new Error(`${where}: "authservId" must be a domain such as gmx.net`);
  }
  return { host: c.host, port, user: c.user, ...(c.authservId ? { authservId: c.authservId } : {}) };
}

/** The account `name`, with its password read from the keystore when a connection opens. */
export function loadImapAccount(name: string): ImapAccount & { authservId?: string } {
  const file = imapConfigPath(name);
  if (!fs.existsSync(file)) throw new Error(`No IMAP account "${name}": ${file} is missing. Set it up with: mailwarden --imap-setup ${name} --host <host> --user <address>`);
  const cfg = parseImapConfig(fs.readFileSync(file, "utf8"), file);
  return {
    endpoint: { host: cfg.host, port: cfg.port, user: cfg.user },
    authservId: cfg.authservId,
    credential: async (): Promise<ImapCredential> => {
      const ks = await openSecretStore();
      if (!ks.ok) throw new Error(`The IMAP password is kept in the OS keystore, which is not reachable: ${ks.reason}`);
      const secret = await ks.store.get(secretName(name));
      if (!secret) throw new Error(`No password for IMAP account "${name}" in the keystore. Run: mailwarden --imap-setup ${name} --host ${cfg.host} --user ${cfg.user}`);
      return { kind: "password", secret };
    },
  };
}

/** Asks for a line without echoing it. Needs a terminal. */
function askHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("--imap-setup asks for the password and needs an interactive terminal");
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (s.startsWith(prompt)) process.stdout.write(prompt);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

export interface SetupArgs {
  name: string;
  host: string;
  user: string;
  port: number;
  authservId?: string;
}

/** `--imap-setup <name> --host H --user U [--port 993] [--authserv-id gmx.net]` from the command line. Pure; exported for tests. */
export function readSetupArgs(args: readonly string[]): SetupArgs {
  const at = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const name = at("--imap-setup");
  const host = at("--host");
  const user = at("--user");
  const port = Number(at("--port") ?? "993");
  const authservId = at("--authserv-id");
  if (!name || !NAME_RE.test(name)) throw new Error("--imap-setup needs a short lowercase account name, e.g. --imap-setup gmx");
  if (!host || !user) throw new Error(`usage: mailwarden --imap-setup ${name} --host <imap host> --user <address> [--port 993]`);
  parseImapConfig(JSON.stringify({ host, user, port, authservId }), "the arguments");
  return { name, host, user, port, ...(authservId ? { authservId } : {}) };
}

/**
 * Asks for the password twice, logs in with it once (read-only, nothing opened), and only then
 * stores it in the keystore and the account file: a wrong password is caught here and not by the
 * server's lockout later.
 */
export async function runImapSetup(a: SetupArgs, connector?: Connector): Promise<void> {
  const pw = await askHidden(`Password or app password for ${a.user} at ${a.host}: `);
  if (!pw) throw new Error("empty password, nothing stored");
  if ((await askHidden("Same again, to check: ")) !== pw) throw new Error("the two entries differ, nothing stored");
  const session = new ImapSession({ host: a.host, port: a.port, user: a.user }, { set: "read", connector });
  try {
    await session.open({ kind: "password", secret: pw });
  } finally {
    await session.close();
  }
  console.log(`Logged in to ${a.host} as ${a.user}.`);
  const ks = await openSecretStore();
  if (!ks.ok) throw new Error(`The password could not be stored: ${ks.reason}`);
  await ks.store.set(secretName(a.name), pw);
  fs.mkdirSync(configDir(), { recursive: true });
  const file = { host: a.host, port: a.port, user: a.user, ...(a.authservId ? { authservId: a.authservId } : {}) };
  fs.writeFileSync(imapConfigPath(a.name), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  console.log(`Stored: password in the OS keystore, account in ${imapConfigPath(a.name)}.`);
  console.log(`Serve it with MAILWARDEN_IMAP=${a.name} in the server's environment.`);
}

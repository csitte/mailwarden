/**
 * The terminal half of the first run (src/onboarding.ts holds the decisions): the tier question
 * and the guide from a Google account to a saved `credentials.json`. Only `--auth` on an
 * interactive terminal calls it. An agent running `--auth` through a pipe gets no question it
 * cannot answer; it gets the one-line message as before and can pass `--tools`.
 */
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { checkCredentials } from "./auth.js";
import type { ToolTier } from "./tiers.js";
import {
  clientIdHint,
  isProjectId,
  parsePastedPath,
  parseTierAnswer,
  pickDownloadedClient,
  projectStep,
  renderSteps,
  setupSteps,
  tierMenu,
  type DownloadEntry,
} from "./onboarding.js";

/** Questions and output; null from `ask` means the input ended (Ctrl-D, a closed pipe). */
export interface Prompter {
  ask(question: string): Promise<string | null>;
  say(text: string): void;
}

/** Whether a person is at the terminal: both the keyboard and the screen are a TTY. */
export function interactiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stderr.isTTY === true;
}

/**
 * Questions on stderr, answers from stdin. A fresh readline interface per question, closed after
 * the answer, so nothing keeps listening when the consent (src/consent.ts) reads stdin for itself.
 */
export function terminalPrompter(): Prompter {
  return {
    say: (text) => console.error(text),
    ask: (question) =>
      new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
        let answered = false;
        rl.question(question, (answer) => {
          answered = true;
          rl.close();
          resolve(answer);
        });
        rl.on("close", () => {
          process.stdin.pause();
          if (!answered) resolve(null);
        });
      }),
  };
}

/** Ask which tiers the consent covers until the answer means something; null if input ended. */
export async function chooseTiers(p: Prompter): Promise<Set<ToolTier> | null> {
  p.say(tierMenu());
  for (;;) {
    const answer = await p.ask("Choice [2]: ");
    if (answer === null) return null;
    const tiers = parseTierAnswer(answer);
    if (tiers) return tiers;
    p.say("Type 1, 2 or 3, press Enter for 2, or type tiers such as `read,manage`.");
  }
}

/** The file system the guide reads and writes, so a test can stand in for it. */
export interface GuideDeps {
  prompter: Prompter;
  downloadsDir: string;
  home: string;
  cwd: string;
  listDir(dir: string): Promise<DownloadEntry[]>;
  readFile(file: string): Promise<string>;
  /** Copy the client file into place; never over an existing one. */
  install(from: string, to: string): Promise<void>;
}

export function defaultGuideDeps(prompter: Prompter): GuideDeps {
  const home = os.homedir();
  return {
    prompter,
    home,
    cwd: process.cwd(),
    downloadsDir: path.join(home, "Downloads"),
    async listDir(dir) {
      const names = await fs.readdir(dir);
      const out: DownloadEntry[] = [];
      for (const name of names) {
        if (!/^client_secret_.*\.json$/i.test(name)) continue;
        try {
          out.push({ name, mtimeMs: (await fs.stat(path.join(dir, name))).mtimeMs });
        } catch {
          // gone between the listing and the stat: not a candidate
        }
      }
      return out;
    },
    readFile: (file) => fs.readFile(file, "utf8"),
    async install(from, to) {
      await fs.mkdir(path.dirname(to), { recursive: true });
      // COPYFILE_EXCL: a credentials.json that appeared meanwhile is someone's, not ours to replace.
      await fs.copyFile(from, to, fsConstants.COPYFILE_EXCL);
      await fs.chmod(to, 0o600).catch(() => undefined); // no-op on Windows, where ACLs apply
    },
  };
}

/**
 * From a Google account to a `credentials.json` at `credPath`: the console steps with links, then
 * the downloaded file, found in the downloads folder or pasted as a path, checked like any other
 * client file and copied into place after a yes. True once it is saved; false when the person
 * stopped (input ended), so the caller can say how to continue.
 */
export async function guideToCredentials(credPath: string, d: GuideDeps): Promise<boolean> {
  const p = d.prompter;
  p.say(
    `No OAuth client yet (${credPath}). This guide takes you through Google Cloud once: five pages, ` +
      "about five minutes, nothing to pay.\n" +
      "Only looking? Press Ctrl-C and run `npx -y mailwarden --demo`, an invented mailbox that needs none of this.\n",
  );
  p.say(renderSteps([projectStep()], 1));
  let projectId: string | undefined;
  for (;;) {
    const answer = await p.ask(
      "\nProject ID, not its name (Enter to skip; the links then open on the project the console last showed): ",
    );
    if (answer === null) return false;
    const id = answer.trim();
    if (id === "") break;
    if (isProjectId(id)) {
      projectId = id;
      break;
    }
    p.say("That is not a project ID: 6 to 30 lower-case letters, digits and hyphens, e.g. mailwarden-123456.");
  }
  p.say(`\n${renderSteps(setupSteps(projectId), 2)}\n`);

  for (;;) {
    const answer = await p.ask(
      `When the JSON is downloaded, press Enter to look in ${d.downloadsDir}, or paste the file's path: `,
    );
    if (answer === null) return false;
    let file: string;
    if (answer.trim() === "") {
      let found: DownloadEntry | undefined;
      try {
        found = pickDownloadedClient(await d.listDir(d.downloadsDir));
      } catch (err) {
        p.say(`Cannot read ${d.downloadsDir} (${(err as NodeJS.ErrnoException).code ?? "error"}). Paste the file's path instead.`);
        continue;
      }
      if (!found) {
        p.say(`No client_secret_….json in ${d.downloadsDir} yet. Paste the file's path if the browser saved it elsewhere.`);
        continue;
      }
      file = path.join(d.downloadsDir, found.name);
    } else {
      file = parsePastedPath(answer, d.home, d.cwd);
    }
    let raw: string;
    try {
      raw = await d.readFile(file);
    } catch (err) {
      p.say(`Cannot read ${file} (${(err as NodeJS.ErrnoException).code ?? "error"}).`);
      continue;
    }
    const cred = checkCredentials(raw, file);
    if (!cred.ok) {
      p.say(cred.message);
      continue;
    }
    const yes = await p.ask(`Use ${file} (client ${clientIdHint(cred.client_id)})? It is copied to ${credPath}. [Y/n] `);
    if (yes === null) return false;
    if (/^\s*n/i.test(yes)) continue;
    try {
      await d.install(file, credPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        // Another one landed there meanwhile: not replaced, and `--auth` checks it like any other.
        p.say(`${credPath} appeared meanwhile and is left as it is; continuing with it.\n`);
        return true;
      }
      p.say(`Could not save ${credPath} (${code ?? "error"}).`);
      continue;
    }
    p.say(`Saved ${credPath}. The download can go; it holds the same secret.\n`);
    return true;
  }
}

/** Whether a credentials file is there to read; any answer but "absent" is left to `--auth`'s own check. */
export async function credentialsAbsent(credPath: string): Promise<boolean> {
  try {
    await fs.access(credPath);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

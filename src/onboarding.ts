/**
 * The first run, made shorter (ROADMAP Next 9): which tiers a consent covers, the Google Cloud
 * steps with links straight to the console page each one happens on (Google's personal mode by
 * default, the classic project on request), and finding the client file
 * the browser just downloaded. Pure: the prompts, the file system and the clock are the caller's
 * (src/onboarding-io.ts), so every decision here is tested without a terminal.
 *
 * What it deliberately does not do: create anything in Google Cloud. A tool that sets up the
 * project for the user needs a token for the Cloud Resource Manager first, which is the very
 * consent this guide leads up to; `byungkyu/gmail` avoids the project altogether by holding every
 * user's token in its own app, and that is the price this project will not pay (ROADMAP Next 9).
 */
import path from "node:path";
import { CliError } from "./cli.js";
import { ALL_TIERS, DEFAULT_TIERS, resolveEnabledTiers, type ToolTier } from "./tiers.js";

/**
 * The raw value of `--tools <list>` / `--tools=<list>`, validated as `MAILWARDEN_TOOLS` is, or
 * undefined when absent. The CLI stores it into `MAILWARDEN_TOOLS` for the whole run, as
 * `--account` does with `MAILWARDEN_ACCOUNT`, so `--auth`, `--check` and the server agree.
 *
 * Refused rather than ignored: a missing value (`--tools` last or followed by a flag), a value
 * given twice, an empty one (`--tools "$UNSET"`), and an unknown tier. Each of these, read as
 * "absent", would consent to (or serve) the default surface while the user believes they chose a
 * narrower one.
 */
export function readToolsArg(args: string[]): string | undefined {
  const given = args.filter((a) => a === "--tools" || a.startsWith("--tools="));
  if (given.length > 1) throw new CliError("`--tools` was given more than once — give one comma-separated list.");
  const near = args.find((a) => a !== "--tools" && !a.startsWith("--tools=") && /^-+tools/i.test(a));
  if (near !== undefined) throw new CliError(`Unknown argument '${near}'. Write \`--tools read,manage\`.`);
  if (given.length === 0) return undefined;
  const i = args.indexOf("--tools");
  const value = i !== -1 ? args[i + 1] : given[0].slice("--tools=".length);
  if (value === undefined || value.trim() === "" || value.startsWith("-")) {
    throw new CliError(`\`--tools\` needs a comma-separated list of tiers, e.g. \`--tools read,manage\` (tiers: ${ALL_TIERS.join(", ")}).`);
  }
  try {
    resolveEnabledTiers({ MAILWARDEN_TOOLS: value });
  } catch (err) {
    // The tier check names MAILWARDEN_TOOLS; this user typed the flag.
    throw new CliError(String((err as Error).message).replace("MAILWARDEN_TOOLS is invalid", "`--tools` is invalid"));
  }
  return value;
}

/** Whether the environment already decides the tiers, so `--auth` has nothing to ask. */
export function tiersConfigured(env: NodeJS.ProcessEnv): boolean {
  return env.MAILWARDEN_TOOLS !== undefined || env.MAILWARDEN_READONLY === "1";
}

/** One line of the tier menu `--auth` shows. */
export interface TierChoice {
  key: string;
  tiers: ToolTier[];
  /** What the tools can do, in a user's words; a line break starts an indented second line. */
  what: string;
}

export const TIER_CHOICES: readonly TierChoice[] = [
  { key: "1", tiers: ["read"], what: "search and read mail; nothing in the mailbox changes" },
  {
    key: "2",
    tiers: [...DEFAULT_TIERS],
    what: "also label, archive, mark read, trash (recoverable), snooze, unsubscribe and Gmail filters",
  },
  {
    key: "3",
    tiers: [...DEFAULT_TIERS, "drafts"],
    what:
      "also save drafts in Gmail's Drafts for you to send.\n" +
      "Google accepts the scope this needs " +
      "(gmail.modify) for sending too; mailwarden registers no tool that sends",
  },
];

/** The default answer: the tiers a server without `MAILWARDEN_TOOLS` serves. */
export const DEFAULT_CHOICE = "2";

/** The menu, as printed before the prompt. */
export function tierMenu(): string {
  const lines = TIER_CHOICES.map(
    (c) =>
      `  ${c.key}  ${c.tiers.join(", ")}${c.key === DEFAULT_CHOICE ? "  (default)" : ""}\n` +
      `     ${c.what.replace(/\n/g, "\n     ")}`,
  );
  return (
    "Which tools should this authorization cover? It asks Google only for the access these need.\n" +
    lines.join("\n") +
    "\n  Or type your own list, e.g. `read,drafts`."
  );
}

/**
 * The tiers an answer to the menu means: empty is the default, a number picks a line, a list is
 * read like `MAILWARDEN_TOOLS`. Null for anything else, so the caller asks again instead of
 * guessing (`22`, `all`, `yes`).
 */
export function parseTierAnswer(answer: string): Set<ToolTier> | null {
  const a = answer.trim().toLowerCase();
  const choice = TIER_CHOICES.find((c) => c.key === (a === "" ? DEFAULT_CHOICE : a));
  if (choice) return new Set(choice.tiers);
  try {
    return resolveEnabledTiers({ MAILWARDEN_TOOLS: a });
  } catch {
    return null;
  }
}

/** Whether a set of tiers is exactly what a server without `MAILWARDEN_TOOLS` serves. */
export function isDefaultTiers(tiers: Set<ToolTier>): boolean {
  return tiers.size === DEFAULT_TIERS.length && DEFAULT_TIERS.every((t) => tiers.has(t));
}

/** `MAILWARDEN_TOOLS` spelled in the order the tiers are documented, not the order typed. */
export function toolsValue(tiers: Set<ToolTier>): string {
  return ALL_TIERS.filter((t) => tiers.has(t)).join(",");
}

/**
 * After a consent: what the server's configuration has to say so that it serves what was just
 * granted, or null when the defaults already match. Without it a server started with the default
 * tiers next to a `read` token advertises tools Google will refuse, and one next to a `drafts`
 * token never offers the drafts the user consented to.
 */
export function serverConfigHint(tiers: Set<ToolTier>, account: string | null): string | null {
  const env: string[] = [];
  if (!isDefaultTiers(tiers)) env.push(`MAILWARDEN_TOOLS=${toolsValue(tiers)}`);
  if (account) env.push(`MAILWARDEN_ACCOUNT=${account}`);
  if (env.length === 0) return null;
  const name = account ? `mailwarden-${account}` : "mailwarden";
  return (
    `  Start the server with ${env.join(" and ")} in its environment, for example:\n` +
    `    claude mcp add ${name} ${env.map((e) => `-e ${e}`).join(" ")} -- npx -y mailwarden`
  );
}

const CONSOLE = "https://console.cloud.google.com";

/** A Cloud project id as Google allows it: 6 to 30 characters, lower-case letters, digits, hyphens. */
export function isProjectId(s: string): boolean {
  return /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(s);
}

/** A console page, scoped to the project when its id is known, so the page opens on the right one. */
export function consoleUrl(page: string, projectId?: string): string {
  return `${CONSOLE}${page}${projectId ? `?project=${encodeURIComponent(projectId)}` : ""}`;
}

/** One step of the guide. */
export interface SetupStep {
  title: string;
  url: string;
  /** What to do on that page, one line each. */
  todo: string[];
}

/**
 * The Google Cloud steps between a Google account and a `credentials.json`, each with the console
 * page it happens on (the Google Auth Platform pages, as Google's help links them; checked
 * 10 December 2026). The project step comes first and stands alone: its id scopes the links of
 * every later step, so they open on that project and not on whichever one the console last showed.
 */
export function projectStep(): SetupStep {
  return {
    title: "Create a Google Cloud project (free, no billing account needed)",
    url: `${CONSOLE}/projectcreate`,
    todo: [
      "Name it anything, e.g. mailwarden. Before you click Create, note the project ID shown",
      "under the name: Google usually adds digits (mailwarden-480512). Then Create.",
      "After Create the top bar may still show your previous project: the ID you noted is the new one.",
    ],
  };
}

export function setupSteps(projectId?: string): SetupStep[] {
  return [
    {
      title: "Enable the Gmail API",
      url: consoleUrl("/apis/library/gmail.googleapis.com", projectId),
      todo: [
        "Click Enable. It already reads API enabled? Then the link opened an existing project.",
        "Reusing that one works; for the new one, press Ctrl-C and run --auth again with its ID.",
      ],
    },
    {
      title: "Register the app (the consent screen)",
      url: consoleUrl("/auth/branding", projectId),
      todo: [
        "If it says Get started: app name (e.g. mailwarden), your address as support email,",
        "audience External, your address as contact → Create.",
        "If it already shows an app name, this project has one: nothing to do here.",
      ],
    },
    {
      title: "Publish it — the step that keeps the token alive",
      url: consoleUrl("/auth/audience", projectId),
      todo: [
        "Click Publish app and confirm; the status must read In production.",
        "In Testing, Google ends the authorization after 7 days.",
        "If the user type reads Personal, the project was made in Google's personal mode: nothing to do here.",
      ],
    },
    {
      title: "Create the OAuth client",
      url: consoleUrl("/auth/clients", projectId),
      todo: [
        "Create client → application type Desktop app; tick \"Use this client for an AI-powered agent\" if shown → Create.",
        "Click Download JSON in the dialog that follows: Google shows the client secret only then.",
      ],
    },
  ];
}

/**
 * The two ways to a client. Personal mode (Google Auth Platform, `/auth/overview/personal`) makes
 * the project and the client in one step, for the one account that creates them: no publishing
 * status, no 7-day expiry, no unverified-app screen. Measured with this project's flow on
 * 10 December 2026 (Desktop client, loopback with PKCE, `gmail.messages.modify`) and still
 * refreshing on 19 December 2026, nine days on. Its price: only the creating account can authorize
 * it ("client_user_mismatch" for any other, Google's help 15544987), so several accounts on one
 * `credentials.json` (`--account`) need the classic project.
 */
export type SetupWay = "personal" | "classic";

export function wayMenu(): string {
  return (
    "Two ways to get one:\n" +
    "  1  personal mode  (default)\n" +
    "     two console pages. The client works for the Google account that creates it and no other;\n" +
    "     no publishing step, no 7-day expiry, no unverified-app warning\n" +
    "  2  classic project\n" +
    "     five console pages. One client can then authorize several Google accounts (--account)"
  );
}

/** The way an answer to the menu means: empty or 1 is personal mode, 2 the classic project; null asks again. */
export function parseWayAnswer(answer: string): SetupWay | null {
  const a = answer.trim().toLowerCase();
  if (a === "" || a === "1" || a === "personal") return "personal";
  if (a === "2" || a === "classic") return "classic";
  return null;
}

/** Personal mode's one page: project and client together, and the secret shown once. */
export function personalStep(): SetupStep {
  return {
    title: "Create the app in Google's personal mode (free, no billing account needed)",
    url: `${CONSOLE}/auth/overview/personal`,
    todo: [
      "Sign in with the Google account whose mail mailwarden is for: only that account can authorize it.",
      "Application type Desktop app; tick \"Use this client for an AI-powered agent\" if shown → Create.",
      "Click Download JSON in the dialog that follows: Google shows the client secret only then.",
      "If the browser asks where to save it, choose Downloads, not a folder that syncs to the cloud.",
    ],
  };
}

/**
 * The Gmail API step after personal mode, which does not enable it. The project id comes from the
 * downloaded file, so the link opens on the project personal mode just made, not on whichever one
 * the console last showed.
 */
export function personalApiStep(projectId?: string): SetupStep {
  return {
    title: "Enable the Gmail API (personal mode leaves it off)",
    url: consoleUrl("/apis/library/gmail.googleapis.com", projectId),
    todo: projectId
      ? [`Click Enable. It opens on project ${projectId}, the one the file belongs to.`]
      : [
          "Click Enable. The file named no project: check that the top bar shows the project",
          "personal mode just made (personal-mode-app, unless you named it).",
        ],
  };
}

/**
 * The project a client file belongs to (`project_id`, which Google writes into every client JSON),
 * when it is one Google allows; undefined otherwise. Only scopes a link: a wrong or missing one
 * costs a look at the console's top bar, nothing more.
 */
export function projectIdOf(raw: string): string | undefined {
  try {
    const o = JSON.parse(raw) as { installed?: { project_id?: unknown }; web?: { project_id?: unknown } };
    const id = (o?.installed ?? o?.web)?.project_id;
    return typeof id === "string" && isProjectId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Steps rendered for the terminal, numbered from `first`. */
export function renderSteps(steps: SetupStep[], first: number): string {
  return steps
    .map((s, i) => [`${first + i}. ${s.title}`, `   ${s.url}`, ...s.todo.map((t) => `   ${t}`)].join("\n"))
    .join("\n\n");
}

/** A file in the downloads folder, as the caller lists it. */
export interface DownloadEntry {
  name: string;
  mtimeMs: number;
}

/**
 * The client file the browser most likely just saved: the newest `client_secret_*.json`, the name
 * Google gives it (a second download of the same one becomes `client_secret_… (1).json`). Its
 * content is checked by the caller; a name is only a reason to look.
 */
export function pickDownloadedClient(entries: DownloadEntry[]): DownloadEntry | undefined {
  return entries
    .filter((e) => /^client_secret_.*\.json$/i.test(e.name))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
}

/**
 * A path as a person pastes it: Windows' "Copy as path" wraps it in quotes, a shell user writes
 * `~/`, and a file dragged into a macOS or Linux terminal arrives shell-escaped
 * (`client_secret_x\ \(1\).json`). The escapes are undone except on Windows, where a backslash is
 * the separator. Relative paths are taken from the working directory, as any CLI argument would be.
 */
export function parsePastedPath(input: string, home: string, cwd: string, windows = process.platform === "win32"): string {
  let p = input.trim();
  if (p.length >= 2 && ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'")))) {
    p = p.slice(1, -1);
  } else if (!windows) {
    p = p.replace(/\\(.)/g, "$1");
  }
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = path.join(home, p.slice(1));
  return path.resolve(cwd, p);
}

/** The first characters of a client id: enough to recognise it in the console's list. */
export function clientIdHint(clientId: string): string {
  const head = clientId.split("-")[0] ?? clientId;
  return head.length > 0 && head.length < clientId.length ? `${head}-…` : clientId;
}

import { describe, expect, it } from "vitest";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CliError, demoRequested, findStrayPositional } from "../src/cli.js";
import {
  clientIdHint,
  consoleUrl,
  isDefaultTiers,
  isProjectId,
  parsePastedPath,
  parseTierAnswer,
  parseWayAnswer,
  personalApiStep,
  personalStep,
  pickDownloadedClient,
  projectIdOf,
  readToolsArg,
  renderSteps,
  serverConfigHint,
  projectStep,
  setupSteps,
  tierMenu,
  tiersConfigured,
  wayMenu,
  toolsValue,
  TIER_CHOICES,
} from "../src/onboarding.js";
import { authScopesForTiers, GMAIL_MODIFY, GMAIL_READONLY, resolveEnabledTiers } from "../src/tiers.js";

describe("readToolsArg", () => {
  it("reads both spellings", () => {
    expect(readToolsArg(["--auth", "--tools", "read"])).toBe("read");
    expect(readToolsArg(["--auth", "--tools=read,drafts"])).toBe("read,drafts");
    expect(readToolsArg(["--auth"])).toBeUndefined();
  });

  // Each of these, read as "absent", would consent to the default surface while the user believes
  // they chose a narrower one.
  it("refuses a missing, empty, doubled or unknown value", () => {
    expect(() => readToolsArg(["--auth", "--tools"])).toThrow(/needs a comma-separated list/);
    expect(() => readToolsArg(["--tools", "--auth"])).toThrow(/needs a comma-separated list/);
    expect(() => readToolsArg(["--tools", ""])).toThrow(/needs a comma-separated list/);
    expect(() => readToolsArg(["--tools="])).toThrow(/needs a comma-separated list/);
    expect(() => readToolsArg(["--tools", "read", "--tools=manage"])).toThrow(/more than once/);
    expect(() => readToolsArg(["--tools", "read,send"])).toThrow(/`--tools` is invalid \(unknown: send\)/);
    expect(() => readToolsArg(["--tools", "read"])).not.toThrow();
  });

  it("refuses a near miss instead of ignoring it", () => {
    expect(() => readToolsArg(["--auth", "-tools", "read"])).toThrow(CliError);
    expect(() => readToolsArg(["--auth", "--Tools=read"])).toThrow(/Unknown argument/);
  });

  it("leaves its value out of the stray-positional check, also next to --demo", () => {
    expect(findStrayPositional(["--auth", "--tools", "read"])).toBeUndefined();
    expect(findStrayPositional(["--auth", "--tools", "read", "work"])).toBe("work");
    expect(demoRequested(["--demo", "--tools", "read,drafts"])).toBe(true);
  });
});

describe("tiersConfigured", () => {
  it("is true only when the environment already decides", () => {
    expect(tiersConfigured({})).toBe(false);
    expect(tiersConfigured({ MAILWARDEN_TOOLS: "read" })).toBe(true);
    expect(tiersConfigured({ MAILWARDEN_READONLY: "1" })).toBe(true);
    expect(tiersConfigured({ MAILWARDEN_READONLY: "0" })).toBe(false);
  });
});

describe("the tier menu", () => {
  it("defaults to what a server without MAILWARDEN_TOOLS serves", () => {
    expect(isDefaultTiers(parseTierAnswer("")!)).toBe(true);
    expect(isDefaultTiers(parseTierAnswer("  2 ")!)).toBe(true);
    expect(parseTierAnswer("")).toEqual(resolveEnabledTiers({}));
  });

  it("maps each line to its tiers, and a typed list like MAILWARDEN_TOOLS", () => {
    expect([...parseTierAnswer("1")!]).toEqual(["read"]);
    expect(parseTierAnswer("3")!.has("drafts")).toBe(true);
    expect([...parseTierAnswer("Read, Drafts")!]).toEqual(["read", "drafts"]);
  });

  it("asks again rather than guessing", () => {
    for (const a of ["22", "all", "yes", "4", "read,send", ","]) expect(parseTierAnswer(a)).toBeNull();
  });

  // The menu promises what each line asks Google for; the scopes must agree with tiers.ts.
  it("asks for gmail.modify only on the drafts line, and says so there", () => {
    const scopes = TIER_CHOICES.map((c) => authScopesForTiers(new Set(c.tiers)));
    expect(scopes[0]).toEqual([GMAIL_READONLY]);
    expect(scopes[1]).not.toContain(GMAIL_MODIFY);
    expect(scopes[2]).toContain(GMAIL_MODIFY);
    expect(TIER_CHOICES[2].what).toMatch(/gmail\.modify/);
    expect(TIER_CHOICES.filter((c) => c.what.includes("gmail.modify"))).toHaveLength(1);
    expect(tierMenu()).toMatch(/read, manage, filters {2}\(default\)/);
  });

  // docs/SETUP.md shows the menu as the terminal prints it; a reworded menu must reach the guide.
  it("is the menu docs/SETUP.md shows", () => {
    const setup = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "SETUP.md"), "utf8").replace(/\r\n/g, "\n");
    expect(setup).toContain(`${tierMenu()}\nChoice [2]:`);
  });

  it("spells MAILWARDEN_TOOLS in documented order", () => {
    expect(toolsValue(new Set(["drafts", "read"]))).toBe("read,drafts");
  });
});

describe("serverConfigHint", () => {
  it("says nothing when the defaults match", () => {
    expect(serverConfigHint(resolveEnabledTiers({}), null)).toBeNull();
  });

  it("names the tiers and the account the server must be started with", () => {
    const h = serverConfigHint(new Set(["read"]), "work")!;
    expect(h).toContain("MAILWARDEN_TOOLS=read and MAILWARDEN_ACCOUNT=work");
    expect(h).toContain("claude mcp add mailwarden-work -e MAILWARDEN_TOOLS=read -e MAILWARDEN_ACCOUNT=work -- npx -y mailwarden");
    expect(serverConfigHint(resolveEnabledTiers({}), "work")).toContain("-e MAILWARDEN_ACCOUNT=work --");
    expect(serverConfigHint(parseTierAnswer("3")!, null)).toContain("MAILWARDEN_TOOLS=read,manage,filters,drafts");
  });
});

describe("the Google Cloud steps", () => {
  it("accepts project ids as Google allows them", () => {
    for (const id of ["mailwarden", "mailwarden-123456", "a23456"]) expect(isProjectId(id)).toBe(true);
    for (const id of ["Mailwarden", "mail", "1mailwarden", "mailwarden-", "x".repeat(31), "a b cdef", "my_project"]) {
      expect(isProjectId(id)).toBe(false);
    }
  });

  it("scopes every link to the project when its id is known", () => {
    expect(consoleUrl("/auth/clients")).toBe("https://console.cloud.google.com/auth/clients");
    expect(consoleUrl("/auth/clients", "mw-123456")).toBe("https://console.cloud.google.com/auth/clients?project=mw-123456");
    for (const s of setupSteps("mw-123456")) expect(s.url).toMatch(/\?project=mw-123456$/);
    for (const s of setupSteps()) expect(s.url).not.toContain("?");
  });

  it("keeps the steps that cost hours when skipped", () => {
    const text = renderSteps(setupSteps(), 2);
    expect(text).toMatch(/^2\. Enable the Gmail API/);
    expect(text).toContain("Publish app");
    expect(text).toContain("7 days");
    expect(text).toContain("Desktop app");
    expect(text).toContain("Download JSON");
  });

  // Todo #234 (12 Dec 2026): after Create the console's top bar kept the previous project, the
  // guide ran on that one, and every step looked done. Say where the new ID is and what "done" means.
  it("says where the new project's ID is and what an already-done step means", () => {
    const first = renderSteps([projectStep()], 1);
    expect(first).toMatch(/Before you click Create, note the project ID/);
    expect(first).toMatch(/top bar may still show your previous project/);
    const text = renderSteps(setupSteps(), 2);
    expect(text).toMatch(/already reads API enabled\? Then the link opened an existing project/);
    expect(text).toMatch(/already shows an app name/);
    expect(text).toMatch(/user type reads Personal/);
  });
});

describe("personal mode", () => {
  it("is the default way, and 2 is the classic project", () => {
    expect(parseWayAnswer("")).toBe("personal");
    expect(parseWayAnswer(" 1 ")).toBe("personal");
    expect(parseWayAnswer("2")).toBe("classic");
    for (const a of ["3", "yes", "12"]) expect(parseWayAnswer(a)).toBeNull();
  });

  it("names the price of personal mode in the menu: one account only", () => {
    const menu = wayMenu();
    expect(menu).toMatch(/1  personal mode  \(default\)/);
    expect(menu).toMatch(/for the Google account that creates it and no other/);
    expect(menu).toMatch(/several Google accounts \(--account\)/);
  });

  it("has no publishing step, and says the secret shows once", () => {
    const text = renderSteps([personalStep(), personalApiStep("mw-123456")], 1);
    expect(text).toMatch(/^1\. Create the app in Google's personal mode/);
    expect(text).toContain("https://console.cloud.google.com/auth/overview/personal\n");
    expect(text).toContain("Desktop app");
    expect(text).toContain("Download JSON");
    expect(text).toContain("only then");
    expect(text).toMatch(/2\. Enable the Gmail API/);
    expect(text).toContain("gmail.googleapis.com?project=mw-123456");
    expect(text).not.toContain("Publish");
  });

  it("reads the project id from a client file, and only one Google allows", () => {
    const file = (o: object) => JSON.stringify(o);
    expect(projectIdOf(file({ installed: { project_id: "spatial-garage-517321-n4" } }))).toBe("spatial-garage-517321-n4");
    expect(projectIdOf(file({ web: { project_id: "mailwarden-123456" } }))).toBe("mailwarden-123456");
    expect(projectIdOf(file({ installed: {} }))).toBeUndefined();
    // Goes into a URL: anything Google would not issue stays out.
    expect(projectIdOf(file({ installed: { project_id: "x&evil=1" } }))).toBeUndefined();
    expect(projectIdOf(file({ installed: { project_id: 42 } }))).toBeUndefined();
    expect(projectIdOf("not json")).toBeUndefined();
    expect(projectIdOf("null")).toBeUndefined();
  });
});

describe("pickDownloadedClient", () => {
  it("takes the newest client_secret file and nothing else", () => {
    const picked = pickDownloadedClient([
      { name: "client_secret_1.apps.googleusercontent.com.json", mtimeMs: 10 },
      { name: "client_secret_1.apps.googleusercontent.com (1).json", mtimeMs: 30 },
      { name: "credentials.json", mtimeMs: 50 },
      { name: "client_secret_old.txt", mtimeMs: 60 },
    ]);
    expect(picked?.name).toBe("client_secret_1.apps.googleusercontent.com (1).json");
    expect(pickDownloadedClient([{ name: "report.json", mtimeMs: 1 }])).toBeUndefined();
  });
});

describe("parsePastedPath", () => {
  const home = path.resolve("/home/u");
  const cwd = path.resolve("/work");
  it("strips the quotes of a copied path and expands ~", () => {
    expect(parsePastedPath('  "/tmp/c s.json" ', home, cwd)).toBe(path.resolve("/tmp/c s.json"));
    expect(parsePastedPath("'/tmp/c.json'", home, cwd)).toBe(path.resolve("/tmp/c.json"));
    expect(parsePastedPath("~/Downloads/c.json", home, cwd)).toBe(path.join(home, "Downloads/c.json"));
    expect(parsePastedPath("c.json", home, cwd)).toBe(path.join(cwd, "c.json"));
  });

  // A file dragged into a macOS terminal; on Windows the backslash is the separator and stays.
  it("undoes shell escapes except on Windows", () => {
    expect(parsePastedPath("/Users/u/Downloads/client_secret_x\\ \\(1\\).json", home, cwd, false)).toBe(
      path.resolve("/Users/u/Downloads/client_secret_x (1).json"),
    );
    // Only the backslashes are asserted: resolving a Windows path is the host's `path`, POSIX in CI.
    expect(parsePastedPath("C:\\Users\\u\\c.json", home, cwd, true)).toContain("C:\\Users\\u\\c.json");
  });
});

describe("clientIdHint", () => {
  it("shows enough of the id to find it in the console, not the whole", () => {
    expect(clientIdHint("123456-abcdef.apps.googleusercontent.com")).toBe("123456-…");
    expect(clientIdHint("plain")).toBe("plain");
  });
});

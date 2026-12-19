import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { chooseTiers, credentialsAbsent, defaultGuideDeps, guideToCredentials, type GuideDeps, type Prompter } from "../src/onboarding-io.js";

/** A prompter that answers from a script and records what was said and asked. */
function scripted(answers: (string | null)[]): Prompter & { out: string[]; asked: string[] } {
  const queue = [...answers];
  const out: string[] = [];
  const asked: string[] = [];
  return {
    out,
    asked,
    say: (t) => out.push(t),
    ask: async (q) => {
      asked.push(q);
      return queue.length ? queue.shift()! : null;
    },
  };
}

const CLIENT = JSON.stringify({
  installed: {
    client_id: "123456-abc.apps.googleusercontent.com",
    client_secret: "s",
    redirect_uris: ["http://localhost"],
  },
});

function deps(p: Prompter, files: Record<string, string>, downloads: { name: string; mtimeMs: number }[] = []) {
  const installed: [string, string][] = [];
  const d: GuideDeps = {
    prompter: p,
    home: path.resolve("/home/u"),
    cwd: path.resolve("/work"),
    downloadsDir: path.resolve("/home/u/Downloads"),
    listDir: async () => downloads,
    readFile: async (f) => {
      if (f in files) return files[f];
      throw Object.assign(new Error("nope"), { code: "ENOENT" });
    },
    install: async (content, to) => {
      installed.push([content, to]);
    },
  };
  return { d, installed };
}

const CRED = path.resolve("/home/u/.mailwarden/credentials.json");
const DL = (name: string) => path.join(path.resolve("/home/u/Downloads"), name);

describe("chooseTiers", () => {
  it("asks again until the answer means something", async () => {
    const p = scripted(["all", "1"]);
    expect([...(await chooseTiers(p))!]).toEqual(["read"]);
    expect(p.asked).toHaveLength(2);
    expect(p.out.join("\n")).toMatch(/Type 1, 2 or 3/);
  });

  it("returns null when the input ends", async () => {
    expect(await chooseTiers(scripted([]))).toBeNull();
  });
});

describe("guideToCredentials, classic project", () => {
  it("finds the newest download, checks it and installs it after a yes", async () => {
    const name = "client_secret_123456-abc.apps.googleusercontent.com.json";
    const p = scripted(["2", "mailwarden-123456", "", ""]);
    const { d, installed } = deps(p, { [DL(name)]: CLIENT }, [
      { name: "client_secret_old.json", mtimeMs: 1 },
      { name, mtimeMs: 2 },
    ]);
    expect(await guideToCredentials(CRED, d)).toBe(true);
    expect(installed).toEqual([[CLIENT, CRED]]);
    const said = p.out.join("\n");
    // The project id scopes the links of every later step.
    expect(said).toContain("https://console.cloud.google.com/auth/clients?project=mailwarden-123456");
    expect(said).toContain("--demo");
    expect(p.asked[3]).toContain("client 123456-…");
  });

  it("re-asks for a malformed project id, then goes on without one", async () => {
    const p = scripted(["2", "My Project", "", null]);
    const { d } = deps(p, {});
    expect(await guideToCredentials(CRED, d)).toBe(false);
    const said = p.out.join("\n");
    expect(said).toMatch(/not a project ID/);
    expect(said).toContain("https://console.cloud.google.com/auth/clients\n");
  });

  it("says where it looked when nothing is there, and takes a pasted path", async () => {
    const pasted = path.resolve("/tmp/client.json");
    const p = scripted(["2", "", "", `"${pasted}"`, "y"]);
    const { d, installed } = deps(p, { [pasted]: CLIENT });
    expect(await guideToCredentials(CRED, d)).toBe(true);
    expect(p.out.join("\n")).toMatch(/No client_secret_….json in .*Downloads yet/);
    expect(installed).toEqual([[CLIENT, CRED]]);
  });

  it("refuses a file that is not a desktop client, with the reason, and asks again", async () => {
    const web = path.resolve("/tmp/web.json");
    const p = scripted(["2", "", web, null]);
    const { d, installed } = deps(p, {
      [web]: JSON.stringify({ web: { client_id: "x", client_secret: "y", redirect_uris: ["https://example.com/cb"] } }),
    });
    expect(await guideToCredentials(CRED, d)).toBe(false);
    expect(p.out.join("\n")).toMatch(/no usable loopback redirect URI/);
    expect(installed).toEqual([]);
  });

  it("copies nothing on a no", async () => {
    const name = "client_secret_x.json";
    const p = scripted(["2", "", "", "n", null]);
    const { d, installed } = deps(p, { [DL(name)]: CLIENT }, [{ name, mtimeMs: 1 }]);
    expect(await guideToCredentials(CRED, d)).toBe(false);
    expect(installed).toEqual([]);
  });

  it("reports an unreadable path and an unreadable downloads folder", async () => {
    const p = scripted(["2", "", "/nowhere.json", "", null]);
    const { d } = deps(p, {});
    d.listDir = async () => {
      throw Object.assign(new Error("x"), { code: "EACCES" });
    };
    expect(await guideToCredentials(CRED, d)).toBe(false);
    const said = p.out.join("\n");
    expect(said).toMatch(/Cannot read .*nowhere\.json \(ENOENT\)/);
    expect(said).toMatch(/Cannot read .*Downloads \(EACCES\)/);
  });

  // Grok MW01 (0.38.0 review): a download replaced between the check and the yes must not be
  // installed unchecked. What goes into place is the content that was checked and shown.
  it("installs the content it checked, not whatever the file holds by the time of the yes", async () => {
    const name = "client_secret_x.json";
    const p = scripted(["2", "", "", ""]);
    const { d, installed } = deps(p, {}, [{ name, mtimeMs: 1 }]);
    let reads = 0;
    d.readFile = async () => (reads++ === 0 ? CLIENT : "replaced, unchecked");
    expect(await guideToCredentials(CRED, d)).toBe(true);
    expect(installed).toEqual([[CLIENT, CRED]]);
  });

  it("leaves a credentials.json that appeared meanwhile, and goes on with it", async () => {
    const name = "client_secret_x.json";
    const p = scripted(["2", "", "", "y"]);
    const { d } = deps(p, { [DL(name)]: CLIENT }, [{ name, mtimeMs: 1 }]);
    d.install = async () => {
      throw Object.assign(new Error("x"), { code: "EEXIST" });
    };
    expect(await guideToCredentials(CRED, d)).toBe(true);
    expect(p.out.join("\n")).toMatch(/appeared meanwhile/);
  });
});

describe("guideToCredentials, personal mode", () => {
  const PERSONAL = JSON.stringify({
    installed: {
      client_id: "177167-xyz.apps.googleusercontent.com",
      project_id: "spatial-garage-517321-n4",
      client_secret: "s",
      redirect_uris: ["http://localhost"],
    },
  });
  const name = "client_secret_177167-xyz.apps.googleusercontent.com.json";

  it("is the default: one page, the file, then the Gmail API on the file's project", async () => {
    const p = scripted(["", "", "", ""]);
    const { d, installed } = deps(p, { [DL(name)]: PERSONAL }, [{ name, mtimeMs: 1 }]);
    expect(await guideToCredentials(CRED, d)).toBe(true);
    expect(installed).toEqual([[PERSONAL, CRED]]);
    const said = p.out.join("\n");
    expect(said).toContain("https://console.cloud.google.com/auth/overview/personal");
    expect(said).toContain("only that account can authorize it");
    expect(said).toContain("Google shows the client secret only then");
    // The project personal mode made is only known from the file; the API link must open on it.
    expect(said).toContain("https://console.cloud.google.com/apis/library/gmail.googleapis.com?project=spatial-garage-517321-n4");
    expect(said).not.toContain("Publish app");
    expect(said).not.toContain("projectcreate");
    expect(p.asked.at(-1)).toMatch(/Gmail API is enabled/);
  });

  it("opens the API page unscoped, with a look at the top bar, when the file names no project", async () => {
    const p = scripted(["1", "", "", ""]);
    const { d } = deps(p, { [DL(name)]: CLIENT }, [{ name, mtimeMs: 1 }]);
    expect(await guideToCredentials(CRED, d)).toBe(true);
    const said = p.out.join("\n");
    expect(said).toContain("https://console.cloud.google.com/apis/library/gmail.googleapis.com\n");
    expect(said).toMatch(/check that the top bar shows the project/);
  });

  it("counts the saved file as done when the input ends at the API step", async () => {
    const p = scripted(["", "", ""]);
    const { d, installed } = deps(p, { [DL(name)]: PERSONAL }, [{ name, mtimeMs: 1 }]);
    expect(await guideToCredentials(CRED, d)).toBe(true);
    expect(installed).toHaveLength(1);
  });

  it("takes the project from a credentials.json that appeared meanwhile", async () => {
    const p = scripted(["", "", "", ""]);
    const { d } = deps(p, { [DL(name)]: CLIENT, [CRED]: PERSONAL }, [{ name, mtimeMs: 1 }]);
    d.install = async () => {
      throw Object.assign(new Error("x"), { code: "EEXIST" });
    };
    expect(await guideToCredentials(CRED, d)).toBe(true);
    expect(p.out.join("\n")).toContain("?project=spatial-garage-517321-n4");
  });

  it("asks again for an unknown way, and stops cleanly when the input ends", async () => {
    const p = scripted(["3", null]);
    const { d, installed } = deps(p, {});
    expect(await guideToCredentials(CRED, d)).toBe(false);
    expect(p.out.join("\n")).toMatch(/Type 1 or 2/);
    expect(installed).toEqual([]);
  });

  it("returns false when the input ends before a file is saved", async () => {
    const p = scripted(["", null]);
    const { d, installed } = deps(p, {});
    expect(await guideToCredentials(CRED, d)).toBe(false);
    expect(installed).toEqual([]);
  });
});

describe("the real file system", () => {
  it("lists only client files, copies without replacing, and tells absent from present", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mw-onb-"));
    try {
      await fs.writeFile(path.join(dir, "client_secret_a.json"), CLIENT);
      await fs.writeFile(path.join(dir, "other.json"), "{}");
      const d = defaultGuideDeps(scripted([]));
      expect((await d.listDir(dir)).map((e) => e.name)).toEqual(["client_secret_a.json"]);
      const to = path.join(dir, "cfg", "credentials.json");
      expect(await credentialsAbsent(to)).toBe(true);
      await d.install(CLIENT, to);
      expect(await fs.readFile(to, "utf8")).toBe(CLIENT);
      expect(await credentialsAbsent(to)).toBe(false);
      await expect(d.install("{}", to)).rejects.toMatchObject({ code: "EEXIST" });
      expect(await fs.readFile(to, "utf8")).toBe(CLIENT);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

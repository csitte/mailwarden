/**
 * A scripted IMAP server for tests: a Duplex the client writes commands to and reads answers
 * from, no socket. It holds folders with messages and answers the commands mailwarden sends,
 * and records every command, so a test can say what was (and was not) sent.
 */
import { Duplex } from "node:stream";
import type { Connector } from "../src/imap/client.js";

export interface FakeMessage {
  uid: number;
  flags: string[];
  internalDate: string; // "14-Nov-2026 08:00:38 +0000"
  raw: string; // the whole message, CRLF line ends
  structure?: string; // BODYSTRUCTURE as the server would print it
}

export interface FakeFolder {
  name: string; // wire name
  attrs: string[];
  messages: FakeMessage[];
}

export interface FakeServerOptions {
  folders: FakeFolder[];
  /** The password the server takes; a function lets a test change it while the server runs. */
  password?: string | (() => string);
  capabilities?: string;
  /** Repeats the login line in the NO that refuses it, as a careless server might (review 24.12.2026). */
  echoLogin?: boolean | ((command: string) => string);
  /** Drops the connection, unanswered, when a command matches (once per connection). */
  dropOn?: (command: string, connection: number) => boolean;
  /** The UIDVALIDITY EXAMINE reports; default 1. */
  uidValidity?: () => number;
  /** Answers `UID SEARCH` in a folder; default: substring of the raw message, case-insensitive. */
  search?: (folder: FakeFolder, words: string[]) => number[];
  /**
   * Lines sent after the answers to a `UID FETCH` and before its tagged OK, as a server sends an
   * unsolicited FETCH when another client changed a flag meanwhile.
   */
  unsolicited?: (command: string, folder: FakeFolder) => string | undefined;
}

export function fakeImap(opts: FakeServerOptions): { connector: Connector; commands: string[]; connections: () => number } {
  const commands: string[] = [];
  let connections = 0;
  const caps = opts.capabilities ?? "IMAP4rev1 SASL-IR AUTH=PLAIN LITERAL- SPECIAL-USE MOVE UIDPLUS";
  const connector: Connector = () => {
    const connection = ++connections;
    let selected: FakeFolder | undefined;
    let pending = "";
    const duplex: Duplex = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        // One character per byte, so a literal's count is counted in bytes, as a server counts it.
        pending += chunk.toString("latin1");
        const utf8 = (bytes: string) => Buffer.from(bytes, "latin1").toString("utf8");
        let eol: number;
        while ((eol = pending.indexOf("\r\n")) >= 0) {
          let line = utf8(pending.slice(0, eol));
          pending = pending.slice(eol + 2);
          // A non-synchronizing literal: its bytes follow the line and the command goes on after.
          for (let lit = /\{(\d+)\+\}$/.exec(line); lit; lit = /\{(\d+)\+\}$/.exec(line)) {
            const n = Number(lit[1]);
            line = line.slice(0, -lit[0].length) + JSON.stringify(utf8(pending.slice(0, n)));
            const rest = pending.slice(n);
            const eol2 = rest.indexOf("\r\n");
            line += utf8(rest.slice(0, eol2));
            pending = rest.slice(eol2 + 2);
          }
          handle(line);
        }
        cb();
      },
    });
    const send = (s: string) => duplex.push(Buffer.from(s, "utf8"));
    const handle = (line: string) => {
      const sp = line.indexOf(" ");
      const tag = line.slice(0, sp);
      const cmd = line.slice(sp + 1);
      commands.push(cmd);
      if (opts.dropOn?.(cmd, connection)) {
        duplex.destroy();
        return;
      }
      const ok = (extra = "") => send(`${tag} OK ${extra}done\r\n`);
      if (cmd === "CAPABILITY") {
        send(`* CAPABILITY ${caps}\r\n`);
        return ok();
      }
      if (cmd.startsWith("AUTHENTICATE PLAIN ")) {
        const [, , pw] = Buffer.from(cmd.slice(19), "base64").toString("utf8").split("\0");
        const want = typeof opts.password === "function" ? opts.password() : (opts.password ?? "pw");
        return pw === want ? ok() : send(`${tag} NO ${opts.echoLogin ? `[AUTHENTICATIONFAILED] authentication failed: ${typeof opts.echoLogin === "function" ? opts.echoLogin(cmd) : cmd}` : "authentication failed"}\r\n`);
      }
      if (cmd.startsWith("LOGIN ")) {
        const pw = JSON.parse(cmd.slice(cmd.indexOf("\" \"") + 2));
        const want = typeof opts.password === "function" ? opts.password() : (opts.password ?? "pw");
        return pw === want ? ok() : send(`${tag} NO ${opts.echoLogin ? `[AUTHENTICATIONFAILED] authentication failed: ${typeof opts.echoLogin === "function" ? opts.echoLogin(cmd) : cmd}` : "authentication failed"}\r\n`);
      }
      if (cmd === "LOGOUT") {
        send("* BYE bye\r\n");
        ok();
        return duplex.push(null);
      }
      if (cmd.startsWith("LIST ")) {
        for (const f of opts.folders) send(`* LIST (${f.attrs.join(" ")}) "/" ${/[ "]/.test(f.name) ? JSON.stringify(f.name) : f.name}\r\n`);
        return ok();
      }
      if (cmd.startsWith("EXAMINE ")) {
        const name = JSON.parse(cmd.slice(8));
        selected = opts.folders.find((f) => f.name === name);
        if (!selected) return send(`${tag} NO no such folder\r\n`);
        send(`* ${selected.messages.length} EXISTS\r\n* OK [UIDVALIDITY ${opts.uidValidity?.() ?? 1}] ok\r\n`);
        return send(`${tag} OK [READ-ONLY] EXAMINE done\r\n`);
      }
      if (cmd.startsWith("SELECT ")) {
        const name = JSON.parse(cmd.slice(7));
        selected = opts.folders.find((f) => f.name === name);
        if (!selected) return send(`${tag} NO no such folder\r\n`);
        send(`* ${selected.messages.length} EXISTS\r\n* OK [PERMANENTFLAGS (\\Seen \\Flagged \\Deleted \\*)] ok\r\n`);
        return send(`${tag} OK [READ-WRITE] SELECT done\r\n`);
      }
      if (cmd.startsWith("UID STORE ")) {
        const m = /^UID STORE (\S+) ([+-])FLAGS\.SILENT \(([^)]*)\)$/.exec(cmd)!;
        const flags = m[3].split(" ").filter(Boolean);
        for (const msg of selected!.messages.filter((x) => m[1].split(",").map(Number).includes(x.uid))) {
          if (m[2] === "+") for (const f of flags) if (!msg.flags.some((x) => x.toLowerCase() === f.toLowerCase())) msg.flags.push(f);
          if (m[2] === "-") msg.flags = msg.flags.filter((x) => !flags.some((f) => f.toLowerCase() === x.toLowerCase()));
        }
        return ok();
      }
      if (cmd.startsWith("UID MOVE ")) {
        const m = /^UID MOVE (\S+) "(.*)"$/.exec(cmd)!;
        const target = opts.folders.find((f) => f.name === m[2]);
        if (!target) return send(`${tag} NO [TRYCREATE] no such folder\r\n`);
        for (const uid of m[1].split(",").map(Number)) {
          const i = selected!.messages.findIndex((x) => x.uid === uid);
          if (i < 0) continue;
          const [msg] = selected!.messages.splice(i, 1);
          const newUid = Math.max(0, ...target.messages.map((x) => x.uid)) + 1;
          target.messages.push({ ...msg, uid: newUid });
          send(`* OK [COPYUID 1 ${uid} ${newUid}] moved\r\n* ${i + 1} EXPUNGE\r\n`);
        }
        return ok();
      }
      if (cmd.startsWith("UID SEARCH ")) {
        const words = [...cmd.matchAll(/TEXT "((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
        const uids = opts.search
          ? opts.search(selected!, words)
          : selected!.messages.filter((m) => words.every((w) => m.raw.toLowerCase().includes(w.toLowerCase()))).map((m) => m.uid);
        send(`* SEARCH${uids.map((u) => ` ${u}`).join("")}\r\n`);
        return ok();
      }
      if (cmd.startsWith("UID FETCH ")) {
        const m = /^UID FETCH (\S+) \((.*)\)$/.exec(cmd)!;
        const set = m[1];
        const items = m[2];
        const wanted = set === "1:*" ? selected!.messages : selected!.messages.filter((x) => set.split(",").map(Number).includes(x.uid));
        selected!.messages.indexOf(wanted[0]);
        for (const msg of wanted) {
          const seq = selected!.messages.indexOf(msg) + 1;
          const parts = [`UID ${msg.uid}`];
          if (items.includes("FLAGS")) parts.push(`FLAGS (${msg.flags.join(" ")})`);
          if (items.includes("INTERNALDATE")) parts.push(`INTERNALDATE "${msg.internalDate}"`);
          if (items.includes("RFC822.SIZE")) parts.push(`RFC822.SIZE ${Buffer.byteLength(msg.raw)}`);
          if (items.includes("BODYSTRUCTURE")) parts.push(`BODYSTRUCTURE ${msg.structure ?? '("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 1 1 NIL NIL NIL NIL)'}`);
          let literal: Buffer | undefined;
          let label = "";
          if (items.includes("BODY.PEEK[HEADER]")) {
            const head = msg.raw.slice(0, msg.raw.indexOf("\r\n\r\n") + 4);
            literal = Buffer.from(head, "utf8");
            label = "BODY[HEADER]";
          } else if (items.includes("BODY.PEEK[]")) {
            literal = Buffer.from(msg.raw, "utf8");
            label = "BODY[]";
          }
          if (literal) {
            send(`* ${seq} FETCH (${parts.join(" ")} ${label} {${literal.length}}\r\n`);
            duplex.push(literal);
            send(")\r\n");
          } else send(`* ${seq} FETCH (${parts.join(" ")})\r\n`);
        }
        const extra = opts.unsolicited?.(cmd, selected!);
        if (extra) send(extra);
        return ok();
      }
      send(`${tag} BAD unknown command\r\n`);
    };
    setImmediate(() => send("* OK [CAPABILITY " + caps + "] fake ready\r\n"));
    return duplex;
  };
  return { connector, commands, connections: () => connections };
}

/** A message as text with CRLF line ends. */
export function rawMessage(lines: string[]): string {
  return lines.join("\r\n");
}

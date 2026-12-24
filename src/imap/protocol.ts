/**
 * The IMAP wire format, pure: splitting a byte stream into responses, reading a response into
 * values, the command allowlist, and modified UTF-7 for folder names. No socket here, so a corpus
 * can hold every piece of it.
 */

/**
 * One parsed value of a response. An atom or quoted string is a `string`, a literal is a `Buffer`
 * (headers and bodies arrive as literals and stay bytes until someone knows their charset), `NIL`
 * is `null`, and a parenthesized list is an array.
 */
export type ImapValue = string | Buffer | null | ImapValue[];

/** One server response: the text around its literals, and the literals in order. */
export interface RawResponse {
  /** Text segments; segment i is followed by literal i when there is one. */
  segments: string[];
  literals: Buffer[];
}

const LITERAL_AT_END = /\{(\d+)\+?\}$/;

/**
 * Splits a byte stream into complete responses. Feed it what the socket delivers; it returns the
 * responses that are complete and keeps the rest for the next call. A response is a line, plus
 * any literal (`{n}` at the end of a line) and the line that continues after it.
 */
export class ResponseSplitter {
  private buf: Buffer = Buffer.alloc(0);
  private pending: RawResponse | undefined;

  push(chunk: Buffer): RawResponse[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: RawResponse[] = [];
    for (;;) {
      const cur = this.pending;
      if (cur && cur.segments.length === cur.literals.length + 1 && this.awaitingLiteral(cur)) {
        const need = this.awaitingLiteral(cur)!;
        if (this.buf.length < need) break;
        cur.literals.push(this.buf.subarray(0, need));
        this.buf = this.buf.subarray(need);
        continue;
      }
      const eol = this.buf.indexOf("\r\n");
      if (eol < 0) break;
      const line = this.buf.subarray(0, eol).toString("latin1");
      this.buf = this.buf.subarray(eol + 2);
      const resp = cur ?? { segments: [], literals: [] };
      resp.segments.push(line);
      if (LITERAL_AT_END.test(line)) {
        this.pending = resp;
        continue;
      }
      this.pending = undefined;
      out.push(resp);
    }
    return out;
  }

  /** The size of the literal the last segment announces, if its bytes have not arrived yet. */
  private awaitingLiteral(r: RawResponse): number | undefined {
    if (r.literals.length >= r.segments.length) return undefined;
    const m = LITERAL_AT_END.exec(r.segments[r.segments.length - 1]);
    return m ? Number(m[1]) : undefined;
  }
}

/** The response as one line of text, literals shown as `{n}` — for messages and logs. */
export function responseText(r: RawResponse): string {
  return r.segments.join(" ");
}

const SECTION_NAME = /^(BODY|BODY\.PEEK|BINARY|BINARY\.PEEK|BINARY\.SIZE)$/i;

/**
 * Reads the values of a response, after its first `skip` words (the `*` and the number of
 * `* 12 FETCH`, say). Atoms keep `[...]` sections whole, so `BODY[HEADER.FIELDS (FROM)]` is one
 * atom, and `<0>` partial markers stay on the atom too. Response codes (`[UIDVALIDITY 1]`,
 * `[PERMANENTFLAGS (...)]`) are not read structurally here: they come apart into plain atoms, and
 * callers that need one read it from the response text.
 */
export function parseValues(r: RawResponse): ImapValue[] {
  const stack: ImapValue[][] = [[]];
  const top = () => stack[stack.length - 1];
  // For each open list: whether it is a flag list (it follows FLAGS). A flag is an atom whatever
  // brackets it holds; no section name is ever read inside one.
  const flagLists: boolean[] = [false];
  r.segments.forEach((seg, i) => {
    let text = seg;
    const hasLiteral = i < r.literals.length;
    if (hasLiteral) text = text.replace(LITERAL_AT_END, "");
    let p = 0;
    while (p < text.length) {
      const c = text[p];
      if (c === " ") {
        p++;
      } else if (c === "(") {
        const list: ImapValue[] = [];
        const before = top()[top().length - 1];
        top().push(list);
        stack.push(list);
        flagLists.push(typeof before === "string" && /^FLAGS$/i.test(before));
        p++;
      } else if (c === ")") {
        if (stack.length > 1) {
          stack.pop();
          flagLists.pop();
        }
        p++;
      } else if (c === '"') {
        let s = "";
        p++;
        while (p < text.length && text[p] !== '"') {
          if (text[p] === "\\" && p + 1 < text.length) p++;
          s += text[p++];
        }
        p++;
        top().push(s);
      } else {
        let s = "";
        let depth = 0;
        while (p < text.length) {
          const d = text[p];
          // Only a section name (BODY[...], BODY.PEEK[...], BINARY[...]) outside a flag list opens
          // a bracket that may hold spaces and parentheses. A `[` anywhere else is a plain
          // character: a keyword such as `seen[` or `[seen`, which RFC 3501 allows and another
          // client may set, would otherwise swallow the rest of the line, and the message with it.
          if (d === "[" && (depth > 0 || (!flagLists[flagLists.length - 1] && SECTION_NAME.test(s)))) depth++;
          else if (d === "]" && depth > 0) depth--;
          else if (depth === 0 && (d === " " || d === "(" || d === ")")) break;
          s += d;
          p++;
        }
        top().push(s.toUpperCase() === "NIL" ? null : s);
      }
    }
    if (hasLiteral) top().push(r.literals[i]);
  });
  return stack[0];
}

/** A list of alternating keys and values (`FETCH (UID 4 FLAGS (\Seen))`) as a map, keys upper-cased. */
export function pairs(list: ImapValue[]): Map<string, ImapValue> {
  const m = new Map<string, ImapValue>();
  for (let i = 0; i + 1 < list.length; i += 2) {
    const k = list[i];
    if (typeof k === "string") m.set(k.toUpperCase(), list[i + 1]);
  }
  return m;
}

/** A value as text: a literal is read as UTF-8, NIL as the empty string, a list as nothing. */
export function asText(v: ImapValue | undefined): string {
  if (typeof v === "string") return v;
  if (Buffer.isBuffer(v)) return v.toString("utf8");
  return "";
}

// ---- what may be sent ----

/**
 * The commands mailwarden sends, and nothing else: every command passes here before it reaches
 * the socket. The IMAP counterpart of `src/egress.ts`.
 *
 * Never on the list: EXPUNGE and UID EXPUNGE (the hard delete), DELETE (a folder), RENAME, APPEND,
 * COPY, CREATE, and any STORE of the `\Deleted` flag; SELECT, STORE and MOVE only with the write
 * set (`read` opens every folder with EXAMINE, which the server keeps read-only itself).
 */
const READ_COMMANDS = /^(CAPABILITY|NOOP|LOGOUT|LOGIN|AUTHENTICATE (PLAIN|XOAUTH2)|LIST|EXAMINE|UID SEARCH|UID FETCH)( |$)/;
const WRITE_COMMANDS = /^(SELECT|UID STORE|UID MOVE)( |$)/;
const FETCH_FORM = /^UID FETCH [0-9:,*]+ \((UID|FLAGS|INTERNALDATE|RFC822\.SIZE|BODYSTRUCTURE|BODY\.PEEK\[[^\]]*\](<\d+\.\d+>)?)( (UID|FLAGS|INTERNALDATE|RFC822\.SIZE|BODYSTRUCTURE|BODY\.PEEK\[[^\]]*\](<\d+\.\d+>)?))*\)$/;
const STORE_FORM = /^UID STORE [0-9:,]+ [+-]FLAGS\.SILENT \(([^)]*)\)$/;
const QUOTED = String.raw`"(?:[^"\\\r\n]|\\.)*"`;
const SELECT_FORM = new RegExp(`^SELECT ${QUOTED}$`);
const MOVE_FORM = new RegExp(`^UID MOVE [0-9:,]+ ${QUOTED}$`);

/**
 * The command with every counted literal (`{n}` or `{n+}`, CRLF, then n bytes) taken out, so what
 * is left is the command's own text. Throws when a count runs past the end. A `{n}` inside a
 * quoted string is text, not a literal: the server ends the command at the first line break there,
 * so it stays in what is left and the line break with it.
 */
function outsideLiterals(command: string): string {
  const b = Buffer.from(command, "utf8").toString("latin1"); // one character per byte
  const literal = /\{(\d{1,6})\+?\}\r\n/y;
  let out = "";
  let inQuote = false;
  let p = 0;
  while (p < b.length) {
    const c = b[p];
    if (inQuote) {
      if (c === "\\" && p + 1 < b.length) {
        out += b.slice(p, p + 2);
        p += 2;
        continue;
      }
      if (c === '"') inQuote = false;
      out += c;
      p++;
      continue;
    }
    if (c === '"') {
      inQuote = true;
      out += c;
      p++;
      continue;
    }
    literal.lastIndex = p;
    const m = literal.exec(b);
    if (m) {
      p += m[0].length + Number(m[1]);
      if (p > b.length) throw new Error("IMAP command refused: a literal runs past the end of the command");
      continue;
    }
    out += c;
    p++;
  }
  return out;
}

/** How long a run of a secret must be before a word holding it counts as a (partial) echo. */
const ECHO_RUN = 8;

/**
 * The server's words with every secret taken out: each secret where it appears whole, and every
 * word touched by a run of `ECHO_RUN` characters of one (case ignored, spaces counted, so a cut-off
 * echo of a password with spaces is caught as well), so a server that echoes the login line, or a
 * piece of it, does not put the password into an error message. A shorter piece stays: that is the
 * price of not cutting ordinary words. Pure; exported for tests.
 */
export function withoutSecrets(text: string, secrets: string[]): string {
  const live = secrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  if (live.length === 0) return text;
  // A leading response code such as `[UNAVAILABLE]` stays readable: it decides whether a refusal
  // counts against the password. Only a bare uppercase atom is kept, which no password echo is.
  const code = /^\s*\[[A-Z-]+\]/.exec(text)?.[0] ?? "";
  let out = text.slice(code.length);
  for (const s of live) out = out.split(s).join("[redacted]");
  const lower = out.toLowerCase();
  const secretsLower = live.map((s) => s.toLowerCase());
  const touched = new Array<boolean>(out.length).fill(false);
  for (let i = 0; i + ECHO_RUN <= lower.length; i++) {
    const run = lower.slice(i, i + ECHO_RUN);
    if (secretsLower.some((s) => s.includes(run))) touched.fill(true, i, i + ECHO_RUN);
  }
  let result = "";
  for (const m of out.matchAll(/\S+|\s+/g)) {
    const from = m.index!;
    const isWord = !/^\s/.test(m[0]);
    result += isWord && touched.slice(from, from + m[0].length).includes(true) ? "[redacted]" : m[0];
  }
  return code + result;
}

export type CommandSet = "read" | "write";

/** Throws unless `command` may be sent with the given set. Pure; exported for tests. */
export function assertAllowed(command: string, set: CommandSet): void {
  const word = command.split(" ", 2).join(" ");
  // A line break outside a counted literal would end this command and start another one, which
  // the checks below never saw. Every caller quotes or counts its arguments; this holds without them.
  if (/[\r\n\0]/.test(outsideLiterals(command))) {
    throw new Error(`IMAP command refused: a line break or NUL outside a counted literal (${word})`);
  }
  if (READ_COMMANDS.test(command)) {
    if (command.startsWith("UID FETCH") && !FETCH_FORM.test(command)) {
      throw new Error(`IMAP command refused: only UID, FLAGS, INTERNALDATE, RFC822.SIZE, BODYSTRUCTURE and BODY.PEEK may be fetched (${command.slice(0, 80)})`);
    }
    return;
  }
  if (set === "write" && WRITE_COMMANDS.test(command)) {
    if (command.startsWith("UID STORE")) {
      const m = STORE_FORM.exec(command);
      if (!m) throw new Error(`IMAP command refused: STORE only as +FLAGS.SILENT or -FLAGS.SILENT (${command.slice(0, 80)})`);
      if (/\\Deleted\b/i.test(m[1])) throw new Error("IMAP command refused: the \\Deleted flag is a hard delete; mailwarden never sets it");
    }
    if (command.startsWith("SELECT") && !SELECT_FORM.test(command)) throw new Error(`IMAP command refused: SELECT takes one quoted folder name (${command.slice(0, 80)})`);
    if (command.startsWith("UID MOVE") && !MOVE_FORM.test(command)) throw new Error(`IMAP command refused: MOVE takes UIDs and one quoted folder name (${command.slice(0, 80)})`);
    return;
  }
  throw new Error(`IMAP command refused: ${word} is not on mailwarden's ${set === "read" ? "read-only " : ""}allowlist`);
}

/** A string as an IMAP quoted string. Refuses line breaks, which a quoted string cannot carry. */
export function quoted(s: string): string {
  if (/[\r\n\0]/.test(s)) throw new Error("IMAP quoted string cannot contain a line break or NUL");
  return `"${s.replace(/(["\\])/g, "\\$1")}"`;
}

// ---- modified UTF-7 (RFC 3501 5.1.3), for folder names ----

/** `Entw&APw-rfe` to `Entwürfe`. An undecodable run is left as it stands. */
export function decodeMailboxName(s: string): string {
  return s.replace(/&([^-]*)-/g, (all, b64: string) => {
    if (b64 === "") return "&";
    const bytes = Buffer.from(b64.replace(/,/g, "/"), "base64");
    if (bytes.length % 2) return all;
    let out = "";
    for (let i = 0; i < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
    return out;
  });
}

/** `Entwürfe` to `Entw&APw-rfe`. */
export function encodeMailboxName(s: string): string {
  let out = "";
  let run = "";
  const flush = () => {
    if (!run) return;
    const buf = Buffer.alloc(run.length * 2);
    for (let i = 0; i < run.length; i++) buf.writeUInt16BE(run.charCodeAt(i), i * 2);
    out += `&${buf.toString("base64").replace(/=+$/, "").replace(/\//g, ",")}-`;
    run = "";
  };
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += ch === "&" ? "&-" : ch;
    } else {
      run += ch; // a character outside the BMP is two UTF-16 units, which is what UTF-7 wants
    }
  }
  flush();
  return out;
}

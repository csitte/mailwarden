/**
 * An RFC 5322 message as the Gmail API describes it: the `payload` part tree of `messages.get`
 * with `format=full`. Pure, so a corpus can hold it.
 *
 * What it keeps from Gmail's shape, because the tools read it: part ids (`""` for the top, then
 * `0`, `1`, `0.1` ...), headers as name/value pairs with folded lines joined, `body.data` as
 * base64url of the bytes after the transfer encoding is undone (in the part's own charset; the
 * reader decodes by `charset=`), and `body.attachmentId` instead of data for an attachment.
 * Header values stay raw, RFC 2047 encoded-words included: mailwarden decodes them itself, as it
 * does for what Google sends.
 */
import type { gmail_v1 } from "@googleapis/gmail";
import { decodeRfc2047 } from "../rfc2047.js";

export interface Header {
  name: string;
  value: string;
}

/** Splits head and body at the first empty line. */
function splitEntity(raw: Buffer): { head: Buffer; body: Buffer } {
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i] === 0x0a && raw[i + 1] === 0x0a) return { head: raw.subarray(0, i), body: raw.subarray(i + 2) };
    if (raw[i] === 0x0a && raw[i + 1] === 0x0d && raw[i + 2] === 0x0a) return { head: raw.subarray(0, i), body: raw.subarray(i + 3) };
  }
  return { head: raw, body: Buffer.alloc(0) };
}

/**
 * Header bytes as text: UTF-8 where they are valid UTF-8 (RFC 6532 allows raw UTF-8 in headers),
 * otherwise Latin-1, so no byte is lost to a replacement character.
 */
function headerText(b: Buffer): string {
  const s = b.toString("utf8");
  return s.includes("\ufffd") ? b.toString("latin1") : s;
}

/** Header lines, unfolded, in the order they stand. Pure; exported for tests. */
export function parseHeaders(head: Buffer): Header[] {
  const out: Header[] = [];
  for (const line of headerText(head).split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) {
      out[out.length - 1].value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    out.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() });
  }
  return out;
}

export const headerValue = (hs: readonly Header[], name: string): string =>
  hs.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

/** A parameter of a structured header (`boundary`, `charset`, `name`, `filename`), RFC 2231 included. */
export function headerParam(value: string, param: string): string | undefined {
  const p = param.toLowerCase();
  // RFC 2231: name*=charset'lang'pct-encoded, or continued name*0*=..., name*1*=...
  const pieces: { i: number; v: string; enc: boolean }[] = [];
  for (const m of value.matchAll(/;\s*([\w.-]+)\*(\d+)?(\*)?\s*=\s*("([^"]*)"|[^;\s]*)/g)) {
    if (m[1].toLowerCase() !== p) continue;
    pieces.push({ i: m[2] ? Number(m[2]) : 0, v: m[5] ?? m[4], enc: m[3] === "*" || !m[2] });
  }
  if (pieces.length) {
    pieces.sort((a, b) => a.i - b.i);
    let charset = "utf-8";
    let bytes: number[] = [];
    pieces.forEach((pc, idx) => {
      let v = pc.v;
      if (idx === 0 && pc.enc) {
        const q = /^([^']*)'[^']*'(.*)$/.exec(v);
        if (q) {
          charset = q[1] || charset;
          v = q[2];
        }
      }
      if (pc.enc) bytes = bytes.concat([...Buffer.from(decodeURIComponentBytes(v))]);
      else bytes = bytes.concat([...Buffer.from(v, "utf8")]);
    });
    try {
      return new TextDecoder(charset).decode(Uint8Array.from(bytes));
    } catch {
      return Buffer.from(bytes).toString("utf8");
    }
  }
  const m = new RegExp(`(?:^|;)\\s*${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*("((?:[^"\\\\]|\\\\.)*)"|[^;\\s]+)`, "i").exec(value);
  if (!m) return undefined;
  return m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[1];
}

function decodeURIComponentBytes(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && /^[0-9a-f]{2}$/i.test(s.slice(i + 1, i + 3))) {
      out.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(...Buffer.from(s[i], "utf8"));
  }
  return Uint8Array.from(out);
}

/** The bytes of a body after its Content-Transfer-Encoding is undone. Pure; exported for tests. */
export function decodeTransfer(body: Buffer, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (enc === "base64") return Buffer.from(body.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  if (enc === "quoted-printable") {
    const s = body.toString("latin1").replace(/=\r?\n/g, "");
    const out: number[] = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
        out.push(parseInt(s.slice(i + 1, i + 3), 16));
        i += 2;
      } else out.push(s.charCodeAt(i) & 0xff);
    }
    return Buffer.from(out);
  }
  return body;
}

/** The body parts of a multipart body, split at its boundary lines; preamble and epilogue dropped. */
function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const text = body.toString("latin1");
  const delim = `--${boundary}`;
  const parts: Buffer[] = [];
  let pos = 0;
  let start = -1;
  for (;;) {
    let idx = text.indexOf(delim, pos);
    // A delimiter counts only at the start of a line.
    while (idx > 0 && text[idx - 1] !== "\n") idx = text.indexOf(delim, idx + 1);
    if (idx < 0) break;
    if (start >= 0) {
      let end = idx;
      if (text[end - 1] === "\n") end--;
      if (text[end - 1] === "\r") end--;
      parts.push(body.subarray(start, end));
    }
    const after = idx + delim.length;
    if (text.startsWith("--", after)) break;
    const eol = text.indexOf("\n", after);
    if (eol < 0) break;
    start = eol + 1;
    pos = eol + 1;
  }
  return parts;
}

/** The file name a part carries, decoded, or "" for none. */
export function partFilename(headers: readonly Header[]): string {
  const cd = headerValue(headers, "Content-Disposition");
  const ct = headerValue(headers, "Content-Type");
  const raw = (cd && headerParam(cd, "filename")) || (ct && headerParam(ct, "name")) || "";
  return raw ? decodeRfc2047(raw) : "";
}

function isAttachment(headers: readonly Header[], mimeType: string): boolean {
  if (partFilename(headers)) return true;
  return /^\s*attachment\b/i.test(headerValue(headers, "Content-Disposition")) && !mimeType.startsWith("multipart/");
}

export interface ParsedLeaf {
  partId: string;
  mimeType: string;
  filename: string;
  data: Buffer;
}

/**
 * The Gmail-shaped payload of a raw message. `attachmentIdFor` names the attachment id of a part;
 * `leaves` collects every leaf with its decoded bytes, for `attachments.get` and the snippet.
 */
export function toPayload(
  raw: Buffer,
  attachmentIdFor: (partId: string) => string,
  leaves: ParsedLeaf[] = [],
): gmail_v1.Schema$MessagePart {
  const walk = (entity: Buffer, partId: string, depth: number): gmail_v1.Schema$MessagePart => {
    const { head, body } = splitEntity(entity);
    const headers = parseHeaders(head);
    const ct = headerValue(headers, "Content-Type") || "text/plain";
    const mimeType = (ct.split(";", 1)[0].trim() || "text/plain").toLowerCase();
    const filename = partFilename(headers);
    const boundary = headerParam(ct, "boundary");
    if (mimeType.startsWith("multipart/") && boundary && depth < 20) {
      const children = splitMultipart(body, boundary);
      return {
        partId,
        mimeType,
        filename,
        headers,
        body: { size: 0 },
        parts: children.map((c, i) => walk(c, partId === "" ? String(i) : `${partId}.${i}`, depth + 1)),
      };
    }
    const data = decodeTransfer(body, headerValue(headers, "Content-Transfer-Encoding"));
    leaves.push({ partId, mimeType, filename, data });
    if (isAttachment(headers, mimeType)) {
      return { partId, mimeType, filename, headers, body: { attachmentId: attachmentIdFor(partId), size: data.length } };
    }
    return { partId, mimeType, filename, headers, body: { size: data.length, data: data.toString("base64url") } };
  };
  return walk(raw, "", 0);
}

/** Attachment file names from a BODYSTRUCTURE, without fetching the body. */
export function filenamesFromStructure(v: unknown): string[] {
  const out: string[] = [];
  const visit = (node: unknown) => {
    if (!Array.isArray(node)) return;
    // A multipart is a list that starts with lists; a single part starts with its type string.
    if (Array.isArray(node[0])) {
      for (const child of node) if (Array.isArray(child)) visit(child);
      return;
    }
    const params = node[2];
    const disposition = node.find((x, i) => i >= 7 && Array.isArray(x) && typeof x[0] === "string" && Array.isArray(x[1]));
    const fromList = (list: unknown, key: string) => {
      if (!Array.isArray(list)) return undefined;
      for (let i = 0; i + 1 < list.length; i += 2) {
        const k = list[i];
        const val = list[i + 1];
        if (typeof k === "string" && k.toLowerCase() === key && typeof val === "string") return val;
      }
      return undefined;
    };
    const name =
      (Array.isArray(disposition) && (fromList(disposition[1], "filename") ?? fromList(disposition[1], "filename*"))) ||
      fromList(params, "name");
    if (name) out.push(decodeRfc2047(name));
  };
  visit(v);
  return out;
}

/** The snippet Gmail shows: the start of the text, whitespace folded, about 140 characters. */
export function snippetFrom(leaves: readonly ParsedLeaf[], charsetOf: (l: ParsedLeaf) => string): string {
  const text = leaves.find((l) => l.mimeType === "text/plain" && !l.filename);
  const html = leaves.find((l) => l.mimeType === "text/html" && !l.filename);
  const pick = text ?? html;
  if (!pick) return "";
  let s = charsetOf(pick);
  if (pick === html) s = s.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  return s.replace(/\s+/g, " ").trim().slice(0, 140);
}

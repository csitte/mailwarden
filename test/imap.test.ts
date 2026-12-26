import { describe, expect, it } from "vitest";
import {
  assertAllowed,
  decodeMailboxName,
  encodeMailboxName,
  pairs,
  parseValues,
  ResponseSplitter,
  withoutSecrets,
} from "../src/imap/protocol.js";

const ECHO = 8; // the run of a secret that counts as an echo (ECHO_RUN in protocol.ts)
import { decodeTransfer, filenamesFromStructure, headerParam, parseHeaders, toPayload, type ParsedLeaf } from "../src/imap/mime.js";
import { folderRole, ImapMailbox, isLoginRefusal, LOGIN_PAUSE_MS, requiredFreeWords, threadRoot, validKeyword } from "../src/imap/mailbox.js";
import { ImapCommandError, ImapSession } from "../src/imap/client.js";
import { parseImapConfig, readSetupArgs } from "../src/imap/config.js";
import { Gmail } from "../src/gmail.js";
import { parseAuthentication, setTrustedAuthservId, TRUSTED_AUTHSERV_ID } from "../src/authentication.js";
import { fakeImap, rawMessage, type FakeFolder } from "./imap-fake.js";
import { bulkUnsubscribe, resetContactedSenders, unsubscribeThread, type UnsubscribeDeps } from "../src/unsubscribe.js";

describe("IMAP wire format", () => {
  it("splits responses at line ends and keeps a literal with its line, even across chunks", () => {
    const s = new ResponseSplitter();
    const out = [
      ...s.push(Buffer.from("* 1 FETCH (UID 7 BODY[HEADER] {5}\r\nab")),
      ...s.push(Buffer.from("c\r\n)\r\n* OK done\r\nM1 OK fine\r\n")),
    ];
    expect(out).toHaveLength(3);
    expect(out[0].literals[0].toString()).toBe("abc\r\n");
    const v = parseValues(out[0]);
    expect(v.slice(0, 2)).toEqual(["*", "1"]);
    const p = pairs(v[3] as never);
    expect(p.get("UID")).toBe("7");
    expect((p.get("BODY[HEADER]") as Buffer).toString()).toBe("abc\r\n");
  });

  it("keeps a section with spaces as one atom and reads NIL, quoted strings and lists", () => {
    const s = new ResponseSplitter();
    const [r] = s.push(Buffer.from('* LIST (\\HasNoChildren \\Archive) "/" Archiv\r\n'));
    expect(parseValues(r)).toEqual(["*", "LIST", ["\\HasNoChildren", "\\Archive"], "/", "Archiv"]);
    const [f] = s.push(Buffer.from('* 2 FETCH (BODY[HEADER.FIELDS (FROM SUBJECT)] NIL X "a \\"b\\"")\r\n'));
    expect(pairs(parseValues(f)[3] as never).get("BODY[HEADER.FIELDS (FROM SUBJECT)]")).toBeNull();
    expect(pairs(parseValues(f)[3] as never).get("X")).toBe('a "b"');
  });

  it("reads a keyword with a bracket as a plain atom, so the rest of the line is not swallowed", () => {
    // A keyword may carry `[` (RFC 3501 allows it, another client may set one): only a section
    // name such as BODY[ opens a bracket that may hold spaces.
    const s = new ResponseSplitter();
    const [r] = s.push(Buffer.from("* 3 FETCH (UID 9 FLAGS (seen[ \\Seen) BODY.PEEK[HEADER] {5}\r\nabc\r\n)\r\n"));
    const p = pairs(parseValues(r)[3] as never);
    expect(p.get("FLAGS")).toEqual(["seen[", "\\Seen"]);
    expect(p.get("UID")).toBe("9");
    expect((p.get("BODY.PEEK[HEADER]") as Buffer).toString()).toBe("abc\r\n");
    expect(validKeyword("seen[")).toBe(false);
  });

  it("reads keywords that open a bracket or look like a section name as plain flags, in any order", () => {
    const s = new ResponseSplitter();
    for (const kw of ["[seen", "body[x", "BODY[HEADER"]) {
      const [a] = s.push(Buffer.from(`* 1 FETCH (UID 5 FLAGS (\\Seen ${kw}) BODY[HEADER] {3}\r\na:b)\r\n`));
      const pa = pairs(parseValues(a)[3] as never);
      expect(pa.get("FLAGS")).toEqual(["\\Seen", kw]);
      expect((pa.get("BODY[HEADER]") as Buffer).toString()).toBe("a:b");
      const [b] = s.push(Buffer.from(`* 1 FETCH (FLAGS (${kw} \\Seen) UID 5)\r\n`));
      const pb = pairs(parseValues(b)[3] as never);
      expect(pb.get("FLAGS")).toEqual([kw, "\\Seen"]);
      expect(pb.get("UID")).toBe("5");
    }
    // A folder name with brackets stays whole.
    const [l] = s.push(Buffer.from('* LIST (\\HasNoChildren) "/" [Gmail]/Drafts\r\n'));
    expect(parseValues(l)[4]).toBe("[Gmail]/Drafts");
  });

  it("decodes and encodes modified UTF-7 folder names", () => {
    expect(decodeMailboxName("Entw&APw-rfe")).toBe("Entwürfe");
    expect(decodeMailboxName("Gel&APY-scht")).toBe("Gelöscht");
    expect(decodeMailboxName("A&-B")).toBe("A&B");
    for (const n of ["Entwürfe", "Gelöscht", "A&B", "日本語", "MCP/Snoozed/2026-12-24"]) expect(decodeMailboxName(encodeMailboxName(n))).toBe(n);
    expect(encodeMailboxName("Entwürfe")).toBe("Entw&APw-rfe");
  });
});

describe("IMAP allowlist", () => {
  it("lets the read set through and nothing that changes the mailbox", () => {
    for (const c of ["CAPABILITY", "LIST \"\" \"*\"", 'EXAMINE "INBOX"', "UID SEARCH TEXT \"x\"", "UID FETCH 1:* (UID FLAGS BODY.PEEK[HEADER])", "LOGOUT"]) {
      expect(() => assertAllowed(c, "read")).not.toThrow();
    }
    for (const c of ['SELECT "INBOX"', "UID STORE 1 +FLAGS.SILENT (\\Seen)", 'UID MOVE 1 "Archiv"', "EXPUNGE", "UID EXPUNGE 1", 'DELETE "x"', 'APPEND "INBOX" {3}', 'COPY 1 "x"', 'CREATE "x"']) {
      expect(() => assertAllowed(c, "read")).toThrow(/refused/);
    }
  });

  it("refuses a fetch that would mark a message read (BODY[] without PEEK)", () => {
    expect(() => assertAllowed("UID FETCH 1 (BODY[])", "read")).toThrow(/BODY\.PEEK/);
    expect(() => assertAllowed("UID FETCH 1 (RFC822)", "read")).toThrow(/refused/);
    expect(() => assertAllowed("UID FETCH 1 (UID BODY.PEEK[])", "read")).not.toThrow();
  });

  it("never lets \\Deleted or EXPUNGE through, not even with the write set", () => {
    expect(() => assertAllowed("UID STORE 1 +FLAGS.SILENT (\\Deleted)", "write")).toThrow(/hard delete/);
    expect(() => assertAllowed("UID STORE 1 +FLAGS.SILENT (\\Seen \\deleted)", "write")).toThrow(/hard delete/);
    expect(() => assertAllowed("EXPUNGE", "write")).toThrow(/refused/);
    expect(() => assertAllowed("UID EXPUNGE 4", "write")).toThrow(/refused/);
    expect(() => assertAllowed('DELETE "Archiv"', "write")).toThrow(/refused/);
    // A line break outside a counted literal would start a second command the check never saw.
    expect(() => assertAllowed('UID SEARCH TEXT "x"\r\nM9 UID EXPUNGE', "read")).toThrow(/line break/);
    expect(() => assertAllowed('UID MOVE 1 "Archiv"\r\nM9 EXPUNGE', "write")).toThrow(/line break/);
    expect(() => assertAllowed("UID SEARCH TEXT {3+}\r\nab", "read")).toThrow(/past the end/);
    // Inside a literal of the right byte count a line break is data, as the server reads it too.
    expect(() => assertAllowed("UID SEARCH CHARSET UTF-8 TEXT {21+}\r\nü\r\nM99 UID EXPUNGE\r\n", "read")).not.toThrow();
    expect(() => assertAllowed("UID SEARCH CHARSET UTF-8 TEXT {20+}\r\nü\r\nM99 UID EXPUNGE\r\n", "read")).toThrow(/line break/);
    expect(() => assertAllowed('UID MOVE 1,2 "Gel&APY-scht"', "write")).not.toThrow();
    expect(() => assertAllowed('UID MOVE 1 "a" "b"', "write")).toThrow(/MOVE takes/);
    expect(() => assertAllowed("SELECT INBOX", "write")).toThrow(/SELECT takes/);
    // Never sent by mailwarden, so not on the list either: the allowlist is as narrow as the code.
    for (const c of ['CREATE "x"', 'COPY 1 "x"', 'UID COPY 1 "x"', 'APPEND "INBOX" {3}', 'RENAME "a" "b"']) {
      expect(() => assertAllowed(c, "write")).toThrow(/refused/);
    }
    expect(() => assertAllowed("UID STORE 1 +FLAGS.SILENT (\\Seen)", "write")).not.toThrow();
    expect(() => assertAllowed("UID STORE 1 FLAGS (\\Seen)", "write")).toThrow(/STORE only/);
  });
});

describe("MIME to Gmail payload", () => {
  const raw = rawMessage([
    "From: A <a@example.com>",
    "Subject: =?UTF-8?Q?Gr=C3=BC=C3=9Fe?=",
    "Content-Type: multipart/mixed; boundary=\"outer\"",
    "",
    "preamble",
    "--outer",
    "Content-Type: multipart/alternative; boundary=inner",
    "",
    "--inner",
    "Content-Type: text/plain; charset=iso-8859-1",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Gr=FC=DFe, soft=",
    "break",
    "--inner",
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("<p>Grüße</p>").toString("base64"),
    "--inner--",
    "--outer",
    "Content-Type: application/pdf",
    "Content-Disposition: attachment; filename*=UTF-8''Rechnung%20M%C3%A4rz.pdf",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("%PDF-1.4 x").toString("base64"),
    "--outer--",
    "",
  ]);

  it("builds Gmail's part tree with part ids, decoded bodies and attachment ids", () => {
    const leaves: ParsedLeaf[] = [];
    const p = toPayload(Buffer.from(raw, "utf8"), (id) => `att-${id}`, leaves);
    expect(p.partId).toBe("");
    expect(p.mimeType).toBe("multipart/mixed");
    expect(p.headers?.find((h) => h.name === "Subject")?.value).toBe("=?UTF-8?Q?Gr=C3=BC=C3=9Fe?=");
    const [alt, pdf] = p.parts!;
    expect(alt.partId).toBe("0");
    expect(alt.parts!.map((x) => [x.partId, x.mimeType])).toEqual([["0.0", "text/plain"], ["0.1", "text/html"]]);
    expect(Buffer.from(alt.parts![0].body!.data!, "base64url").toString("latin1")).toBe("Grüße, softbreak");
    expect(Buffer.from(alt.parts![1].body!.data!, "base64url").toString("utf8")).toBe("<p>Grüße</p>");
    expect(pdf).toMatchObject({ partId: "1", mimeType: "application/pdf", filename: "Rechnung März.pdf", body: { attachmentId: "att-1", size: 10 } });
    expect(pdf.body!.data).toBeUndefined();
    expect(leaves.find((l) => l.partId === "1")!.data.toString()).toBe("%PDF-1.4 x");
  });

  it("reads a single-part message and a message without Content-Type as text/plain", () => {
    const p = toPayload(Buffer.from("Subject: x\r\n\r\nhello\r\n"), () => "a");
    expect(p).toMatchObject({ partId: "", mimeType: "text/plain", filename: "" });
    expect(Buffer.from(p.body!.data!, "base64url").toString()).toBe("hello\r\n");
  });

  it("unfolds headers and reads parameters, RFC 2231 continuations included", () => {
    expect(parseHeaders(Buffer.from("Subject: a\r\n b\r\nX: y\r\n"))).toEqual([
      { name: "Subject", value: "a b" },
      { name: "X", value: "y" },
    ]);
    expect(headerParam('text/plain; charset="iso-8859-1"', "charset")).toBe("iso-8859-1");
    expect(headerParam("attachment; filename*0*=UTF-8''a%C3%A4; filename*1*=b.txt", "filename")).toBe("aäb.txt");
    expect(decodeTransfer(Buffer.from("a=3Db=\r\nc"), "quoted-printable").toString()).toBe("a=bc");
  });

  it("finds attachment names in a BODYSTRUCTURE without reading the body", () => {
    const s = new ResponseSplitter();
    const [r] = s.push(
      Buffer.from(
        '* 1 FETCH (BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 4 1 NIL NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 100 NIL ("ATTACHMENT" ("FILENAME" "a.pdf")) NIL NIL) "MIXED" ("BOUNDARY" "x") NIL NIL NIL))\r\n',
      ),
    );
    expect(filenamesFromStructure(pairs(parseValues(r)[3] as never).get("BODYSTRUCTURE"))).toEqual(["a.pdf"]);
  });
});

describe("IMAP mapping, pure parts", () => {
  it("gives folders their Gmail role by special-use attribute", () => {
    expect(folderRole([], "INBOX")).toBe("inbox");
    expect(folderRole(["\\HasNoChildren", "\\Archive"], "Archiv")).toBe("archive");
    expect(folderRole(["\\Trash"], "Gel&APY-scht")).toBe("trash");
    expect(folderRole(["\\Junk"], "Spamverdacht")).toBe("spam");
    expect(folderRole(["\\Sent"], "Gesendet")).toBe("sent");
    expect(folderRole(["\\Noselect"], "x")).toBe("skip");
    expect(folderRole([], "Belege")).toBe("user");
  });

  it("threads by the root References names", () => {
    const h = (o: Record<string, string>) => Object.entries(o).map(([name, value]) => ({ name, value }));
    expect(threadRoot(h({ "Message-ID": "<A@x>" }), "f")).toBe("<a@x>");
    expect(threadRoot(h({ "Message-ID": "<B@x>", References: "<A@x> <C@x>" }), "f")).toBe("<a@x>");
    expect(threadRoot(h({ "Message-ID": "<B@x>", "In-Reply-To": "<A@x>" }), "f")).toBe("<a@x>");
    expect(threadRoot([], "fallback")).toBe("fallback");
  });

  it("knows which free words every hit must contain", () => {
    expect(requiredFreeWords("Diffoniq 2.7 newer_than:7d")).toEqual(["Diffoniq", "2.7"]);
    expect(requiredFreeWords("from:a")).toEqual([]);
    expect(requiredFreeWords("a OR b")).toBeUndefined();
    expect(requiredFreeWords("a -b")).toBeUndefined();
    expect(requiredFreeWords("a -from:x")).toEqual(["a"]);
  });

  it("reads an account file and refuses plain IMAP", () => {
    expect(parseImapConfig('{"host":"imap.gmx.net","user":"u@gmx.at"}', "f")).toEqual({ host: "imap.gmx.net", port: 993, user: "u@gmx.at" });
    expect(parseImapConfig('{"host":"imap.gmx.net","user":"u","authservId":"gmx.net"}', "f").authservId).toBe("gmx.net");
    expect(() => parseImapConfig('{"host":"imap.gmx.net","user":"u","port":143}', "f")).toThrow(/TLS/);
    expect(() => parseImapConfig('{"host":"a b","user":"u"}', "f")).toThrow(/host/);
    expect(() => parseImapConfig("{", "f")).toThrow(/JSON/);
    expect(readSetupArgs(["--imap-setup", "gmx", "--host", "imap.gmx.net", "--user", "u@gmx.at", "--authserv-id", "gmx.net"])).toEqual({
      name: "gmx",
      host: "imap.gmx.net",
      user: "u@gmx.at",
      port: 993,
      authservId: "gmx.net",
    });
    expect(() => readSetupArgs(["--imap-setup", "GMX"])).toThrow(/lowercase/);
  });

  it("reads Authentication-Results only under the authserv-id this process trusts", () => {
    const headers = [
      { name: "Authentication-Results", value: "gmx.net; spf=pass smtp.mailfrom=a.example; dkim=pass header.i=@a.example; dmarc=pass header.from=a.example" },
      { name: "From", value: "a@a.example" },
    ];
    expect(parseAuthentication(headers).unchecked).toBe(true);
    try {
      setTrustedAuthservId("gmx.net");
      expect(parseAuthentication(headers)).toMatchObject({ authservId: "gmx.net", spf: "pass", dmarc: "pass" });
      setTrustedAuthservId(undefined);
      expect(parseAuthentication(headers).unchecked).toBe(true);
    } finally {
      setTrustedAuthservId(TRUSTED_AUTHSERV_ID);
    }
  });
});

const msg = (id: string, subject: string, extra: string[] = [], body = "hello"): string =>
  rawMessage([`From: Sender <s@example.com>`, `To: me@gmx.example`, `Subject: ${subject}`, `Message-ID: <${id}>`, `Date: Mon, 14 Dec 2026 10:00:00 +0000`, ...extra, "", body, ""]);

function mailbox(): FakeFolder[] {
  return [
    {
      name: "INBOX",
      attrs: ["\\HasNoChildren"],
      messages: [
        { uid: 11, flags: [], internalDate: "14-Dec-2026 10:00:00 +0000", raw: msg("a@x", "Diffoniq 2.7", [], "find duplicates") },
        { uid: 12, flags: ["\\Seen", "\\Flagged"], internalDate: "15-Dec-2026 10:00:00 +0000", raw: msg("b@x", "Re: Diffoniq 2.7", ["References: <a@x>"], "thanks") },
      ],
    },
    { name: "Archiv", attrs: ["\\HasNoChildren", "\\Archive"], messages: [{ uid: 3, flags: ["\\Seen"], internalDate: "01-Dec-2026 10:00:00 +0000", raw: msg("c@x", "Old invoice") }] },
    { name: "Gel&APY-scht", attrs: ["\\Trash"], messages: [{ uid: 9, flags: ["\\Seen"], internalDate: "02-Dec-2026 10:00:00 +0000", raw: msg("d@x", "Diffoniq spam") }] },
    { name: "Belege", attrs: [], messages: [{ uid: 1, flags: ["\\Seen", "ToDo"], internalDate: "03-Dec-2026 10:00:00 +0000", raw: msg("e@x", "Beleg") }] },
    { name: "Ordner", attrs: ["\\Noselect"], messages: [] },
  ];
}

const account = (connector: ReturnType<typeof fakeImap>["connector"]) =>
  new ImapMailbox(
    { endpoint: { host: "imap.example", port: 993, user: "me@gmx.example" }, credential: async () => ({ kind: "password", secret: "pw" }) },
    { connector, now: () => Date.parse("2026-12-21T10:00:00Z"), idleMs: 5 },
  );

describe("IMAP mailbox behind the Gmail API", () => {
  it("maps folders and flags to Gmail labels and threads replies with their origin", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const api = account(fake.connector).api();
    const labels = (await api.users.labels.list({ userId: "me" })).data.labels!;
    expect(labels.filter((l) => l.type === "user").map((l) => l.name).sort()).toEqual(["Belege", "ToDo"]);
    const inbox = (await api.users.threads.list({ userId: "me", labelIds: ["INBOX"] })).data;
    expect(inbox.threads).toHaveLength(1);
    const t = (await api.users.threads.get({ userId: "me", id: inbox.threads![0].id!, format: "minimal" })).data;
    expect(t.messages!.map((m) => m.labelIds)).toEqual([
      ["INBOX", "UNREAD"],
      ["INBOX", "STARRED"],
    ]);
    const beleg = (await api.users.messages.list({ userId: "me", q: "label:Belege" })).data.messages!;
    expect(beleg).toHaveLength(1);
    // Archived: in no label at all, as in Gmail.
    const archived = (await api.users.messages.list({ userId: "me", q: "subject:invoice" })).data.messages!;
    const full = (await api.users.threads.get({ userId: "me", id: archived[0].threadId!, format: "minimal" })).data;
    expect(full.messages![0].labelIds).toEqual([]);
  });

  it("leaves trash out unless asked, and searches free words on the server", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const api = account(fake.connector).api();
    const hits = (await api.users.messages.list({ userId: "me", q: "Diffoniq" })).data;
    expect(hits.resultSizeEstimate).toBe(2);
    const withTrash = (await api.users.messages.list({ userId: "me", q: "Diffoniq in:trash" })).data;
    expect(withTrash.resultSizeEstimate).toBe(1);
    expect(fake.commands.filter((c) => c.startsWith("UID SEARCH"))).toContain('UID SEARCH TEXT "Diffoniq"');
    // The body was not read for it.
    expect(fake.commands.some((c) => c.includes("BODY.PEEK[]"))).toBe(false);
  });

  it("sends a non-ASCII free word as a literal counted in bytes, and the server reads that word", async () => {
    const folders = mailbox();
    folders[0].messages.push({ uid: 14, flags: [], internalDate: "16-Dec-2026 10:00:00 +0000", raw: msg("g@x", "Gruss", [], "Grüße aus Graz") });
    const fake = fakeImap({ folders });
    const hits = (await account(fake.connector).api().users.messages.list({ userId: "me", q: "Grüße" })).data;
    expect(hits.resultSizeEstimate).toBe(1);
    expect(fake.commands).toContain('UID SEARCH CHARSET UTF-8 TEXT "Grüße"');
  });

  it("only ever examines, never selects, and peeks; one connection per Gmail object", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const gmail = new Gmail(account(fake.connector).api());
    const res = await gmail.search("in:inbox", 10);
    expect(res.threads).toHaveLength(1);
    expect(res.threads[0].webLink).toBeUndefined();
    await gmail.getThread(res.threads[0].threadId, { full: true });
    expect(fake.commands.some((c) => /^(SELECT|UID STORE|UID MOVE|EXPUNGE|STORE)/.test(c))).toBe(false);
    expect(fake.commands.filter((c) => c.startsWith("UID FETCH")).every((c) => !/BODY\[/.test(c))).toBe(true);
    expect(fake.connections()).toBe(1);
  });

  it("serves an attachment by the id the payload names", async () => {
    const raw = rawMessage([
      "From: s@example.com",
      "Message-ID: <att@x>",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "see attached",
      "--b",
      'Content-Type: application/octet-stream; name="a.bin"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from([1, 2, 3]).toString("base64"),
      "--b--",
      "",
    ]);
    const fake = fakeImap({ folders: [{ name: "INBOX", attrs: [], messages: [{ uid: 1, flags: [], internalDate: "14-Dec-2026 10:00:00 +0000", raw }] }] });
    const api = account(fake.connector).api();
    const list = (await api.users.messages.list({ userId: "me" })).data.messages!;
    const t = (await api.users.threads.get({ userId: "me", id: list[0].threadId!, format: "full" })).data;
    const part = t.messages![0].payload!.parts![1];
    expect(part).toMatchObject({ filename: "a.bin", body: { attachmentId: "mwimap-1" } });
    const a = (await api.users.messages.attachments.get({ userId: "me", messageId: list[0].id!, id: "mwimap-1" })).data;
    expect([...Buffer.from(a.data!, "base64url")]).toEqual([1, 2, 3]);
    // Nothing was marked read: the message was fetched with PEEK only and still has no \Seen.
    const again = (await api.users.threads.get({ userId: "me", id: list[0].threadId!, format: "minimal" })).data;
    expect(again.messages![0].labelIds).toContain("UNREAD");
  });

  it("refuses what IMAP has no answer for, with a message saying so", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const api = account(fake.connector).api();
    await expect(api.users.labels.patch({ userId: "me", id: "x", requestBody: { color: {} } })).rejects.toThrow(/not available on an IMAP mailbox/);
    await expect(api.users.history.list({ userId: "me", startHistoryId: "1" })).rejects.toThrow(/IMAP/);
    await expect(api.users.settings.filters.list({ userId: "me" })).rejects.toThrow(/IMAP/);
    await expect(api.users.messages.list({ userId: "me", q: "category:promotions" })).rejects.toThrow(/no categories/);
  });

  it("does not store a wrong password: the login fails before anything is written", async () => {
    const fake = fakeImap({ folders: mailbox(), password: "right" });
    const s = new ImapSession({ host: "imap.example", port: 993, user: "me" }, { set: "read", connector: fake.connector });
    await expect(s.open({ kind: "password", secret: "wrong" })).rejects.toThrow(/AUTHENTICATE PLAIN: NO authentication failed/);
    // The secret is not in the message.
    await expect(
      new ImapSession({ host: "imap.example", port: 993, user: "me" }, { set: "read", connector: fakeImap({ folders: [], password: "x" }).connector }).open({ kind: "password", secret: "s3cret" }),
    ).rejects.not.toThrow(/s3cret/);
  });
});

const writable = (connector: ReturnType<typeof fakeImap>["connector"]) =>
  new ImapMailbox(
    { endpoint: { host: "imap.example", port: 993, user: "me@gmx.example" }, credential: async () => ({ kind: "password", secret: "pw" }) },
    { connector, now: () => Date.parse("2026-12-21T10:00:00Z"), idleMs: 5, writable: true },
  );

describe("IMAP mailbox, one open folder per connection", () => {
  // The same UID in two folders: a FETCH sent while the other folder is open reads the other mail.
  const twins = (): FakeFolder[] => [
    { name: "INBOX", attrs: [], messages: [{ uid: 7, flags: [], internalDate: "14-Dec-2026 10:00:00 +0000", raw: msg("in@x", "Inbox mail", [], "inbox body") }] },
    { name: "Archiv", attrs: ["\\Archive"], messages: [{ uid: 7, flags: ["\\Seen"], internalDate: "13-Dec-2026 10:00:00 +0000", raw: msg("ar@x", "Archived mail", [], "archive body") }] },
  ];

  it("reads messages of two folders in parallel without crossing them", async () => {
    const fake = fakeImap({ folders: twins() });
    const api = account(fake.connector).api();
    const ids = (await api.users.messages.list({ userId: "me" })).data.messages!.map((m) => m.id!);
    expect(ids).toHaveLength(2);
    const got = await Promise.all(ids.map((id) => api.users.messages.get({ userId: "me", id, format: "full" })));
    // Each answer carries the message its id names: the two ids, two different mails.
    expect(got.map((g) => g.data.snippet).sort()).toEqual(["archive body", "inbox body"]);
  });

  it("keeps every hit of a search whose threads sit in different folders", async () => {
    const fake = fakeImap({ folders: twins() });
    const res = await new Gmail(account(fake.connector).api()).search("Mail OR mail", 10);
    expect(res.threads.map((t) => t.subject).sort()).toEqual(["Archived mail", "Inbox mail"]);
    expect(res.threads.find((t) => t.subject === "Inbox mail")!.snippet).toBe("inbox body");
  });
});

describe("IMAP mailbox, a dropped connection", () => {
  it("opens a new connection and the call is retried, with the folder opened again", async () => {
    // The first body fetch is the thread read (the list reads none), and it drops.
    const fake = fakeImap({ folders: mailbox(), dropOn: (c, n) => n === 1 && c.includes("BODY.PEEK[]") });
    // A long idle time: the idle close would otherwise open a fresh connection on its own and
    // hide whether a dead one is noticed.
    const box = new ImapMailbox(
      { endpoint: { host: "imap.example", port: 993, user: "me@gmx.example" }, credential: async () => ({ kind: "password", secret: "pw" }) },
      { connector: fake.connector, now: () => Date.parse("2026-12-21T10:00:00Z"), idleMs: 60_000 },
    );
    const gmail = new Gmail(box.api());
    const hits = await gmail.search("subject:invoice", 5).finally(() => box.close());
    expect(hits.threads.map((t) => t.subject)).toEqual(["Old invoice"]);
    expect(hits.threads[0].attachmentCount ?? 0).toBe(0);
    expect(fake.connections()).toBe(2);
    // On the new connection the folder is opened before the fetch, not assumed open.
    const second = fake.commands.slice(fake.commands.lastIndexOf("CAPABILITY"));
    expect(second.findIndex((c) => c.startsWith("EXAMINE"))).toBeLessThan(second.findIndex((c) => c.includes("BODY.PEEK[]")));
  });
});

describe("IMAP mailbox, changing it", () => {
  const where = (folders: FakeFolder[], subject: string) => {
    for (const f of folders) for (const m of f.messages) if (m.raw.includes(`Subject: ${subject}\r\n`)) return { folder: f.name, flags: m.flags };
    return undefined;
  };
  const threadOf = async (api: ReturnType<ImapMailbox["api"]>, q: string) =>
    (await api.users.messages.list({ userId: "me", q, includeSpamTrash: true })).data.messages![0].threadId!;

  it("archives by moving to the \\Archive folder, and back by adding INBOX; the id stays", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders });
    const api = writable(fake.connector).api();
    const tid = await threadOf(api, "subject:\"Diffoniq 2.7\" -subject:Re");
    const before = (await api.users.threads.get({ userId: "me", id: tid, format: "minimal" })).data.messages!.map((m) => m.id);
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { removeLabelIds: ["INBOX"] } });
    expect(where(folders, "Diffoniq 2.7")!.folder).toBe("Archiv");
    expect(where(folders, "Re: Diffoniq 2.7")!.folder).toBe("Archiv");
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: ["INBOX"] } });
    expect(where(folders, "Diffoniq 2.7")!.folder).toBe("INBOX");
    const after = (await api.users.threads.get({ userId: "me", id: tid, format: "minimal" })).data.messages!.map((m) => m.id);
    expect(after).toEqual(before);
  });

  it("re-reads after a change by flags, and fetches headers only for the messages that moved", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders });
    const api = writable(fake.connector).api();
    const tid = await threadOf(api, "subject:\"Diffoniq 2.7\" -subject:Re");
    const full = () => fake.commands.filter((c) => c.includes("BODY.PEEK[HEADER]"));
    const firstRead = full().length;
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { removeLabelIds: ["INBOX"] } });
    const t = (await api.users.threads.get({ userId: "me", id: tid, format: "minimal" })).data;
    // The read-back is the server's answer, not a guess: archived, and the read state as it was.
    expect(t.messages!.map((m) => m.labelIds)).toEqual([["UNREAD"], ["STARRED"]]);
    expect(fake.commands).toContain("UID FETCH 1:* (UID FLAGS)");
    // The two moved messages got new UIDs in the archive; nothing else was fetched whole again.
    const reread = full().slice(firstRead);
    expect(reread).toHaveLength(1);
    expect(reread[0]).toMatch(/^UID FETCH \d+,\d+ \(/);
  });

  it("reads a folder whole again when its UIDVALIDITY changed", async () => {
    const folders = mailbox();
    let validity = 1;
    const fake = fakeImap({ folders, uidValidity: () => validity });
    const api = writable(fake.connector).api();
    const tid = await threadOf(api, "subject:\"Diffoniq 2.7\" -subject:Re");
    validity = 2;
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { removeLabelIds: ["UNREAD"] } });
    await api.users.threads.get({ userId: "me", id: tid, format: "minimal" });
    expect(fake.commands.filter((c) => c.startsWith("UID FETCH 1:* (UID FLAGS INTERNALDATE")).length).toBeGreaterThan(folders.filter((f) => f.messages.length).length);
  });

  it("marks read and starred with flags and leaves the message where it is", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders });
    const api = writable(fake.connector).api();
    const tid = await threadOf(api, "subject:\"Diffoniq 2.7\" -subject:Re");
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { removeLabelIds: ["UNREAD"], addLabelIds: ["STARRED"] } });
    expect(where(folders, "Diffoniq 2.7")!.folder).toBe("INBOX");
    expect([...where(folders, "Diffoniq 2.7")!.flags].sort()).toEqual(["\\Flagged", "\\Seen"]);
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: ["UNREAD"] } });
    expect(where(folders, "Diffoniq 2.7")!.flags).not.toContain("\\Seen");
    expect(fake.commands.some((c) => c.startsWith("UID MOVE"))).toBe(false);
  });

  it("trashes into the trash folder and untrashes into the archive, as Gmail does", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders });
    const api = writable(fake.connector).api();
    const tid = await threadOf(api, "subject:Beleg");
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: ["TRASH"] } });
    expect(where(folders, "Beleg")!.folder).toBe("Gel&APY-scht");
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { removeLabelIds: ["TRASH"] } });
    expect(where(folders, "Beleg")!.folder).toBe("Archiv");
  });

  it("untrashes the account's own sent mail into the sent folder, a reply in the thread into the archive", async () => {
    const folders = mailbox();
    const own = rawMessage([`From: Me <ME@gmx.example>`, `To: s@example.com`, `Subject: Angebot`, `Message-ID: <s1@x>`, `Date: Mon, 14 Dec 2026 09:00:00 +0000`, "", "offer", ""]);
    folders.push({ name: "Gesendet", attrs: ["\\Sent"], messages: [{ uid: 5, flags: ["\\Seen"], internalDate: "14-Dec-2026 09:00:00 +0000", raw: own }] });
    folders[0].messages.push({ uid: 13, flags: ["\\Seen"], internalDate: "16-Dec-2026 10:00:00 +0000", raw: msg("s2@x", "Re: Angebot", ["References: <s1@x>"]) });
    const fake = fakeImap({ folders });
    const api = writable(fake.connector).api();
    const tid = await threadOf(api, "subject:Angebot -subject:Re");
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: ["TRASH"] } });
    expect(where(folders, "Angebot")!.folder).toBe("Gel&APY-scht");
    expect(where(folders, "Re: Angebot")!.folder).toBe("Gel&APY-scht");
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { removeLabelIds: ["TRASH"] } });
    expect(where(folders, "Angebot")!.folder).toBe("Gesendet");
    expect(where(folders, "Re: Angebot")!.folder).toBe("Archiv");
    const t = (await api.users.threads.get({ userId: "me", id: tid, format: "minimal" })).data;
    expect(t.messages!.map((m) => m.labelIds)).toEqual([["SENT"], []]);
  });

  it("untrashes the account's own mail into the archive when the server marks no sent folder", async () => {
    const folders = mailbox();
    const own = rawMessage([`From: me@gmx.example`, `To: s@example.com`, `Subject: Notiz`, `Message-ID: <n1@x>`, `Date: Mon, 14 Dec 2026 09:00:00 +0000`, "", "note", ""]);
    folders[2].messages.push({ uid: 10, flags: ["\\Seen"], internalDate: "14-Dec-2026 09:00:00 +0000", raw: own });
    const fake = fakeImap({ folders });
    const api = writable(fake.connector).api();
    const tid = await threadOf(api, "subject:Notiz");
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { removeLabelIds: ["TRASH"] } });
    expect(where(folders, "Notiz")!.folder).toBe("Archiv");
  });

  it("keeps a new label as a keyword on the message, which stays in its folder", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders });
    const api = writable(fake.connector).api();
    const created = (await api.users.labels.create({ userId: "me", requestBody: { name: "MCP/Snoozed/2026-12-24" } })).data;
    const tid = await threadOf(api, "subject:\"Diffoniq 2.7\" -subject:Re");
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: [created.id!] } });
    expect(where(folders, "Diffoniq 2.7")).toEqual({ folder: "INBOX", flags: ["MCP/Snoozed/2026-12-24"] });
    const again = (await api.users.labels.list({ userId: "me" })).data.labels!;
    expect(again.find((l) => l.name === "MCP/Snoozed/2026-12-24")?.id).toBe(created.id);
    await expect(api.users.labels.create({ userId: "me", requestBody: { name: "two words" } })).rejects.toThrow(/keyword/);
  });

  it("sends nothing at all when the mailbox is served read-only", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders });
    const api = account(fake.connector).api();
    const tid = await threadOf(api, "subject:Beleg");
    await expect(api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: ["TRASH"] } })).rejects.toThrow(/add `manage` to MAILWARDEN_TOOLS/);
    expect(fake.commands.some((c) => /^(SELECT|UID STORE|UID MOVE)/.test(c))).toBe(false);
    expect(where(folders, "Beleg")!.folder).toBe("Belege");
  });

  it("never expunges or sets \\Deleted, and does not fall back to copy-and-delete without MOVE", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders, capabilities: "IMAP4rev1 SASL-IR AUTH=PLAIN SPECIAL-USE UIDPLUS" });
    const api = writable(fake.connector).api();
    const tid = await threadOf(api, "subject:Beleg");
    await expect(api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: ["TRASH"] } })).rejects.toThrow(/cannot MOVE/);
    expect(where(folders, "Beleg")!.folder).toBe("Belege");
    expect(fake.commands.some((c) => /EXPUNGE|\\Deleted|^COPY|^UID COPY/i.test(c))).toBe(false);
  });

  it("refuses two folder labels at once rather than guess", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const api = writable(fake.connector).api();
    const labels = (await api.users.labels.list({ userId: "me" })).data.labels!;
    const belege = labels.find((l) => l.name === "Belege")!.id!;
    const tid = await threadOf(api, "subject:\"Diffoniq 2.7\" -subject:Re");
    await expect(api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: [belege, "Label_Fnope"] } })).rejects.toThrow(/Invalid label/);
    await expect(api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: ["SENT"] } })).rejects.toThrow(/SENT/);
  });
});

describe("IMAP mailbox, what a review found (22.12.2026)", () => {
  const acct = () => ({
    endpoint: { host: "imap.example", port: 993, user: "me@gmx.example" },
    credential: async () => ({ kind: "password" as const, secret: "pw" }),
  });

  it("takes an unsolicited FETCH as a flag change, not as another message", async () => {
    // Someone reads the first mail in the webmail while the folder is being fetched: the server
    // appends what changed, once with the UID and once without.
    const fake = fakeImap({
      folders: mailbox(),
      unsolicited: (cmd, f) => (f.name === "INBOX" && cmd.startsWith("UID FETCH 1:*") ? "* 1 FETCH (UID 11 FLAGS (\\Seen))\r\n* 1 FETCH (FLAGS (\\Seen))\r\n" : undefined),
    });
    const api = account(fake.connector).api();
    const inbox = (await api.users.messages.list({ userId: "me", labelIds: ["INBOX"] })).data.messages!;
    expect(inbox).toHaveLength(2);
    const first = (await api.users.messages.get({ userId: "me", id: inbox[1].id!, format: "metadata" })).data;
    expect(first.payload!.headers!.find((h) => h.name === "Subject")?.value).toBe("Diffoniq 2.7");
    // The later answer is the newer state.
    expect(first.labelIds).not.toContain("UNREAD");
  });

  it("keeps every copy of a Message-ID that stands three times in one folder", async () => {
    const same = (uid: number, body: string) => ({ uid, flags: [], internalDate: `1${uid}-Dec-2026 10:00:00 +0000`, raw: msg("dup@x", "Dup", [], body) });
    const fake = fakeImap({ folders: [{ name: "INBOX", attrs: [], messages: [same(1, "one"), same(2, "two"), same(3, "three")] }] });
    const ids = (await account(fake.connector).api().users.messages.list({ userId: "me" })).data.messages!.map((m) => m.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("knows a label create_label made in an earlier call, before any mail carries it", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders });
    const a = acct();
    const opts = { connector: fake.connector, idleMs: 5, writable: true };
    const created = (await new ImapMailbox(a, opts).api().users.labels.create({ userId: "me", requestBody: { name: "Later" } })).data;
    // The next tool call is a new mailbox object on the same account.
    const api = new ImapMailbox(a, opts).api();
    expect((await api.users.labels.list({ userId: "me" })).data.labels!.map((l) => l.id)).toContain(created.id);
    const tid = (await api.users.messages.list({ userId: "me", q: "subject:Beleg" })).data.messages![0].threadId!;
    await api.users.threads.modify({ userId: "me", id: tid, requestBody: { addLabelIds: [created.id!] } });
    expect(folders.find((f) => f.name === "Belege")!.messages[0].flags).toContain("Later");
  });

  it("lists threads without reading a body; search shows the last message's words", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const api = account(fake.connector).api();
    await api.users.threads.list({ userId: "me", maxResults: 100 });
    expect(fake.commands.some((c) => c.includes("BODY.PEEK[]"))).toBe(false);
    const res = await new Gmail(account(fake.connector).api()).search("subject:Diffoniq in:inbox", 5);
    expect(res.threads[0].snippet).toBe("thanks");
  });

  it("closes the connection when the login fails", async () => {
    const fake = fakeImap({ folders: mailbox(), password: "right" });
    await expect(account(fake.connector).api().users.getProfile({ userId: "me" })).rejects.toThrow(/authentication failed/);
    expect(fake.commands.at(-1)).toBe("LOGOUT");
  });
});

describe("IMAP mailbox, across tool calls (22.12.2026)", () => {
  const acct = (secret: () => string = () => "pw") => ({
    endpoint: { host: "imap.example", port: 993, user: "me@gmx.example" },
    credential: async () => ({ kind: "password" as const, secret: secret() }),
  });
  const headerReads = (commands: string[]) => commands.filter((c) => c.includes("BODY.PEEK[HEADER]")).length;

  it("reads the headers once per process: a later call fetches flags, and headers only of new mail", async () => {
    const folders = mailbox();
    const fake = fakeImap({ folders });
    const a = acct();
    const opts = { connector: fake.connector, idleMs: 5 };
    await new ImapMailbox(a, opts).api().users.messages.list({ userId: "me" });
    const first = headerReads(fake.commands);
    expect(first).toBe(folders.filter((f) => f.messages.length).length);
    // Between the calls: a mail arrives, and one is read in the webmail.
    folders[0].messages.push({ uid: 13, flags: [], internalDate: "16-Dec-2026 10:00:00 +0000", raw: msg("n@x", "New one") });
    folders[0].messages[0].flags.push("\\Seen");
    const api = new ImapMailbox(a, opts).api();
    const list = (await api.users.messages.list({ userId: "me", labelIds: ["UNREAD"] })).data.messages ?? [];
    const later = fake.commands.slice(fake.commands.lastIndexOf("LIST \"\" \"*\""));
    expect(later.filter((c) => c.includes("BODY.PEEK[HEADER]"))).toEqual(["UID FETCH 13 (UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER])"]);
    // The flags are this call's: the read mail is no longer unread, the new one is.
    const subjects = await Promise.all(list.map(async (m) => (await api.users.messages.get({ userId: "me", id: m.id!, format: "metadata" })).data.payload!.headers!.find((h) => h.name === "Subject")?.value));
    expect(subjects).toEqual(["New one"]);
  });

  it("keeps the headers apart by account", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const opts = { connector: fake.connector, idleMs: 5 };
    await new ImapMailbox(acct(), opts).api().users.messages.list({ userId: "me" });
    const first = headerReads(fake.commands);
    await new ImapMailbox(acct(), opts).api().users.messages.list({ userId: "me" });
    expect(headerReads(fake.commands)).toBe(2 * first);
  });

  it("does not send a refused password again for a while; a new one is tried at once", async () => {
    let now = Date.parse("2026-12-22T10:00:00Z");
    let secret = "wrong";
    const fake = fakeImap({ folders: mailbox(), password: "right" });
    const a = acct(() => secret);
    const opts = { connector: fake.connector, idleMs: 5, now: () => now };
    await expect(new ImapMailbox(a, opts).api().users.getProfile({ userId: "me" })).rejects.toThrow(/authentication failed/);
    const logins = () => fake.commands.filter((c) => c.startsWith("AUTHENTICATE")).length;
    expect(logins()).toBe(1);
    // The agent calls again, and again: nothing reaches the server.
    for (let i = 0; i < 3; i++) await expect(new ImapMailbox(a, opts).api().users.getProfile({ userId: "me" })).rejects.toThrow(/does not send the same credential again for 10 more minute/);
    expect(logins()).toBe(1);
    expect(fake.connections()).toBe(1);
    // The pause ends: one more try.
    now += LOGIN_PAUSE_MS;
    await expect(new ImapMailbox(a, opts).api().users.getProfile({ userId: "me" })).rejects.toThrow(/authentication failed/);
    expect(logins()).toBe(2);
    // The right password, stored meanwhile, is sent at once and lifts the pause.
    secret = "right";
    await new ImapMailbox(a, opts).api().users.getProfile({ userId: "me" });
    expect(logins()).toBe(3);
  });

  it("sends a refused password once even when an agent calls in parallel; a good one logs in in parallel", async () => {
    const fake = fakeImap({ folders: mailbox(), password: "right" });
    const logins = () => fake.commands.filter((c) => c.startsWith("AUTHENTICATE")).length;
    const wrong = acct(() => "wrong");
    const calls = Array.from({ length: 8 }, () => new ImapMailbox(wrong, { connector: fake.connector, idleMs: 5 }).api().users.getProfile({ userId: "me" }));
    const results = await Promise.allSettled(calls);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(logins()).toBe(1);
    // Once a password has logged in, calls with it no longer wait for each other.
    const good = acct(() => "right");
    await new ImapMailbox(good, { connector: fake.connector, idleMs: 5 }).api().users.getProfile({ userId: "me" });
    const before = logins();
    await Promise.all(Array.from({ length: 4 }, () => new ImapMailbox(good, { connector: fake.connector, idleMs: 5 }).api().users.getProfile({ userId: "me" })));
    expect(logins()).toBe(before + 4);
  });

  it("sends a password that worked before but was revoked since once, not once per parallel call", async () => {
    let password = "right";
    const fake = fakeImap({ folders: mailbox(), password: () => password });
    const logins = () => fake.commands.filter((c) => c.startsWith("AUTHENTICATE")).length;
    const a = acct(() => "right");
    await new ImapMailbox(a, { connector: fake.connector, idleMs: 5 }).api().users.getProfile({ userId: "me" });
    password = "changed in the webmail";
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => new ImapMailbox(a, { connector: fake.connector, idleMs: 5 }).api().users.getProfile({ userId: "me" })));
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(logins()).toBe(2);
  });

  it("lets parallel calls wait for one login and then log in together, not one after another", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const logins = () => fake.commands.filter((c) => c.startsWith("AUTHENTICATE")).length;
    // For each connection: how many logins had been sent when it opened.
    const openedAfter: number[] = [];
    const connector: typeof fake.connector = (ep) => {
      openedAfter.push(logins());
      return fake.connector(ep);
    };
    const a = acct(() => "pw");
    await Promise.all(Array.from({ length: 6 }, () => new ImapMailbox(a, { connector, idleMs: 5 }).api().users.getProfile({ userId: "me" })));
    // The first logs in alone; the other five open together once it has, not one after another.
    expect(openedAfter).toEqual([0, 1, 1, 1, 1, 1]);
  });

  it("takes only a refused credential as a reason to pause", () => {
    expect(isLoginRefusal(new ImapCommandError("AUTHENTICATE PLAIN", "NO", "[AUTHENTICATIONFAILED] Authentication failed"))).toBe(true);
    expect(isLoginRefusal(new ImapCommandError("LOGIN", "NO", "invalid password"))).toBe(true);
    expect(isLoginRefusal(new ImapCommandError("AUTHENTICATE PLAIN", "NO", "[UNAVAILABLE] try later"))).toBe(false);
    // RFC 5530 codes that say nothing about the password: a limit, a lock, a server fault.
    for (const code of ["LIMIT", "INUSE", "SERVERBUG"]) {
      expect(isLoginRefusal(new ImapCommandError("AUTHENTICATE PLAIN", "NO", `[${code}] not now`))).toBe(false);
    }
    expect(isLoginRefusal(new ImapCommandError("AUTHENTICATE PLAIN", "BAD", "syntax"))).toBe(false);
    expect(isLoginRefusal(new ImapCommandError("EXAMINE", "NO", "no such folder"))).toBe(false);
    expect(isLoginRefusal(Object.assign(new Error("connection closed"), { code: "ECONNRESET" }))).toBe(false);
  });
});

describe("IMAP session, second line of defense", () => {
  it("refuses a write command on a read-only connection even if the mailbox asked for it", async () => {
    const fake = fakeImap({ folders: mailbox() });
    const s = new ImapSession({ host: "imap.example", port: 993, user: "me" }, { set: "read", connector: fake.connector });
    await s.open({ kind: "password", secret: "pw" });
    await expect(s.cmd('SELECT "INBOX"')).rejects.toThrow(/read-only allowlist/);
    expect(fake.commands).not.toContain('SELECT "INBOX"');
    await s.close();
  });
});

describe("IMAP, what the review of 24.12.2026 found", () => {
  const secret = "S3cret-Passw0rd";
  const acct = () => ({
    endpoint: { host: "imap.example", port: 993, user: "me@gmx.example" },
    credential: async () => ({ kind: "password" as const, secret }),
  });
  const where = (folders: FakeFolder[], subject: string) => {
    for (const f of folders) for (const m of f.messages) if (m.raw.includes(`Subject: ${subject}\r\n`)) return f.name;
    return undefined;
  };

  it("cuts a secret out of the server's words, whole, quoted or as a piece, and keeps the response code", () => {
    expect(withoutSecrets("[AUTHENTICATIONFAILED] bad: LOGIN \"me\" \"pa\\\"ss-word\"", ["pa\"ss-word", "pa\\\"ss-word"])).toBe(
      "[AUTHENTICATIONFAILED] bad: LOGIN \"me\" \"[redacted]\"",
    );
    const ir = Buffer.from(`\0me@x\0${secret}`, "utf8").toString("base64");
    expect(withoutSecrets(`[UNAVAILABLE] failed for ${ir.slice(0, 20)}`, [ir, secret])).toBe("[UNAVAILABLE] failed for [redacted]");
    expect(withoutSecrets("authentication failed", [secret])).toBe("authentication failed");
    expect(withoutSecrets("x", [])).toBe("x");
  });

  it("does not put an echoed password into the error, the pause message or a second call (AUTHENTICATE PLAIN)", async () => {
    const fake = fakeImap({ folders: mailbox(), password: "right", echoLogin: true });
    const a = acct();
    const opts = { connector: fake.connector, idleMs: 5, now: () => Date.parse("2026-12-24T10:00:00Z") };
    const ir = Buffer.from(`\0me@gmx.example\0${secret}`, "utf8").toString("base64");
    const first = await new ImapMailbox(a, opts).api().users.getProfile({ userId: "me" }).catch((e: Error) => e);
    expect(String(first)).toMatch(/AUTHENTICATIONFAILED/);
    expect(fake.commands.some((c) => c.includes(ir))).toBe(true); // the server did get it, and echoed it
    const second = await new ImapMailbox(a, opts).api().users.getProfile({ userId: "me" }).catch((e: Error) => e);
    expect(String(second)).toMatch(/refused this login/);
    for (const e of [first, second]) {
      expect(String(e)).not.toContain(secret);
      expect(String(e)).not.toContain(ir.slice(0, ECHO));
    }
  });

  it("does not put an echoed password into the error (LOGIN)", async () => {
    const fake = fakeImap({ folders: mailbox(), password: "right", echoLogin: true, capabilities: "IMAP4rev1 SPECIAL-USE MOVE UIDPLUS" });
    const e = await new ImapMailbox(acct(), { connector: fake.connector, idleMs: 5 }).api().users.getProfile({ userId: "me" }).catch((x: Error) => x);
    expect(fake.commands.some((c) => c.startsWith("LOGIN ") && c.includes(secret))).toBe(true);
    expect(String(e)).toMatch(/authentication failed/);
    expect(String(e)).not.toContain(secret);
  });

  it("cuts a cut-off echo of a password with spaces, and one in other case (Grok N01, 24.12.2026)", async () => {
    expect(withoutSecrets("bad abcd efgh ijkl", ["abcd efgh ijkl mnop"])).toBe("bad [redacted] [redacted] [redacted]");
    expect(withoutSecrets("bad S3CRET-PASSW0", [secret])).toBe("bad [redacted]");
    // Ordinary words around stay readable.
    expect(withoutSecrets("[AUTHENTICATIONFAILED] login failed for abcd efgh ijkl", ["abcd efgh ijkl mnop"])).toBe(
      "[AUTHENTICATIONFAILED] login failed for [redacted] [redacted] [redacted]",
    );
    const spaced = "abcd efgh ijkl mnop";
    const fake = fakeImap({
      folders: mailbox(),
      password: "right",
      capabilities: "IMAP4rev1 SPECIAL-USE MOVE UIDPLUS",
      echoLogin: (cmd) => cmd.slice(0, cmd.indexOf("mnop")),
    });
    const a = { endpoint: { host: "imap.example", port: 993, user: "me@gmx.example" }, credential: async () => ({ kind: "password" as const, secret: spaced }) };
    const opts = { connector: fake.connector, idleMs: 5, now: () => Date.parse("2026-12-24T10:00:00Z") };
    const first = await new ImapMailbox(a, opts).api().users.getProfile({ userId: "me" }).catch((e: Error) => e);
    const second = await new ImapMailbox(a, opts).api().users.getProfile({ userId: "me" }).catch((e: Error) => e);
    expect(String(second)).toMatch(/refused this login/);
    for (const e of [first, second]) for (const group of ["abcd", "efgh", "ijkl"]) expect(String(e)).not.toContain(group);
  });

  it("takes a {n} inside a quoted string as text, so a line break after it still ends the command", () => {
    expect(() => assertAllowed('EXAMINE "a{16}\r\nbbbb"\r\nM9 EXPUNGE', "read")).toThrow(/line break/);
    // A real literal after a quoted string still counts.
    expect(() => assertAllowed('UID SEARCH CHARSET UTF-8 FROM "a{1}" TEXT {3+}\r\nx\r\n', "read")).not.toThrow();
  });

  it("does not let an id of a mail without Message-ID name another one after UIDVALIDITY changed", async () => {
    const folders = mailbox();
    const noId = (subject: string) => rawMessage([`From: s@example.com`, `To: me@gmx.example`, `Subject: ${subject}`, `Date: Mon, 14 Dec 2026 10:00:00 +0000`, "", "x", ""]);
    folders[0].messages.push({ uid: 5, flags: [], internalDate: "14-Dec-2026 10:00:00 +0000", raw: noId("First") });
    let validity = 1;
    const fake = fakeImap({ folders, uidValidity: () => validity, password: secret });
    const opts = { connector: fake.connector, idleMs: 5, writable: true };
    const a = acct();
    const old = (await new ImapMailbox(a, opts).api().users.messages.list({ userId: "me", q: "subject:First" })).data.messages![0].id!;
    // The folder is rebuilt: a different mail without Message-ID now holds UID 5.
    validity = 2;
    folders[0].messages = folders[0].messages.filter((m) => m.uid !== 5);
    folders[0].messages.push({ uid: 5, flags: [], internalDate: "15-Dec-2026 10:00:00 +0000", raw: noId("Second") });
    await new ImapMailbox(a, opts).api().users.messages.batchModify({ userId: "me", requestBody: { ids: [old], addLabelIds: ["TRASH"] } }).catch(() => undefined);
    expect(where(folders, "Second")).toBe("INBOX");
  });

  it("untrashes a mail whose From names the account and someone else into the archive, not the sent folder", async () => {
    const folders = mailbox();
    folders.push({ name: "Gesendet", attrs: ["\\Sent"], messages: [] });
    const two = rawMessage([`From: me@gmx.example, real@evil.example`, `To: me@gmx.example`, `Subject: Zwei`, `Message-ID: <z1@x>`, `Date: Mon, 14 Dec 2026 09:00:00 +0000`, "", "x", ""]);
    folders[2].messages.push({ uid: 10, flags: ["\\Seen"], internalDate: "14-Dec-2026 09:00:00 +0000", raw: two });
    const api = writable(fakeImap({ folders }).connector).api();
    const id = (await api.users.messages.list({ userId: "me", q: "subject:Zwei", includeSpamTrash: true })).data.messages![0].id!;
    await api.users.messages.batchModify({ userId: "me", requestBody: { ids: [id], removeLabelIds: ["TRASH"] } });
    expect(where(folders, "Zwei")).toBe("Archiv");
  });
});

describe("IMAP mailbox and the unsubscribe tools", () => {
  it("performs the one-click opt-out from the List-Unsubscribe header an IMAP message carries", async () => {
    const news = rawMessage([
      `From: Newsletter <news@example.com>`,
      `To: me@gmx.example`,
      `Subject: Weekly`,
      `Message-ID: <n1@x>`,
      `Date: Mon, 14 Dec 2026 10:00:00 +0000`,
      `List-Unsubscribe: <https://news.example/u/abc>, <mailto:u@news.example>`,
      `List-Unsubscribe-Post: List-Unsubscribe=One-Click`,
      "",
      "hello",
      "",
    ]);
    const fake = fakeImap({ folders: [{ name: "INBOX", attrs: [], messages: [{ uid: 5, flags: [], internalDate: "14-Dec-2026 10:00:00 +0000", raw: news }] }] });
    const api = account(fake.connector).api();
    const id = (await api.users.threads.list({ userId: "me", labelIds: ["INBOX"] })).data.threads![0].id!;
    const calls: { url: string; method: string }[] = [];
    const deps: UnsubscribeDeps = {
      resolveHost: async () => ["93.184.216.34"],
      fetch: (async (url: unknown, init: { method: string }) => {
        calls.push({ url: String(url), method: init.method });
        return { status: 200, headers: { get: () => null }, body: { cancel: async () => {} } };
      }) as unknown as typeof globalThis.fetch,
    };
    const res = await unsubscribeThread(new Gmail(api), id, deps);
    expect(res).toMatchObject({ threadId: id, unsubscribed: true, url: "https://news.example/u/abc", status: 200 });
    expect(calls).toEqual([{ url: "https://news.example/u/abc", method: "POST" }]);
    // The opt-out changes nothing in the mailbox: no flag, no move.
    expect(fake.commands.some((c) => /^(UID )?(STORE|MOVE)\b/.test(c))).toBe(false);
  });

  it("runs bulk_unsubscribe on an IMAP mailbox: one POST for the one-click sender, nothing for a mailto-only one, the mailbox unchanged", async () => {
    resetContactedSenders();
    const mail = (from: string, mid: string, unsub: string[]) =>
      rawMessage([
        `From: ${from}`,
        `To: me@gmx.example`,
        `Subject: Weekly`,
        `Message-ID: <${mid}@x>`,
        `Date: Mon, 14 Dec 2026 10:00:00 +0000`,
        ...unsub,
        "",
        "hello",
        "",
      ]);
    const oneClick = mail("Shop <deals@shop.example>", "b1", [
      `List-Unsubscribe: <https://shop.example/u/1>`,
      `List-Unsubscribe-Post: List-Unsubscribe=One-Click`,
    ]);
    const mailtoOnly = mail("Club <club@club.example>", "b2", [`List-Unsubscribe: <mailto:leave@club.example>`]);
    const fake = fakeImap({
      folders: [
        {
          name: "INBOX",
          attrs: [],
          messages: [
            { uid: 7, flags: [], internalDate: "14-Dec-2026 10:00:00 +0000", raw: oneClick },
            { uid: 8, flags: [], internalDate: "14-Dec-2026 10:00:00 +0000", raw: mailtoOnly },
          ],
        },
      ],
    });
    const api = account(fake.connector).api();
    const ids = (await api.users.threads.list({ userId: "me", labelIds: ["INBOX"] })).data.threads!.map((th) => th.id!);
    expect(ids).toHaveLength(2);
    const calls: { url: string; method: string }[] = [];
    const deps: UnsubscribeDeps = {
      resolveHost: async () => ["93.184.216.34"],
      fetch: (async (url: unknown, init: { method: string }) => {
        calls.push({ url: String(url), method: init.method });
        return { status: 200, headers: { get: () => null }, body: { cancel: async () => {} } };
      }) as unknown as typeof globalThis.fetch,
    };
    const report = await bulkUnsubscribe(new Gmail(api), ids, deps);
    expect(report).toMatchObject({ dryRun: false, requested: 2, attempted: 2, unsubscribed: 1, requests: 1 });
    expect(calls).toEqual([{ url: "https://shop.example/u/1", method: "POST" }]);
    // The mailto-only sender is refused, not mailed: mailwarden cannot send.
    const refused = report.results.find((r) => !r.unsubscribed);
    expect(refused).toBeDefined();
    expect(refused!.url).toBeUndefined();
    // Neither entry changes the mailbox: no flag, no move, no copy, no append, no expunge.
    expect(fake.commands.some((c) => /^(UID )?(STORE|MOVE|COPY|APPEND|EXPUNGE)\b/.test(c))).toBe(false);
  });
});

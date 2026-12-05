#!/usr/bin/env node
/**
 * Measure what a Gmail OAuth scope actually permits, method by method — above all, whether it can
 * send.
 *
 * Google's Gmail MCP tool reference (read 4 December 2026) names scopes that the published scope
 * list does not: `gmail.messages.modify`, `gmail.modify.restricted`, `gmail.messages`,
 * `gmail.messages.readonly`, `gmail.send.self`, `gmail.settings.filters`. If one of them can change
 * labels and trash mail but cannot send, the `manage` tier could ask for it instead of
 * `gmail.modify`, and the no-send promise would hold at the token itself, not only at the tool
 * surface. Nothing documents what they permit, so this measures it.
 *
 * Method (the same as the measurement of 13 August 2026 that showed `gmail.modify` can send): each
 * Gmail method is called with an input that cannot take effect — an id that does not exist, or a
 * message with no recipient. A scope the method does not accept is refused with 403 before the
 * input is looked at; a scope it accepts gets past that check and fails on the input instead
 * (400 or 404). So the status separates "this scope may call the method" from "it may not", and
 * nothing is sent, changed, created or deleted. Read-only calls (profile, one list entry) are made
 * as they are.
 *
 * For each scope set, one browser consent asks for exactly that set (plus `email`, so the output can
 * say which account answered). The token lives in memory only: it is never written to disk, and it
 * is NOT revoked at the end — a revocation withdraws the whole grant of this OAuth client for the
 * account, which would also end the token mailwarden itself runs on. Remove the probe's grant, if
 * you want it gone, by re-running `mailwarden --auth` (which asks for the tier's own scopes) or at
 * https://myaccount.google.com/permissions.
 *
 *   node scripts/probe-scopes.mjs [--trash-label] [scope[+scope...] ...]
 *
 * Scopes are given without the `https://www.googleapis.com/auth/` prefix; `a+b` asks for both in
 * one consent, to measure a combination. With none, it measures
 * `gmail.messages.modify` and `gmail.modify.restricted`, one consent each, and `gmail.modify` as
 * the control that must reach `messages.send`. Needs a built tree (`npm run build`) and the OAuth
 * client in ~/.mailwarden/credentials.json.
 *
 * `--trash-label` answers the one question an inert call cannot: whether a scope that may modify
 * labels may also move mail into the trash by adding the TRASH label. That needs a real message, so
 * the FIRST scope set must be able to insert one (`gmail.modify`): it inserts a probe message with
 * no label (not in the inbox, never sent, invented sender at `.invalid`), each later set adds and
 * removes TRASH on it by message, by thread and in a batch, and the labels are read back after each
 * step with the first token. At the end the first token moves the probe message to the trash, where
 * Gmail deletes it after 30 days.
 *
 *   node scripts/probe-scopes.mjs --trash-label gmail.modify gmail.readonly+gmail.messages.modify+gmail.labels
 *
 * `--trash-compare` asks what the label route does to the other labels, against the real trash:
 * the first set inserts two probe messages that look received (INBOX, UNREAD, STARRED, IMPORTANT,
 * CATEGORY_UPDATES — so each shows in the inbox for the seconds the run takes), trashes and
 * untrashes the first with `threads.trash`/`threads.untrash`; each later set adds and removes TRASH
 * on the second with `threads.modify`. Both end in the trash.
 *
 *   node scripts/probe-scopes.mjs --trash-compare gmail.modify gmail.readonly+gmail.messages.modify+gmail.labels
 */
import { promises as fs } from "node:fs";

const PREFIX = "https://www.googleapis.com/auth/";
const DEFAULT_SETS = ["gmail.messages.modify", "gmail.modify.restricted", "gmail.modify"];
const argv = process.argv.slice(2);
const trashLabel = argv.includes("--trash-label");
const trashCompare = argv.includes("--trash-compare");
const named = argv.filter((a) => a !== "--trash-label" && a !== "--trash-compare");
const sets = named.length ? named : DEFAULT_SETS;

const { CRED_PATH, checkCredentials } = await import("../dist/auth.js");
const { runConsentFlow } = await import("../dist/consent.js");

const cred = checkCredentials(await fs.readFile(CRED_PATH, "utf8").catch(() => null), CRED_PATH);
if (!cred.ok) {
  console.error(cred.message);
  process.exit(2);
}

/** An id no message, thread, draft or label has: Gmail ids are hex, this one is all zeros. */
const NO_ID = "0000000000000000";
/** A message with no recipient: `messages.send` must reject it on content, never deliver it. */
const NO_RECIPIENT = Buffer.from("Subject: mailwarden scope probe\r\n\r\nnot sent\r\n").toString("base64url");

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
/** method label, HTTP verb, path, body — every one inert by construction. */
const CALLS = [
  ["getProfile", "GET", "/profile"],
  ["messages.list", "GET", "/messages?maxResults=1"],
  ["messages.get", "GET", `/messages/${NO_ID}?format=minimal`],
  ["threads.list", "GET", "/threads?maxResults=1"],
  ["history.list", "GET", "/history?startHistoryId=1&maxResults=1"],
  ["labels.list", "GET", "/labels"],
  ["labels.patch", "PATCH", "/labels/Label_0000000000", { name: "x" }],
  ["messages.modify", "POST", `/messages/${NO_ID}/modify`, { addLabelIds: [], removeLabelIds: ["UNREAD"] }],
  ["threads.modify", "POST", `/threads/${NO_ID}/modify`, { addLabelIds: [], removeLabelIds: ["UNREAD"] }],
  ["messages.batchModify", "POST", "/messages/batchModify", { ids: [NO_ID], removeLabelIds: ["UNREAD"] }],
  ["messages.trash", "POST", `/messages/${NO_ID}/trash`],
  ["threads.trash", "POST", `/threads/${NO_ID}/trash`],
  ["messages.untrash", "POST", `/messages/${NO_ID}/untrash`],
  ["filters.list", "GET", "/settings/filters"],
  ["drafts.get", "GET", `/drafts/r${NO_ID}`],
  ["drafts.send", "POST", "/drafts/send", { id: `r${NO_ID}` }],
  ["messages.send", "POST", "/messages/send", { raw: NO_RECIPIENT }],
];

/**
 * 403 with insufficient-scope wording = the scope may not call the method. Anything else that is
 * not a 2xx (400, 404) = it got past the scope check and failed on the inert input. A 2xx on a
 * read-only call is simply allowed. A 2xx on any other call is reported as such, loudly — it would
 * mean the input was not inert after all.
 */
function verdict(label, method, status, text) {
  if (status === 403 && /insufficient|scope|permission/i.test(text)) return "REFUSED (403, scope)";
  if (status === 401) return "UNAUTHENTICATED (401)";
  if (status >= 200 && status < 300) {
    if (method === "GET") return `allowed (${status})`;
    // batchModify answers 204 for ids that do not exist: nothing matched, nothing changed.
    if (label === "messages.batchModify") return `allowed (${status}, unknown id ignored)`;
    return `ACCEPTED ${status} - input was not inert, check the mailbox`;
  }
  return `allowed (${status}, failed on the input)`;
}

/** The probe message of --trash-label, inserted with the first set's token. */
let probe;

async function call(auth, method, path, body) {
  const res = await fetch(GMAIL + path, {
    method,
    headers: body ? { ...auth, "content-type": "application/json" } : auth,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) };
}

async function insertProbe(auth, labelIds = []) {
  const raw = Buffer.from(
    "From: mailwarden scope probe <probe@mailwarden.invalid>\r\n" +
      "To: probe@mailwarden.invalid\r\n" +
      "Subject: mailwarden scope probe - safe to delete\r\n" +
      `Date: ${new Date().toUTCString()}\r\n\r\n` +
      "Inserted by scripts/probe-scopes.mjs --trash-label to test trashing by label. Never sent.\r\n",
  ).toString("base64url");
  const res = await call(auth, "POST", "/messages?internalDateSource=receivedTime", { raw, labelIds });
  if (res.status !== 200) {
    console.log(`  probe message NOT inserted (${res.status}) - the trash tests need gmail.modify as the first set`);
    return undefined;
  }
  const { id, threadId } = res.json();
  console.log(`  probe message inserted: ${id} (labels: ${labelIds.join(",") || "none, not in the inbox"})`);
  return { id, threadId, auth };
}

/** The labels a received mail typically carries; what trashing keeps of them is the question. */
const COMPARE_LABELS = ["INBOX", "UNREAD", "STARRED", "IMPORTANT", "CATEGORY_UPDATES"];
/** --trash-compare: one probe for threads.trash, one for the TRASH label. */
let viaLabel;

async function step(auth, label, path, body, id) {
  const res = await call(auth, "POST", path, body);
  console.log(`    ${label.padEnd(24)} ${res.status}  labels after: ${await labelsOf(id)}`);
}

async function labelsOf(id) {
  const res = await call(probe.auth, "GET", `/messages/${id}?format=minimal`);
  return res.status === 200 ? (res.json().labelIds ?? []).join(",") || "(none)" : `read failed ${res.status}`;
}

async function trashByLabel(auth) {
  const { id, threadId } = probe;
  const steps = [
    ["messages.modify +TRASH", `/messages/${id}/modify`, { addLabelIds: ["TRASH"] }],
    ["messages.modify -TRASH", `/messages/${id}/modify`, { removeLabelIds: ["TRASH"] }],
    ["threads.modify +TRASH", `/threads/${threadId}/modify`, { addLabelIds: ["TRASH"] }],
    ["threads.modify -TRASH", `/threads/${threadId}/modify`, { removeLabelIds: ["TRASH"] }],
    ["batchModify +TRASH", "/messages/batchModify", { ids: [id], addLabelIds: ["TRASH"] }],
    ["batchModify -TRASH", "/messages/batchModify", { ids: [id], removeLabelIds: ["TRASH"] }],
  ];
  console.log("  trash by label, on the probe message:");
  for (const [label, path, body] of steps) {
    const res = await call(auth, "POST", path, body);
    const reason = (res.text.match(/"message":\s*"([^"]{0,110})/) || [, ""])[1];
    console.log(`    ${label.padEnd(24)} ${res.status}  labels after: ${await labelsOf(id)}${reason ? `  | ${reason}` : ""}`);
  }
}

for (const scope of sets) {
  const scopes = [...scope.split("+").map((s) => PREFIX + s), "email"];
  console.error(`\n=== ${scope} ===`);
  let tokens;
  try {
    tokens = await runConsentFlow({
      clientId: cred.client_id,
      clientSecret: cred.client_secret,
      registeredRedirect: cred.redirect_uri,
      kind: cred.kind,
      scopes,
    });
  } catch (e) {
    console.log(`${scope}: consent failed - ${e instanceof Error ? e.message : String(e)}`);
    continue;
  }
  const auth = { authorization: `Bearer ${tokens.access_token}` };
  const info = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${tokens.access_token}`).then((r) => r.json());
  console.log(`\n${scope}`);
  console.log(`  account: ${info.email ?? "(not reported)"}`);
  console.log(`  granted: ${(info.scope ?? "").split(" ").map((s) => s.replace(PREFIX, "")).join(" ")}`);
  for (const [label, method, path, body] of CALLS) {
    const res = await fetch(GMAIL + path, {
      method,
      headers: body ? { ...auth, "content-type": "application/json" } : auth,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const reason = (text.match(/"message":\s*"([^"]{0,110})/) || [, ""])[1];
    console.log(`  ${label.padEnd(22)} ${verdict(label, method, res.status, text)}${reason ? `  | ${reason}` : ""}`);
  }
  if (trashCompare) {
    if (!probe) {
      if (scope !== sets[0]) continue;
      probe = await insertProbe(auth, COMPARE_LABELS);
      viaLabel = probe && (await insertProbe(auth, COMPARE_LABELS));
      if (!probe) continue;
      console.log("  threads.trash and threads.untrash, on the first probe message:");
      await step(auth, "threads.trash", `/threads/${probe.threadId}/trash`, undefined, probe.id);
      await step(auth, "threads.untrash", `/threads/${probe.threadId}/untrash`, undefined, probe.id);
      continue;
    }
    if (!viaLabel) continue;
    console.log("  the TRASH label, on the second probe message:");
    await step(auth, "threads.modify +TRASH", `/threads/${viaLabel.threadId}/modify`, { addLabelIds: ["TRASH"] }, viaLabel.id);
    await step(auth, "threads.modify -TRASH", `/threads/${viaLabel.threadId}/modify`, { removeLabelIds: ["TRASH"] }, viaLabel.id);
    continue;
  }
  if (!trashLabel) continue;
  if (!probe) {
    if (scope === sets[0]) probe = await insertProbe(auth);
    continue;
  }
  await trashByLabel(auth);
}

if (viaLabel) {
  const res = await call(probe.auth, "POST", `/threads/${viaLabel.threadId}/trash`);
  console.log(`\nsecond probe message ${viaLabel.id} moved to the trash (${res.status}); labels now: ${await labelsOf(viaLabel.id)}`);
}
if (probe) {
  const res = await call(probe.auth, "POST", `/messages/${probe.id}/trash`);
  console.log(`\nprobe message ${probe.id} moved to the trash (${res.status}); labels now: ${await labelsOf(probe.id)}`);
}

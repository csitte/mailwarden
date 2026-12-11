#!/usr/bin/env node
/**
 * Does lifting system labels out of the query into `labelIds` avoid the thread read-state drift?
 *
 * `gogcli` (openclaw/gogcli `internal/cmd/gmail_search_labels.go`, read at `0dde466e`) sends every
 * system label a query requires for all results — `is:unread` → UNREAD, `category:updates` →
 * CATEGORY_UPDATES, `in:inbox` → INBOX, … — as `labelIds` beside `q`, skipping negated terms and any
 * query with a disjunction. Its comment names one reason (Gmail ignores `is:unread` next to
 * `in:spam` unless it is also a label constraint). Whether it also removes the stale hits that
 * `search()` re-verifies against was unmeasured (ROADMAP Next 8).
 *
 * For each query this asks `threads.list` twice in the same minute — `q` alone, and `q` with the
 * lifted `labelIds` — and checks every hit's live labels against the predicates mailwarden derives
 * from the query (`deriveLabelFilters` / `threadMatchesFilters`, the shipped functions), exactly as
 * `scripts/probe-reverify.mjs` does for the first variant.
 *
 * The lifting rule here is gogcli's for queries without brackets, quotes or NOT groups, which is all
 * the default matrix uses; a query with OR, `|` or `{` lifts nothing, as in gogcli.
 *
 * STRICTLY READ-ONLY and metadata-only (`format: "minimal"`: label ids, no headers). It prints counts
 * and label ids — no mail content and no thread ids.
 *
 *   node scripts/probe-label-lift.mjs [--account NAME] [--max N] [query ...]
 *
 * Needs a built tree (`npm run build`) and an authorized token (`mailwarden --auth`).
 */
import { gmail as gmailApi } from "@googleapis/gmail";
import { getAuth } from "../dist/auth.js";
import { deriveLabelFilters, threadMatchesFilters } from "../dist/gmail.js";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  argv.splice(i, 2);
  return value;
};
const account = flag("--account");
const max = Number(flag("--max") ?? 300);
if (!Number.isInteger(max) || max < 1 || max > 1000) {
  console.error("--max must be an integer between 1 and 1000.");
  process.exit(2);
}
if (account) process.env.MAILWARDEN_ACCOUNT = account;

const QUERIES = argv.length
  ? argv
  : [
      "category:updates is:unread -in:inbox",
      "category:updates is:unread",
      "is:unread -in:inbox",
      "category:promotions is:unread -in:inbox",
      "is:unread",
      "in:spam is:unread",
    ];

const LIFT = new Map([
  ["is:unread", "UNREAD"], ["label:unread", "UNREAD"],
  ["is:starred", "STARRED"], ["label:starred", "STARRED"],
  ["is:important", "IMPORTANT"], ["label:important", "IMPORTANT"],
  ["in:inbox", "INBOX"], ["label:inbox", "INBOX"],
  ["in:sent", "SENT"], ["label:sent", "SENT"],
  ["in:draft", "DRAFT"], ["in:drafts", "DRAFT"], ["label:draft", "DRAFT"], ["label:drafts", "DRAFT"],
  ["in:spam", "SPAM"], ["is:spam", "SPAM"], ["label:spam", "SPAM"],
  ["in:trash", "TRASH"], ["label:trash", "TRASH"],
  ["category:primary", "CATEGORY_PERSONAL"],
  ["category:social", "CATEGORY_SOCIAL"],
  ["category:promotions", "CATEGORY_PROMOTIONS"],
  ["category:updates", "CATEGORY_UPDATES"],
  ["category:forums", "CATEGORY_FORUMS"],
]);

/** gogcli's lifted labelIds for a query without brackets, quotes or NOT groups. */
function liftedLabelIds(q) {
  const fields = q.split(/\s+/).filter(Boolean);
  if (/[{}|"()]/.test(q) || fields.some((f) => f.toLowerCase() === "or")) return [];
  const out = [];
  let negateNext = false;
  for (const f of fields) {
    if (f.toLowerCase() === "not") { negateNext = true; continue; }
    const negated = negateNext || f.startsWith("-");
    negateNext = false;
    const id = negated ? undefined : LIFT.get(f.toLowerCase());
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRateLimit = (err) =>
  err?.status === 429 || (err?.status === 403 && /rateLimit|RATE_LIMIT|Quota exceeded/i.test(JSON.stringify(err?.errors ?? err?.message ?? "")));

/** One call, waited out and retried on Gmail's per-minute quota (shared with every session on this account). */
async function call(f) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await f();
    } catch (err) {
      if (!isRateLimit(err) || attempt >= 6) throw err;
      await sleep(20_000);
    }
  }
}

const auth = await getAuth(false);
const api = gmailApi({ version: "v1", auth });
await call(() => api.users.getProfile({ userId: "me" })); // fails early on a dead token; the address is not printed
console.log(`Scan: up to ${max} threads per query and variant, metadata only\n`);

async function hits(q, labelIds) {
  const ids = [];
  let pageToken;
  do {
    const res = await call(() => api.users.threads.list({
      userId: "me",
      q,
      ...(labelIds.length ? { labelIds } : {}),
      maxResults: Math.min(100, max - ids.length),
      ...(pageToken ? { pageToken } : {}),
    }));
    ids.push(...(res.data.threads ?? []).map((t) => t.id));
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken && ids.length < max);
  return { ids, truncated: Boolean(pageToken) };
}

async function liveLabels(id) {
  const res = await call(() => api.users.threads.get({ userId: "me", id, format: "minimal" }));
  return [...new Set((res.data.messages ?? []).flatMap((m) => m.labelIds ?? []))];
}

async function stale(ids, filters) {
  let checked = 0;
  let bad = 0;
  for (let i = 0; i < ids.length; i += 8) {
    // A thread gone between list and get (404) is no evidence either way; any other error stops the run.
    const sets = await Promise.all(
      ids.slice(i, i + 8).map((id) => liveLabels(id).catch((err) => (err?.status === 404 ? null : Promise.reject(err)))),
    );
    // 8 gets of 10 units a second stays under the 6000 units a minute, with room for other sessions.
    await sleep(1500);
    for (const labels of sets) {
      if (!labels) continue;
      checked++;
      if (!threadMatchesFilters(labels, filters)) bad++;
    }
  }
  return { checked, bad };
}

const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : "0.0");
for (const q of QUERIES) {
  const filters = deriveLabelFilters(q);
  const lifted = liftedLabelIds(q);
  const plain = await hits(q, []);
  const withIds = await hits(q, lifted);
  const a = await stale(plain.ids, filters);
  const b = await stale(withIds.ids, filters);
  const onlyPlain = plain.ids.filter((id) => !withIds.ids.includes(id)).length;
  const onlyLifted = withIds.ids.filter((id) => !plain.ids.includes(id)).length;
  console.log(`Query: ${q}`);
  console.log(`  lifted labelIds:  ${lifted.join(" ") || "(none)"}`);
  console.log(`  q only:           ${a.checked} threads${plain.truncated ? "+" : ""}, ${a.bad} contradict the query (${pct(a.bad, a.checked)}%)`);
  console.log(`  q + labelIds:     ${b.checked} threads${withIds.truncated ? "+" : ""}, ${b.bad} contradict the query (${pct(b.bad, b.checked)}%)`);
  console.log(`  only in q only: ${onlyPlain}, only with labelIds: ${onlyLifted}\n`);
}

// The control that says where a stale read state sits: the label filter alone, no query, on both
// endpoints. If threads.list finds UNREAD threads where messages.list finds no UNREAD message, the
// thread's own labels are stale, and labelIds filters on them exactly as q does (11 Dec 2026).
const threadsUnread = await hits("", ["UNREAD"]);
const messagesUnread = await call(() => api.users.messages.list({ userId: "me", labelIds: ["UNREAD"], maxResults: 500 }));
const messagesQ = await call(() => api.users.messages.list({ userId: "me", q: "is:unread", maxResults: 500 }));
console.log("Control, no query:");
console.log(`  threads.list  labelIds UNREAD: ${threadsUnread.ids.length} threads${threadsUnread.truncated ? "+" : ""}`);
console.log(`  messages.list labelIds UNREAD: ${(messagesUnread.data.messages ?? []).length} messages`);
console.log(`  messages.list q is:unread:     ${(messagesQ.data.messages ?? []).length} messages`);

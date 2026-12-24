# Roadmap

What's planned, in rough priority, and what is deliberately out. Informed by a running survey of
the Gmail MCP server landscape (July–August 2026); no promises, PRs welcome. Shipped work is
recorded per version in [`CHANGELOG.md`](../CHANGELOG.md) — this file only keeps the map.

## Shipped (0.1 – 0.10)

- **Mailbox-side snooze** with presets and time of day; sweep on demand, via cron, or the built-in
  hourly daemon (0.1 → 0.6.0).
- **Search-result re-verification** against live labels (0.1.2); paginated search (0.1.7).
- **Bulk operations** — `bulk_modify` over a query, batched snooze sweep, partial-success reporting (0.1.8).
- **Labels and filters** — names or ids, auto-created labels, server-side filter rules with label
  actions only (no forwarding), optional apply-to-existing (0.4.0).
- **`triage_digest`** — top senders, label/age buckets, unread + attachment counts (0.6.0).
- **Tool tiers** `read`/`manage`/`filters` (`MAILWARDEN_TOOLS`) with OAuth scopes derived from the
  enabled tiers, scope-gated registration, `MAILWARDEN_READONLY` shorthand (0.6.0).
- **Structured outputs** (`outputSchema` + validated `structuredContent`, 0.1.8) and tool
  annotations (0.1.7) on every tool.
- **Multi-account** — one server entry per account, chosen before tool registration
  (`MAILWARDEN_ACCOUNT`, `--auth --account`), `--check` setup doctor (0.7.0).
- **Unsubscribe** — `list_unsubscribe`, `unsubscribe` (RFC 8058 one-click, URL never a tool
  parameter, byte-based SSRF guard) in 0.8.0; `list_subscriptions` by sender and
  `bulk_unsubscribe` in 0.9.0.
- **Hardening** — `<untrusted-tool-output>` fencing, RFC 2047 / charset-correct decoding and
  429/5xx backoff (0.1.7); `--http` loopback + bearer token + Host allowlist (0.2.0); optional
  AES-256-GCM token encryption at rest (0.5.0); symlink-safe download fence.
- **Server `instructions`** in the initialize response, tier-aware, for tool-search clients (0.10.0).
- **`dryRun`** on `bulk_modify`, `bulk_unsubscribe` and `sweep_snoozed` — same path as the real call,
  stopped before the first write or outbound request (0.10.0).
- **Claude Code plugin** — repo root as plugin (`.claude-plugin/plugin.json`) with a `/mailwarden:setup`
  skill (0.10.0); the launcher is pinned to the published version (`npx -y mailwarden@<version>`), and
  since 0.31.2 the repo is its own plugin marketplace, the directory submission being on hold.
- **Triage `signals`** on search hits (newsletter / automated / calendar / replyToMismatch, later displayNameSpoof / lookalikeDomain), header-derived,
  aggregated in `triage_digest` (0.10.0).
- **MCPB bundle** (`npm run mcpb` → `dist-mcpb/mailwarden-<version>.mcpb`) as a release artifact — the
  format Smithery (`smithery mcp publish`, until its shutdown on 31.10.2026) and the Claude Desktop
  extension directory accepted for a local stdio server; built from the packed package against the
  lockfile, validated, unpacked and booted in CI (0.10.0). Published on Smithery as `csitte/mailwarden`
  from 15.08.2026 to 0.23.0; the Smithery variant of the bundle was removed in 0.28.0.

## Shipped from the Next list

- **Token encryption by default, with the key in the OS keystore** (0.25.0, 28 October 2026). A
  native keyring binding (`@napi-rs/keyring`, as `agentcomms` uses), not a shell-out to
  `security`/`secret-tool`/PowerShell: the one server we read that does the latter had exactly that
  file locked and then removed from our disk right after cloning — presumably by a virus scanner,
  which we could not confirm, and a risk we will not ship. Same AES-256-GCM as before, the key from
  the keystore instead of a passphrase; where no keystore is reachable it behaves as before and
  `--check` says so, and the passphrase stays the explicit choice for headless hosts. Tried end to
  end against the Windows Credential Manager; the macOS Keychain has not been tried yet. What it does
  not defend against is in `SECURITY.md`: malware running as the same user can query the keystore too.
- **Drafts, never sending** (0.26.0, 31 October 2026; attachments 0.28.0, a chosen sender address
  0.29.0, signatures 0.31.0). A separate `drafts` tier, off by default, so a deployment that does not
  enable it still has no compose tool at all, and the `read` tier keeps Google's own enforcement.
  `create_draft` writes replies and new messages, `update_draft` changes only drafts it wrote. An
  address the thread did not already contain needs a yes in an elicitation dialog, and a client that
  cannot show one gets a refusal; `MAILWARDEN_CONFIRM` decides the rest. Two opt-in settings skip
  that dialog, `MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG=1` for the account's own address and
  `MAILWARDEN_DRAFT_CONFIRM=off` for every draft; an explicit `MAILWARDEN_CONFIRM=require` still asks
  under either. Sending stays a non-goal: `messages.send` and
  `drafts.send` stay on the egress denylist, and only a person pressing Send in Gmail sends anything.
  What remains is stated plainly (`SECURITY.md`, threat 10): a draft can carry what an injected mail
  asked for, and the protection is the human reading it before Send.
- **A write scope that cannot send** (0.36.0, 5 December 2026; from the comparison of 4 December
  2026). Measured with `scripts/probe-scopes.mjs`: `manage` (and `filters`) ask for
  `gmail.readonly`, `gmail.messages.modify` and `gmail.labels`, which Google refuses on
  `messages.send` and `drafts.send` (decision Chris). `gmail.modify.restricted` is refused at
  consent. Only the `drafts` tier still needs `gmail.modify`, and a token authorized before 0.36.0
  keeps it until the next `--auth`.
- **Text from PDF attachments** in `read_attachment` (0.36.0; wanted since the comparison of 24
  November 2026). The text layer, parsed in a worker thread with memory, growth and time limits
  (`unpdf`, exact pin). Needs Node 22; on Node 20 a PDF is refused with that reason.
- **An undo that outlives the conversation** (0.36.0, opt-in). `MAILWARDEN_JOURNAL=1` keeps a
  local record of the label changes mailwarden made, and `undo_since` reverts them after the session
  that made them ended, as `TrainedLoop/mailhub-mcp` and `obeddiaz/safe-mail-mcp` do. The design
  had ruled out local state beyond the token; Chris decided on 4 December 2026 to allow this one,
  holding ids and labels only, for 30 days.

## Next

From the comparison of 9 December 2026, in order of value; noted on Chris' request, none started:

1. **OpenClaw.** The Gmail skills on ClawHub that we checked all send (`steipete/gog`,
   `byungkyu/gmail`, `hith3sh/gmail-email`), and a search found none without a send path, while OpenClaw's own security guide recommends a read-only reader
   agent for mail. Four parts:
   - **Consent without a browser on the host.** Shipped in 0.37.0: `--auth --manual` (see item 6).
   - **A refusal that names the fix.** Shipped in 0.37.0: the refusal for a client without a
     dialog (`require`, and the `drafts` dialog) names
     `openclaw config set mcp.apps.enabled true --strict-json`. First built on the URL-mode-only
     refusal, from OpenClaw's source. Measured on 10 December 2026 on OpenClaw 2026.12.4: it offers
     no dialog without the switch and mailwarden's form with it, so the hint moved.
   - **An OpenClaw section in `docs/SETUP.md`.** Shipped in 0.37.0, from OpenClaw's documentation and
     source. Run on 10 December 2026 on OpenClaw 2026.12.4 with `--demo`. Three
     corrections went in: registering, `${VAR}`, and the sandbox allow-list. Still open:
     - a real mailbox;
     - a dialog answered in a chat (with MCP Apps on, the form was offered and an unanswered one ran
       its ten minutes);
     - whether OpenClaw's form card reaches a messaging channel such as Telegram.
   - **A ClawHub skill** built from `skills/triage`, tested on a real OpenClaw host before it is
     published (skills there are MIT-0; publishing is a separate decision).
2. **README: a suite server can now send our drafts.** `taylorwilsdon/google_workspace_mcp` v2.10.0
   (8 December 2026) sends a stored draft by id. Whoever runs it next to the `drafts` tier should
   keep its Gmail level below `send`. Shipped in 0.37.0: said in that README section and as a limit
   of threat 10 in `SECURITY.md`, with `klodr/gmail-mcp`'s `send_draft` beside it.
3. **Long bulk runs within a client's tool timeout.** OpenClaw aborts a tool call after 60 seconds
   by default. A bulk run or a re-verified search over many threads should return what it finished
   rather than nothing, or document the limit. Shipped in 0.37.0: `MAILWARDEN_CALL_BUDGET` (45 s by
   default) stops `bulk_modify`, `undo_bulk_modify`, the `create_filter` sweep and
   `bulk_unsubscribe` and reports what was left. Not covered: the listing and cross-check before a
   bulk write, a step already under way (one quota wait is about 20 s), and `search`, bounded at 100 candidates,
   which only a quota wait (about 20 s, once) pushes toward a minute; the time it takes on a real
   mailbox under OpenClaw is not measured.
4. **Measure `gmail.send.self`.** Google's `send_message` reference names it; the scope list does
   not. `scripts/probe-scopes.mjs` can say what it permits. Low value: no tier would use it.

Added the same day after reading `gogcli` (`0dde466e`, v0.49.0) and the `byungkyu/gmail` skill:

5. **PKCE on `--auth`.** Shipped in 0.37.0: an S256 challenge on every consent, the code exchanged
   with its verifier (`src/consent.ts`).
6. **The headless consent of item 1, modelled on `gogcli`.** Its `--manual` mode shipped in
   0.37.0 as `--auth --manual`: the run prints the address and takes the pasted redirect
   address through the same path, state and code checks as a callback on the socket. Not built:
   `gogcli`'s `--remote --step 1/2`, which keeps the PKCE state in a 0600 file for ten minutes and
   prints the second command, so that a non-interactive caller (an agent running the command) can
   split the consent in two (`internal/cmd/manual_state.go`, `oauth_flow_manual.go`). Wanted only if
   an agent host has to run `--auth` itself; a person in an SSH session does not need it. Also not
   built: `gogcli`'s check that the account which consented is the one requested. Here `--auth`
   refuses only to overwrite a token that belongs to a different mailbox; with no token file yet,
   any account is accepted (`--account` names a file, not an address).
7. **A fence the content cannot guess.** `gogcli --wrap-untrusted` marks each content field with a
   random id per call and neutralises chat-template tokens (`<|im_start|>`, `[INST]`) inside it
   (`internal/outfmt/untrusted.go`). Shipped in 0.37.0. Weighed on 10 December 2026: the nonce adds
   a little, since our defang caught only the exact closing tag and a model also reads near misses
   (`< /untrusted-tool-output>`) as one; the fence now opens and closes with a random id per call.
   The tokens add more, for a local model whose tokenizer parses them out of text; they are defanged
   (`<` → `&lt;`) rather than replaced, by family where possible, in both copies of a result.
   Not taken over: wrapping each field of `structuredContent`, which would put markers into data a
   client validates against the `outputSchema`.
8. **`gogcli`'s label lifting: measured on 11 December 2026, not taken over.** It moves system
   labels from the query into `labelIds` (`gmail_search_labels.go`). `scripts/probe-label-lift.mjs`
   asked `threads.list` both ways in the same minute, in the mailbox the drift was first measured in
   (`docs/measurements.json`, `label-lift-2026-12-11`): the same threads came back either way, and
   every one of them still held no unread message. A control explains why: `threads.list` with
   `labelIds: [UNREAD]` and no query at all returned the same stale threads, while `messages.list`
   found no unread message in the mailbox. The stale read state sits in the thread's own labels,
   which `labelIds` filters on as much as `q`. `search` keeps re-verifying; lifting would add nothing.
9. **Onboarding.** `byungkyu/gmail` (40,000 downloads) needs no Google Cloud project, because the
   vendor's own verified app holds every user's token and all mail passes its gateway. That is the
   price we will not pay, but the first steps can be shorter: `--demo` first, a guided setup with
   direct Cloud Console links, a tier choice at `--auth`. Shipped in 0.37.0: the README's quick
   start opens with `--demo`; `--auth` on a terminal without a client file guides through the five
   console pages and installs the downloaded file; it asks for the tiers unless configured, and
   `--tools` answers on the command line. Not built: creating the project for the user, which needs
   a Cloud token before the consent it leads to. Found on the way (Google's help, read 10 December
   2026): a **Personal mode** for one Google account (`/auth/overview/personal`) creates the project
   and the client in one step, with no publishing status, no 7-day expiry and no unverified-app
   screen. It would drop three of the five steps. Measured on 10 December 2026 with one personal
   account: the page offers a Desktop client, creates the project (named `personal-mode-app`) and
   the client in one step, and shows the client secret once only — it cannot be fetched again after
   the dialog closes. It does not enable the Gmail API; that stays a separate step. The consent
   screen showed no unverified-app warning and listed `gmail.messages.modify` like any other scope;
   loopback with PKCE, `--auth` and `--check` worked unchanged. `scripts/probe-scopes.mjs` gave the
   same answers as with a normal client: the `manage` scopes are refused `messages.send` and
   `drafts.send` with 403, `gmail.modify` reaches both. On 19 December 2026, nine days on, `--check`
   on that token was still green, a live call included, which a one-hour access token can only pass
   by refreshing. Built on that, shipped in 0.38.0: the guide takes personal mode by default (its page,
   the downloaded file, then the Gmail API on the project the file names) and keeps the classic
   project as the second choice, because a personal-mode client authorizes only the account that
   created it (`client_user_mismatch` for any other), so several accounts on one client need the
   classic one.
10. **IMAP, what the review of 22 December 2026 left open.** Built the same day: headers kept in
    memory across calls, a pause after a refused login; on 23 December the read tier as the IMAP
    default and `--check` for an IMAP account; also on 23 December, decided by the maintainer:
    untrash sends the account's own mail (From is the login address and no other) back to the sent folder,
    where it lay before, and everything else to the archive as on Gmail. Nothing is left open; all
    of it ships in 0.39.0.

    Known and left as it is (release check of 23 December 2026, P4): a thread on an IMAP mailbox is
    the first `References` entry (or `In-Reply-To`), with no subject check as Gmail makes. A mail
    that names a real conversation's root Message-ID joins that thread, and trashing "the spam
    thread" would move the real messages too (recoverable, until the provider empties its trash).
    The sender has to know that Message-ID. Two messages with the same Message-ID take turns at the
    shared id as they move, so an id handed out earlier can point at the other copy later; labels
    then land on the wrong one, nothing is deleted. A subject check like Gmail's would close the
    first; it needs a decision on how near a subject must be. Also left (review of 24 December
    2026, P3): a received mail whose From forges the login address alone goes to the sent folder on
    untrash, not the archive; nothing more happens to it.

    Measured on 23 December 2026: **GMX strips a forged `Authentication-Results`.** One test mail
    through an outside relay carried two forged reports, one with the authserv-id `gmx.net`, one
    with another id. At GMX neither arrived, only GMX's own report. The same mail sent the same way
    to a Gmail mailbox kept both forged reports (below Google's own), so the relay passed them on and
    GMX removed them. The SPF/DKIM/DMARC reading on a GMX mailbox therefore rests on GMX's report.

Shipped: MCP SDK v2 / spec 2026-07-28 (step 1 in 0.32.0, step 2 in 0.35.0, see
[`docs/SDK-2-PLAN.md`](SDK-2-PLAN.md)).

Until that round the list held one entry, and the short list was the finding rather than an omission. The September
2026 survey turned up no capability gap worth closing: of the five servers in the README's
comparison table, none has snooze, none re-verifies a search result against live labels, none reads
`Authentication-Results`. (This sentence also said that none declares an `outputSchema` on more
than a single tool. That was wrong for Google's own server, whose reference documents an output
schema for every tool; corrected on 2026-10-13.) What it
did turn up was a way of doing something this project already does — `aaronsb/google-workspace-mcp`
checks an account's access level against the *granted* scopes at call time, where scope gating here
happened only at registration — and that has been adopted (see `CHANGELOG.md`). The next entry on
this list is more likely to come from that kind of reading than from a feature another server ships.

The October 2026 round bore that out, five times over, each a way of doing something already here
rather than a new kind of thing: a `bulk_modify` dry run that binds the write through a one-use
`previewToken` (from `aaronsb`), `preview_filter` before `create_filter` (likewise), `read_attachment`
for the text inside reports and archives (from `gmail-tidy-mcp`), `MAILWARDEN_CONFIRM` asking the user
through elicitation before a filter or an unsubscribe (from `klodr`), and two more header signals,
`displayNameSpoof` and `lookalikeDomain`. One gap remained, token encryption by default with the key
in the OS keystore, as `agentcomms` and `gmail-tidy-mcp` do it; it shipped in 0.25.0.

## Non-goals

- **Sending mail** (send, and forward or reply as an action that sends). Deliberate: a triage server
  that cannot send gives prompt-injected mail no exfiltration path. This will not change. Writing a
  *draft* that a person then sends is an opt-in tier (see Shipped from the Next list); it is not sending. Note the exact claim: since
  0.36.0 Google enforces it in every tier but `drafts`; with `drafts` the guarantee is the tool
  surface, since that tier's `gmail.modify` would permit `messages.send` — see
  [`SECURITY.md`](../SECURITY.md).
- **Permanent delete.** Trash/untrash only.
- **Mailbox syncing/caching of any kind** — every call stays live against the Gmail API.
- **Forwarding filters** — `create_filter` never produces one; `list_filters` surfaces existing
  forwards for auditing.

## Known costs, left as they are

- **A draft that needs a dialog reads Gmail twice** (Risk 3 in
  [`docs/SDK-2-PLAN.md`](SDK-2-PLAN.md)). The thread, the send-as list and the sent-to lookups are
  read once per round, so twice for one yes. It costs quota, not correctness: every second-round
  read feeds the dialog's digest, and a different result asks again. Splitting `draft-flow.ts` into
  "prepare" and "commit" would save those reads, but it reworks the step right before a draft is
  saved, the most sensitive part of the tier. Decided on 7 December 2026 to leave it; worth
  reopening only if the quota a draft spends becomes a problem in practice.

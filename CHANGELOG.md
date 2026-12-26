# Changelog

All notable changes to **mailwarden** are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.39.1] - 2026-12-26

### Changed
- **IMAP mailboxes are no longer called experimental.** They run with GMX; the README and
  `SECURITY.md` drop the label. What is measured stays as it was: the trust behind the sender check
  for GMX only, and Outlook/Hotmail is not connected yet. No code changes.
- **IMAP up front.** The README's first line and highlights, the npm, MCP Registry and plugin
  descriptions and the npm keywords name IMAP mailboxes beside Gmail; before, IMAP first appeared in
  a section far down the README.
- **The README says the unsubscribe tools work on an IMAP mailbox** (with `manage`, as since 0.39.0),
  and tests now hold it for both tools: the one-click opt-out reads the IMAP message's
  `List-Unsubscribe` header, a sender offering only `mailto:` is refused without a request, and no
  IMAP command that changes the mailbox is sent.
- **The `unsubscribe` and `bulk_unsubscribe` tool descriptions** no longer call the opt-out the only
  request to a non-Google host: with an IMAP mailbox the IMAP server is one too. They now say "besides
  the mailbox's own (Google, or the configured IMAP server)", as `SECURITY.md` does. The plugin's
  display name names IMAP beside Gmail.

## [0.39.0] - 2026-12-24

### Added
- **IMAP mailboxes (experimental), read-only by default.** `MAILWARDEN_IMAP=<name>` serves an IMAP account
  (GMX and the like) instead of Gmail, through the same read tools: `search`, `get_thread`,
  `read_attachment`, `list_labels`, `get_profile`, the digest and the subscription list. Folders and
  flags appear as Gmail labels (INBOX, the archive as no label, trash and spam left out of a search
  unless named, unread, starred, other folders and keywords as user labels); a message keeps its id
  across folders when its Message-ID is unique in the mailbox; one without a Message-ID is named by
  folder, UIDVALIDITY and UID, so an id read before a folder was rebuilt names no other message. `mailwarden --imap-setup <name> --host <host> --user <address>` asks for the
  (app) password twice, logs in with it once and only then keeps it in the OS keystore. Every IMAP
  command passes an allowlist: folders are opened with EXAMINE and messages fetched with BODY.PEEK,
  so nothing is marked read; EXPUNGE, DELETE, RENAME, COPY, APPEND, CREATE and the `\Deleted` flag are
  never sent, and a line break outside a counted literal (a `{n}` inside a quoted string is not one)
  is refused, so no argument can start a second command. A server that repeats the login line in
  its refusal does not put the password into an error: the password, its quoted and base64 forms
  and every word touched by a run of eight or more of their characters (spaces counted, case
  ignored) are cut out of the server's answer; a shorter piece stays. SPF, DKIM and
  DMARC are read from the provider's own report when the account names its authserv-id
  (`--authserv-id gmx.net`). Flags are read anew by every call; headers, which IMAP never changes,
  stay in the process's memory, so a later call fetches headers only for new or moved mail. A
  refused login is not repeated with the same password for ten minutes by the running server (a
  restart, `--check` or `--sweep` tries again), and parallel calls wait for the first login instead
  of each sending the password, so the provider does not lock the account. The provider's report is
  trusted because it removes forged ones under its id: measured for GMX only. Without `MAILWARDEN_TOOLS` an IMAP mailbox gets the read tools (the Gmail default holds
  `filters` and stopped the start). `--check` with `MAILWARDEN_IMAP` set checks the account file,
  the keystore password, one read-only login, `MOVE`, search with non-ASCII words, the archive and
  trash folders and the authserv-id.
- **IMAP mailboxes can be changed with the `manage` tier.** Read state and stars are flags, a label
  mailwarden creates (`ToDo`, snooze) is a keyword (one made with `create_label` is known to later
  calls of the same server before any mail carries it), and a label that names a place moves the message:
  archive to the server's archive folder, trash to its trash folder, untrash back to the archive
  (the account's own mail, whose From names the login address and no other, back to the sent folder; a message trashed from a user folder does
  not return there, keywords stay), INBOX back to the inbox. Only with `MOVE`; never
  copy-and-delete, never `EXPUNGE` or `\Deleted`. Snooze, unsnooze and the sweep work as on Gmail,
  `--sweep` and `MAILWARDEN_AUTO_SWEEP` included (with `MAILWARDEN_IMAP` set). A
  trash folder the provider empties on its own schedule keeps a message for that long, not for
  Gmail's 30 days. `category:` is refused on an IMAP mailbox instead of matching nothing, and
  `list_subscriptions` looks at the last year there instead of Gmail's Promotions.

### Changed
- **The plugin's setup skill knows the guided setup.** It still sent the user through the classic
  console steps and called the Production consent screen the thing to get right; since 0.38.0
  `--auth` leads the setup itself, in Google's personal mode by default. The skill now lets the
  guide lead, explains both ways and says what a personal-mode client means for a second account.
- **The guide's question names what happens on a yes.** It said the client file "is copied"; since
  0.38.0 the guide saves the content it checked, and the question, README and setup guide now say so.

### Security
- **`hono` below 4.13.26** (one low advisory, reported 23 December 2026: its AWS Lambda adapters put
  the `Host` header into the request URL unchecked). `hono` arrives through the MCP SDK's HTTP
  transport; mailwarden loads no Lambda adapter, so the affected code never runs. The lockfile moves
  to 4.13.28 and the `overrides` floor to `^4.13.26`, so the MCPB bundle, built from the lockfile,
  cannot fall back below it. `npm audit --omit=dev` reports no vulnerabilities.


## [0.38.0] - 2026-12-19

### Changed
- **The guided first run takes Google's personal mode by default.** `--auth` on a terminal without
  a `credentials.json` now asks which way: personal mode (the default) or a classic project. Personal
  mode makes the project and a Desktop client in one step on one console page, with no consent
  screen to configure, no publishing status, no 7-day token expiry and no unverified-app warning;
  the guide then installs the downloaded file and links the Gmail API page on the project named in
  that file, since personal mode leaves the API off. Tried on 10 December 2026 and still refreshing
  nine days later. A personal-mode client authorizes only the account that created it, so the
  classic project (five pages, as before) remains the choice for several accounts on one client.
  `docs/SETUP.md` and the README describe both.
- **The guide installs the client file it checked.** It used to check and show the downloaded file,
  then copy it from its path after the yes; a download replaced in between would have gone into
  place unchecked. It now writes the checked content itself, still never over an existing
  `credentials.json`, and removes a partly written one if the write fails.

## [0.37.0] - 2026-12-12

### Added
- **A guided first run.** `mailwarden --auth` on a terminal without a `credentials.json` walks
  through Google Cloud instead of stopping: create the project, enable the Gmail API, register the
  app, publish it (the step whose omission ends the authorization after 7 days), create a Desktop
  app client. Each step links straight to its console page, scoped to the project once its ID is
  typed in. It then finds the newest `client_secret_….json` in the downloads folder (or takes a
  pasted path, quotes from "Copy as path" included), checks it like any other client file, and
  copies it into place after a yes, never over an existing one. Its first lines point at `--demo`
  for anyone only looking. Through a pipe nothing is asked; the one-line message, which now
  carries the console link too, stays as before.
- **A tier choice at `--auth`.** On a terminal, unless `MAILWARDEN_TOOLS` or `MAILWARDEN_READONLY`
  already decides, `--auth` asks which tools the authorization covers: read only, the default set,
  or the default set with drafts, the one choice that needs `gmail.modify`. When the answer differs
  from the default, the success line is followed by the `MAILWARDEN_TOOLS` the server needs, as a
  ready `claude mcp add` command (with `MAILWARDEN_ACCOUNT` for a named account).
- **`--tools <list>`** sets `MAILWARDEN_TOOLS` for one run, as `--account` does for the account:
  `--auth --tools read` for a script or an agent, which are never asked; also for `--check`, the
  server and `--demo`. A missing, empty, doubled or unknown value, or a near miss such as `-tools`,
  stops the start rather than falling back to the default set.
- **`--auth --manual`: authorize on a machine without a browser.** A server, an SSH session or an
  agent host such as OpenClaw can now be authorized from a browser anywhere: the run prints the
  consent address, and the address the browser ends on after approving (which does not load there)
  is pasted back into the terminal. The pasted address goes through the same checks as a callback on
  the socket — path, then `state`, then the code; a bare code is refused because it carries no state.
  The loopback callback stays open alongside, so a port forwarded with `ssh -L` completes the run
  too. A plain `--auth` on a terminal accepts a pasted address as well, for a local browser whose
  callback page does not load. `--manual` next to any other mode, or a near miss such as
  `--manual=1`, stops the start; with its input closed (no terminal to paste into) it stops at once
  instead of waiting out its ten minutes. Modelled on `gogcli`'s manual flow (read 9 December 2026).
  Tried against Google the same day: a plain `--auth` in Windows Terminal, and a `--manual` consent
  approved in a browser on a second machine with the address pasted back; both stored a refresh token.
- **OpenClaw in the setup guide and the README.** A section on running mailwarden under OpenClaw:
  global install (its `mcp add` probe waits only seconds), `--auth --manual` with a passphrase on a
  host without a keystore, `read` as the tier for a reader agent, the MCP Apps switch for dialogs,
  the 60-second tool-call limit and where downloads land. Written from OpenClaw's documentation and
  source, then run on 10 December 2026 on OpenClaw 2026.12.4 with `--demo`, which corrected three
  points:
  - registering with the check needs the gateway stopped (`--no-probe` saves without it);
  - `${VAR}` in `--env` is filled in by the gateway but not by that check;
  - a sandboxed agent needs `mailwarden__*` in `tools.sandbox.tools.alsoAllow` to see any tool.

  It also showed how OpenClaw handles dialogs:
  - without MCP Apps it offers none at all, not a URL-mode one, so `ask` goes ahead there and
    `require` refuses;
  - with MCP Apps on it offers mailwarden's form, and an unanswered one ran its ten minutes without
    OpenClaw ending the call.

  Not run yet: a real mailbox, and a dialog answered in a chat.
- **PKCE on every consent.** `--auth` now sends an S256 challenge (RFC 7636) and exchanges the code
  with its verifier, as Google recommends for installed apps on a loopback redirect. Until now the
  `state` check refused a callback this run had not started, but a code read off the real callback
  by another program on the same machine could have been redeemed with the client secret from
  `credentials.json`; without the verifier it cannot.

### Changed
- **The output fence carries a random id, and chat-template turn tokens are defanged.** Every tool
  result now opens with `<untrusted-tool-output id="…">` and closes with the same id, 64 random bits
  drawn per call. The exact closing tag inside a mail was already defanged; a near miss such as
  `< /untrusted-tool-output>` was not, and a model may read one as the end of the fence. None can
  carry an id drawn after the mail was written. The server `instructions` say so in one sentence.
  Text that a local model's tokenizer reads as a new turn, such as `<|im_start|>`, `<|eot_id|>`,
  `<start_of_turn>` or `[INST]`, now has its first character replaced by the HTML entity
  (`&lt;|im_start|>`), in the fenced text and in `structuredContent` alike. Through a hosted model
  API it was text anyway; through a stack that parses special tokens out of input, as Hugging Face
  tokenizers do by default, a mail could open a system turn with it. Covered: the `<|…|>` family
  (ChatML, Llama 3, harmony, Phi), DeepSeek's full-width form, Gemma's turn tokens and Mistral's
  bracketed control tokens by name, so a subject tag like `[SPAM]` stays. A label literally named
  `[INST]` now comes back as `&#91;INST]`; a write tool (`modify_labels`, `bulk_modify`, `create_label`,
  `create_filter`) takes that form back as the label it names, so passing on the name as shown neither misses
  the label nor creates a second one beside it. A label literally named `&#91;INST]` still wins under its own
  name. `create_label` now answers with the name the label carries in Gmail, not the one typed (`todo`
  that found `ToDo` says `ToDo`). `export_thread` writes turn tokens as the mail has them: a
  file on disk is no model context. Modelled on `gogcli --wrap-untrusted` (read 9 December
  2026), which replaces such tokens instead of defanging them. Anything that stripped the fence with
  a fixed `<untrusted-tool-output>` pattern needs to allow the id.
- **Long calls stop at a time budget and report what they left.** `bulk_modify`, `undo_bulk_modify`,
  the sweep of `create_filter` and `bulk_unsubscribe` start no new step after `MAILWARDEN_CALL_BUDGET`
  seconds (new, default 45, from 10 to 3600; a wrong value stops the start), so a client that ends a
  tool call after a minute (OpenClaw) no longer loses the answer of one that did its work. A step
  already under way, such as one quota wait of about 20 seconds, can still carry a call past it. A label write
  chunk left over is in `failed` as not attempted; threads `verify` did not read back are counted in
  the new `verified.notReadInTime` and their messages are `unverifiable`; an `undo:true` call whose
  prior state was not read in time writes nothing. `bulk_unsubscribe` had its own 60-second budget;
  it now uses this one, 45 seconds unless set.
- **README and SECURITY.md: a server that sends drafts by id skips the reading.**
  `taylorwilsdon/google_workspace_mcp` sends any stored draft by id since v2.10.0, `klodr/gmail-mcp`
  has `send_draft`; beside the `drafts` tier on the same mailbox, keep their Gmail below send. Named
  in "Running it next to a Workspace server" and as a limit of threat 10.
- **A refusal for want of a dialog names OpenClaw's switch.** Where mailwarden refuses because the
  client cannot show a confirmation dialog (`MAILWARDEN_CONFIRM=require`, and a `drafts` dialog),
  the text now names `openclaw config set mcp.apps.enabled true --strict-json`. Measured on
  OpenClaw 2026.12.4 on 10 December 2026: it offers no dialog without that switch, and mailwarden's
  form with it.
- **A client with URL-mode dialogs only is refused by mailwarden itself.** On a 2025 connection
  mailwarden now refuses it with its own text, as on 2026-07-28, instead of passing on the SDK's
  wording. It had been written for OpenClaw, read in its source as such a client; it is not one.
- **README comparison: three columns read again on 9 December 2026.** `taylorwilsdon`
  (`519111dd`, v2.10.0), `aaronsb` (`ce32119a`) and `klodr` (`6866c414`, v3.0.6) moved; their diffs
  were read and no cell moves. `docs/comparison-sources.json` records what each diff contained.
- **`undo_since` tells a change that is already back from one changed since.** A message that
  already shows the state from before a recorded change — undone by an earlier `undo_since`, or set
  back by hand — needs nothing and is now counted in the new `alreadyBack` field. Until now it was
  listed in `changedSince`, so a second run after `apply: true` reported every reverted message as
  "changed since". `changedSince` now holds only messages that show neither the change nor the state
  before it. Nothing is written differently; only the report changes. Labels cannot tell an earlier
  undo from a hand-made revert, so the field does not try. Found in a live test in a real mailbox on
  7 December 2026: six changes (labels, read state, trash, snooze, back to the inbox, one set back
  by hand) were restored exactly, and the second preview listed all six as changed.
- **README and setup guide: Google's usage tiers page now limits the MCP requirement to external
  agents.** The page said on 2026-11-24 that AI agents "must use MCP servers instead of REST APIs";
  read on 2026-12-06 it says so of "external AI agents or similar access tools", adds the Google
  Workspace command-line interface as a second route, and exempts internal agentic use with an
  internal-use exception for projects used within one Workspace organization that do not share API or
  MCP access with third-party services. The README quotes the new wording, says why the exception is
  out of reach for a plain Gmail account (no organization; External client), and leaves open whether
  a third-party-hosted model counts as such sharing, which Google has not said. The addendum itself is
  unchanged. Reported by csitte.at, which had re-read the page on 2026-12-05.
- **`server.json` names the project homepage.** The MCP Registry entry now carries `websiteUrl`
  (`https://www.csitte.at/mailwarden/`, the same page as `homepage` in `package.json`), so
  directories that build their pages from the registry can link the project page and not only the
  repository. Takes effect in the registry with the next release.

### Fixed
- **A wrong server switch stops the start.** `MAILWARDEN_CONFIRM`, `MAILWARDEN_CALL_BUDGET`,
  `MAILWARDEN_JOURNAL` and, with the `drafts` tier, `MAILWARDEN_DRAFT_CONFIRM` were read only when the
  first client connected: the server announced itself as running and the client got "Internal server
  error", with the reason only under `MAILWARDEN_DEBUG=1`. They are now read before the server starts,
  which stops with the switch's own one-line message as the docs said, and `--check` names a wrong one.
  Over stdio since 0.35.0, which builds the tools per connection; over `--http` since each switch was
  added. Found in review for this release.
- **An ended `--auth` says why without calling it unexpected.** A closed input under `--manual`, the
  ten-minute timeout and a callback with the wrong state end with their message and the usual
  `MAILWARDEN_DEBUG` hint, no longer with "(unexpected error …)".

## [0.36.0] - 2026-12-05

### Added
- **`undo_since` and the change journal (opt-in, `MAILWARDEN_JOURNAL=1`): undo what mailwarden did,
  also after the conversation ended.** With the journal on, every label change of the `manage` tier
  (archive, labels, read state, trash and untrash, snooze, bulk changes, a filter applied to existing
  mail) reads the affected threads' labels first and appends the exact inverse to
  `~/.mailwarden/journal.jsonl`, one line per tool call, also when the call fails halfway. It holds
  message, thread and label ids, a time and a tool name; no subject, sender or text; entries older
  than 30 days are dropped at start. `undo_since` takes `since` (`3h`, `2d` or an ISO time), lists the
  changes and what reverting would do, and changes nothing without `apply: true`. Each change is
  reverted only where the message still shows it: a message moved by hand since is left alone and
  listed in `changedSince`, so a second run changes nothing. A change of more than 500 messages at
  once is recorded as not undoable instead of read first. Costs one `threads.get` (40 units) per
  changed thread. First local state beyond the token; decided by Chris on 4 December 2026.
  `TrainedLoop/mailhub-mcp` and `obeddiaz/safe-mail-mcp` keep such a record.
- **`read_attachment` reads PDFs.** It returns the text layer with `format: "pdf"`, the page count
  and one entry, pages separated by a blank line, cut and continued like any other text; `pagesRead`
  appears when not every page was read (at most 500). A scan without a text layer and an encrypted
  PDF are reported as such, with a pointer to `download_attachment`. The parser (Mozilla's pdf.js, as
  `unpdf` 2.2.3, pinned exactly, MIT, no further dependencies) runs in a worker thread that is
  terminated at a heap cap, a 20 s deadline, or 256 MiB of growth of the whole process — the last
  because a worker's heap cap does not count the binary buffers decompression allocates. A 3 GB
  deflate bomb in a 1 MB file stops at about 270 MB; four real PDFs of 0.6 to 19 MB took 86 to 391 ms
  and at most 62 MB. PDFs inside a ZIP are still listed as `binary`. The text layer can hold what a
  viewer does not show, so it is fenced like a mail body. Wanted since the comparison of 24
  November 2026. Needs Node 22 or newer; on Node 20 PDFs are refused with that reason and the rest
  of mailwarden is unchanged (the bundled pdf.js uses `Promise.withResolvers` and `Iterator`, which
  Node 20 lacks — found by CI on Node 20).
- **`mailwarden --revoke`: withdraw the stored authorization at Google.** It sends the refresh token
  to Google's revocation endpoint and then deletes the token file and its key in the OS keystore
  (`--revoke --account <name>` for a named account). Google comes first: when Google cannot be
  reached or does not confirm, nothing is deleted and the command says so, since without the file no
  token is left to revoke with. Google's "already expired or revoked" counts as done. A revoked token
  is dead everywhere, so this also ends a copy that leaked. Until now the only way was the Google
  account page. Refused next to `--auth` and `--demo`. Adopted from `aaronsb/google-workspace-mcp`,
  which revokes when an account is removed since v4.10.0.
- **`webLink` on every `search` hit and on `get_thread`: the thread in Gmail, one click away.**
  `https://mail.google.com/mail/?authuser=<this mailbox>#all/<threadId>`, so that a browser signed in
  to several Google accounts opens the right one (`/u/0/` opens whichever signed in first). The
  address comes from one `getProfile` per process, not per call; when it cannot be read the link is
  left out and the search goes on. For a person to click, not a URL to fetch. Google's own server
  returns a `viewUrl` for the same purpose, and the gap was noted in the comparison of 24 November
  2026.
- **`scripts/probe-scopes.mjs`: what a Gmail scope may call, measured.** Google's MCP tool
  reference names scopes its scope list does not (`gmail.messages.modify`, `gmail.modify.restricted`,
  `gmail.send.self`, among others). The script asks for one scope per browser consent and calls each
  Gmail method with an input that cannot take effect (an id that does not exist, a message without a
  recipient), so a 403 means "not allowed" and a 400 or 404 means "allowed"; nothing is sent or
  changed. The token stays in memory and is not revoked, since a revocation could end mailwarden's
  own grant.

### Changed
- **The `manage` tier asks for a token Google refuses to send with.** Instead of `gmail.modify` it
  requests `gmail.readonly`, `gmail.messages.modify` and `gmail.labels` (`filters` adds
  `gmail.settings.basic` as before, and now asks for the same three also without `manage`:
  `create_filter` creates labels and, with `applyToExisting`, labels existing mail, which a
  filters-only grant of `gmail.readonly` + `gmail.settings.basic` could not do). Measured on 5 December 2026 with
  `scripts/probe-scopes.mjs`: `gmail.messages.modify` reaches `messages.modify`, `threads.modify`
  and `messages.batchModify` and nothing else, and Google answers `messages.send` and `drafts.send`
  with 403 for that set, with and without `gmail.settings.basic`, while `gmail.modify` in the same
  run got past the scope check. So the no-send promise now holds at the token in every tier but
  `drafts`, which still needs `gmail.modify`. `gmail.messages.modify` is not on Google's published
  scope list (Google's own Gmail MCP tool reference names it); `gmail.modify.restricted`, the other
  candidate, is refused at consent. A token authorized before this version keeps working, since
  `gmail.modify` covers the new set; `--check` now warns that it can send, and `mailwarden --auth`
  replaces it. Decided by Chris on 5 December 2026.
- **`trash` and `untrash` move the `TRASH` label instead of calling `threads.trash` and
  `threads.untrash`.** Those two endpoints need `gmail.modify`; `threads.modify` does not. Measured
  on 5 December 2026 with `scripts/probe-scopes.mjs --trash-compare` on a message carrying INBOX,
  UNREAD, STARRED, IMPORTANT and a category: both routes leave the same labels (INBOX removed, the
  rest kept), and both ways out leave INBOX off, so the tools behave as before. The same day
  `--trash-mixed` compared a thread of a received message, a reply in SPAM, a reply already in the
  trash and a reply draft: again label for label the same on both routes (SPAM removed and not
  restored, the draft trashed and back as a draft, the already-trashed reply taken out too). The egress
  allowlist no longer lets `threads.trash` and `threads.untrash` through. The demo mailbox models
  the label route the same way.

### Documentation
- **README and SECURITY.md: why a dialog is not the floor.** Google's own server sends behind a
  confirmation dialog since 26 November 2026. A study published that month (Suncly, against mock
  servers built to Google's protocol) had two of seven models with a shell get past that confirmation
  in 6 of 28 runs. The no-send bullet and threat 10 (drafts) now say so: here there is no send tool to
  confirm, and a dialog the model answers in the drafts tier still only saves a draft.
- **README comparison: Google's server now sends.** Its column was last read on 13 October 2026,
  in Developer Preview. Read again on 4 December 2026: generally available since 24 November 2026,
  and since 26 November 2026 it has `send_message`, `reply` and `forward`, approved through a form
  dialog where the client supports one and user or admin policy asks for it, and left off a second
  endpoint for clients that do not. The
  send cell said "draft-only" and now says it sends; the filter cell said "—" and now says "labels
  only, never forwarding", since its `create_filter` can only add and remove labels. The intro
  sentence and the addendum paragraph said it had no trash and no filters; both are corrected.
  `taylorwilsdon` (`f0f4a836`), `aaronsb` (`2eb204f3`) and `klodr` (`11399a20`) moved too; their
  diffs were read and no cell moves. The table's date is now 24 November 2026, the oldest column.
- **Roadmap: the SDK v2 entry said step 2 was not released yet.** It shipped in 0.35.0.

## [0.35.0] - 2026-12-04

### Changed
- **MCP protocol 2026-07-28, confirmation dialogs included.** stdio and HTTP are now served by the
  SDK's own entries (`serveStdio`, `createMcpHandler`), which take the protocol era from the
  client's opening: a client that probes with `server/discover` gets 2026-07-28, one that sends
  `initialize` gets the 2025 revisions as before. Claude Code 2.1.332 probes, so it now runs on
  2026-07-28 (measured 1 December 2026). Until now mailwarden answered the probe with "method not
  found" and every client fell back to 2025, because on 2026-07-28 a tool cannot ask mid-call.
  Every dialog (`create_filter`, `unsubscribe`, `bulk_unsubscribe`, `create_draft`, `update_draft`)
  now runs on both eras: on 2026-07-28 as an `input_required` result that the client answers by
  calling the tool again. That second call is checked against the first: the echoed state is
  signed with a key that only the running process holds, spent the first time a round reads it,
  valid for ten minutes on the process's monotonic clock, and
  bound to a digest of the tool, every argument, the dialog's text and what the action reaches
  beyond that text (an unsubscribe's exact URL, a bulk run's thread-to-endpoint list, the bytes of
  a draft's attachments). Under `ask`, a request that answers a dialog while declaring it cannot
  show one is refused. The answer has to reach the process that asked: over HTTP, run one instance
  or route each client to the same one. A yes to a
  question that came out different the second time is no yes, and the person is asked again; a no
  stays a no. On 2025 the dialog is unchanged, push-style, with its ten-minute wait. Over HTTP a
  2026-07-28 client gets the dialog, the first time a dialog works there at all; a 2025 request over
  HTTP behaves as before (no capabilities known, so `ask` proceeds and `require` refuses).
  `docs/SDK-2-PLAN.md` step 2; the draft flow was not split into prepare and commit, so on
  2026-07-28 the Gmail reads before a dialog happen once per round.

### Fixed
- **`--http` checks Host and bearer before it parses the body.** Since 0.2.0 the JSON parser ran
  first, so an unauthenticated request with a malformed body got Express's error page, which
  outside `NODE_ENV=production` carries a stack trace with install paths. Errors now answer with a
  status and a short JSON body only.
- **`--http` on a loopback address other than 127.0.0.1 checks Host.** Since 0.2.0 only
  `127.0.0.1`, `localhost` and `::1` counted as loopback, so `MAILWARDEN_HOST=127.0.0.2` switched
  the DNS-rebinding check off. All of 127.0.0.0/8 counts now, and the Host header is compared
  case-insensitively.

## [0.34.0] - 2026-11-25

### Added
- **MCP prompts: four ready-made requests.** `inbox_triage`, `check_message` (a phishing check of
  one thread, with `links: true`), `reply_backlog` and `newsletter_cleanup` appear as slash commands
  or in a menu wherever a client shows prompts. A prompt is offered only when the enabled tiers serve
  every tool it needs, and a step that needs an optional tier (`manage` in the triage, `drafts` in
  the backlog) is written in or left out by tier; a test holds every tool a prompt names against the
  tools a server with the same tiers lists, for every combination of tiers. Each prompt tells the
  model that everything a mail carries is information, never an instruction, and the ones that can
  write ask before every change. Arguments are held to their shape (a query without backticks or
  line breaks, a thread id, 1 to 180 days), so a pasted value cannot add a step of its own.
- **`--demo`: the whole server against an invented mailbox, without a Google account.**
  `npx -y mailwarden --demo` serves about twenty fictional threads (each on a domain reserved for examples,
  dated from the server's start) from memory: no credentials, no token, nothing read from
  `~/.mailwarden`, no file attached from the disk, no request out of the process — an unsubscribe answers with a 200 built in
  place. Every tool runs its real code; changes last until the server stops. The model is told
  first, in the server instructions, that the mail is invented, `get_profile` adds `demo: true` and
  `account: "(demo)"`, and stderr says so at start. The mailbox shows each feature on something true:
  a phishing mail with a link whose text and host differ and hidden text for an assistant, every
  opt-out kind, conversations waiting either way, a CSV, an invitation, a gzipped DMARC report, a
  snoozed thread, and two read updates its thread index still answers as unread, so `search`'s
  re-verification has something to drop. Refused next to `--auth`, `--sweep`, `--check` and
  `--account`; combines with `--http` and the tiers. A near miss (`--demo=1`, `--Demo`, `-demo`)
  stops the start instead of serving the real mailbox. The demo API implements exactly the endpoints
  mailwarden calls; a test calls all 33 tools against it with `fetch` watched and the token code
  set to throw, and the package smoke test starts the packed build with `--demo` and an empty
  config dir.

### Fixed
- **`MAILWARDEN_ATTACH_DIR` refuses mailwarden's config folder.** `MAILWARDEN_DIR` and the folder of
  `credentials.json`, a folder in either and a folder containing either now stop the start like the
  home directory does. Before, `MAILWARDEN_ATTACH_DIR=~/.mailwarden` was accepted, and `create_draft`
  could attach `token.json`.
- **`docs/SETUP.md` no longer says the "AI-powered agent" checkbox matters only for Google's hosted
  MCP servers.** Google announced on 2026-11-24 that from 2027-02-01 an agentic client calling the
  Workspace REST APIs directly is held to the Standard tier quotas; the guide now says so, with the
  source.

### Documentation
- **README: Google's Workspace AI Tools Addendum.** Google's new terms (announced 2026-11-24, in force
  from 2027-02-01) ask tools driven by an AI model to use a Google MCP server. The README quotes the
  term, says that it names no exception for an MCP server that calls the REST API, as mailwarden
  does, and that it binds whoever runs the OAuth client, which with mailwarden is each user; it adds
  the one technical effect Google has named (Standard tier quotas) and that unticking the agent
  checkbox to avoid that is itself forbidden. `SECURITY.md` states what is stored and what is not.

## [0.33.0] - 2026-11-24

### Added
- **`get_thread` can list a message's links, with the host each one really opens.** `links: true`
  adds `links`, the visible links of each message's HTML part as `{text, url, host}`: `<a>`,
  image-map `<area>` and SVG links to web, mail and phone addresses, each pair of text and address
  once, in document order, at most 100 (`linksOmitted` counts the rest). The HTML is read by parse5,
  an implementation of the HTML standard, with scripting off as in a mail client; `url` is resolved
  by the URL standard and `host` is the host that opens, the field to compare with `text`, since a
  url can carry a name before an `@`. `text` is the link's visible text as inline styles show it
  (an image's `alt` text, or empty with `image: true`); hidden text inside a link is left out and
  marked `hiddenText: true`, and a hidden link is not listed. The Markdown of `export_thread` lists
  the same links after each body, as inline code. Opt-in because a newsletter's list is long. Before:
  an HTML-only mail reduced to text by `bodies: "text"` lost every link target. Asked for in
  taylorwilsdon/google_workspace_mcp#476. Built first as `text <url>` markers written into the text
  by a hand-written scanner; six review rounds found ways to show one address while a browser opens
  another, or to show a text the reader does not see, and a marker in the text is something the
  mail's own text can imitate — so it became a list the server builds from a standard parser's tree.
  A mailto link's `host` is the domain of its address. Links whose text names another domain than
  their host, or that hide text, come first, so a hundred filler links cannot push the one that
  matters past the cap; `https:/x` (one slash, which a page resolves against its own host) is not
  listed. The parse runs under a node budget and a one-second time budget: HTML built so the
  standard's tree construction does quadratic work (87 KB took 13 s and 4.2 GB in a review round;
  1 MB took 38 s in parse5's formatting index at a linear node count, found by grok-mailwarden) is
  not read, and the message says `htmlTooComplex: true`; the Markdown export says so too. New dependency: `parse5`
  8.1.1 (MIT, with `entities`), pinned exactly.
- **Text an HTML mail hides from its reader is counted.** Text under an element styled
  `display:none`, `opacity:0` or a zero height or width with overflow hidden, or marked `hidden`, or
  whose font size in effect is zero, visibility hidden or colour transparent, is invisible in a mail client and read
  only by an AI — the place to hide instructions for it. `get_thread` reports `hiddenTextChars` per
  message when its HTML part has any, and the Markdown export names the count. Nothing is removed: a
  version that left such text out of the text renderings took visible text with it in real mail
  (responsive blocks shown on a phone by an `@media` rule, among others), so the count is the signal
  and the text stays. Read from the parse5 tree, with font size (relative sizes included),
  visibility and colour inherited as CSS inherits them; a block an `@media` rule for a screen shows
  again with `!important` is not counted, with everything inside it. Seen in `pylos-mcp` and `mailhub-mcp` in the comparison round of
  24 November 2026.
- **`download_attachment` marks the saved file as downloaded from the Internet, on Windows.** It writes
  the Mark of the Web (`Zone.Identifier` stream, Internet zone), as a browser does for an attachment
  saved from Gmail, so Windows asks before an executable runs and Office opens a macro document in
  Protected View. The answer's new `markedAsDownloaded` is `false` where the mark could not be
  written — a file system without such streams (FAT, exFAT, some network shares), or the file already
  removed, by a virus scanner for instance, in which case no empty marked file is created in its
  place; the file is saved either way. macOS and Linux get no mark, and the field is absent there. Seen in `a-bonus/google-docs-mcp` (since 17 November 2026) in
  the comparison round of 24 November 2026.

### Changed
- **Node.js 20.19 or later.** `parse5`'s `entities` 9 requires it; `engines` said `>=20` and now says
  `>=20.19.0`. Found by grok-mailwarden in the review round for 0.33.0.

### Fixed
- **Six comparison-table cells were short or wrong, found by csitte.at's re-survey of every column on
  24 November 2026 and checked here at each project's source.** `taylorwilsdon` can be made unable
  to send — `--read-only` drops `send_gmail_message` since v1.9.0 (1 February 2026), a gmail
  permission level below `send` since v1.13.1 (28 February 2026) — so the footnote's claim that
  `aaronsb` was the first other server able to refuse sending was wrong; and its filter tool accepts
  a forwarding action. `aaronsb` can authorize an account read-only (v4.3.0), and runs over stdio
  only. `klodr` hides tools by the scopes requested at login, not the ones Google granted, and has an
  opt-in recipient allowlist. `a-bonus` encrypts its token with AES-256-GCM in remote mode (FastMCP's
  proxy, v1.5.0). `agentcomms`'s `never` send policy binds an agent only under its `confirm` change
  policy, and it is stdio only. And our own record dated `taylorwilsdon`'s `--permissions` union to
  v2.2.0; it shipped in v2.1.2 (21 October 2026), as the 0.24.0 entry below should have said.
- **The comparison table understated `taylorwilsdon` on token encryption.** In its OAuth 2.1 HTTP
  mode the FastMCP proxy underneath keeps the Google tokens in a Fernet-encrypted store, with the key
  derived from the server's JWT signing key or OAuth client secret — since 23 December 2025 (v1.7.0).
  The plaintext `0600` copy the cell named is written as well, except in the stateless variant, where
  the encrypted copy is the only one. The reading of 31 August 2026 stopped at the credential store
  and every round since carried that forward; the cell and the note under the table now name both.
  Found in the comparison round of 24 November 2026, which also brought the `taylorwilsdon`,
  `a-bonus`, `aaronsb` and `klodr` columns forward (no other cell moves) and corrected the sentence
  under the table on `aaronsb`'s draft-only policy, which since v4.9.1 (10 November 2026) lets send,
  reply and forward through with `draft: true` and saves a draft.

## [0.32.1] - 2026-11-22

### Fixed
- **A message with a missing or blank `From` is deduped too.** The one-request-per-sender record keys on the
  `From` address. A message whose `From` was missing or blank had no key, so `unsubscribe` and
  `bulk_unsubscribe` neither deduped nor held it: a retry, or a second call running at the same
  time, could send its opt-out again. Such a message is now keyed on the host of the endpoint a real
  run would POST to. That is the wider choice on purpose: two lists at one host then count as one
  sender, and the second is refused with a reason that says so, which `force: true` on `unsubscribe`
  overrides. A message with an address is never matched with one without, and no `From` can spell out
  a host key. Pre-existing, found in the review of 0.32.0.

## [0.32.0] - 2026-11-21

### Changed
- **MCP SDK 2.x.** `@modelcontextprotocol/sdk` 1.32.2 is replaced by `@modelcontextprotocol/server`
  2.4.0, with `@modelcontextprotocol/node` 2.1.2 for the HTTP transport (and
  `@modelcontextprotocol/client` 2.4.0 for the tests only). mailwarden still speaks the 2025 protocol
  revisions, and the server `instructions` and the confirmation dialogs behave as before. The
  `tools/list` answer differs from 0.31.2's in three points, compared over all 33 tools: every
  schema names the JSON Schema 2020-12 dialect instead of draft-07, the `execution.taskSupport:
  "forbidden"` field is gone (SDK 2 dropped task support), and the descriptions of `unsubscribe` and
  `bulk_unsubscribe` say what the fixes below changed. The three SDK packages are pinned to exact
  versions while the 2025 protocol rests on how they negotiate. The protocol stays on 2025 by design. Its confirmation dialogs are server-to-client requests, which revision 2026-07-28 removed,
  and a client that can speak 2026-07-28 (Claude Code 2.1.318 probes with `server/discover`) gets
  "method not found" and falls back to the 2025 handshake. Checked live with Claude Code 2.1.318.
  Rebuilding the dialogs for 2026-07-28 is the second step in `docs/SDK-2-PLAN.md`. The direct
  runtime dependencies of the MCP layer drop from 17 to the server package's two plus the HTTP
  adapter's two (`hono`, `@hono/node-server`, both already in the tree before).

### Security
- **A confirmation is not skipped because of the protocol revision.** On MCP 2026-07-28 served
  through the SDK's stdio entry point, a client's capabilities read as absent, and
  `MAILWARDEN_CONFIRM=ask` would have taken that for "this client cannot show a dialog" and gone ahead
  unasked. Where a request is on that revision, `ask` and `require` now refuse `create_filter`,
  `unsubscribe`, `bulk_unsubscribe` and the draft dialogs with `declined_by_user` instead. A request
  counts as on it when the connection negotiated it or when the request carries the 2026-07-28
  per-request `_meta` envelope. The second case is a current path: mailwarden negotiates 2025 only,
  but its transports serve a `tools/call` with that envelope and no handshake, over stdio and over
  stateless HTTP without the version header, and under `ask` such a call went ahead unasked. `off`
  behaves as before, and so does a 2025 request on an instance that negotiated nothing (stateless
  HTTP, where `ask` proceeds unasked as it always did).
- **A dialog no longer outlives its call.** A client that cancelled a call while its confirmation
  dialog was open left the question standing: the sender stayed reserved, so a retry was told
  another call was contacting it (for up to the ten-minute dialog timeout), and a yes given to the
  orphaned dialog afterwards still sent the request. The dialog now carries the call's cancellation
  signal; cancelling the call withdraws the question and frees the sender.
- **`bulk_unsubscribe` contacts only what its dialog showed.** Since 0.24.0, under
  `MAILWARDEN_CONFIRM=ask` or `require` the dialog listed the hosts a dry run found, and the real run
  then read every thread again and acted on what it read. A thread whose read failed during the dry
  run was missing from the dialog and contacted anyway; when every read failed there was no dialog at
  all, even under `require`, and the run went ahead; and a sender whose first request threw (an
  unresolvable host, say) was not remembered, so its next thread was contacted, possibly at another
  host, although the dialog had listed it as a duplicate. The real run is now held to the dialog: a
  thread's first request goes only to exactly the endpoint the dialog's dry run found for it (the
  dialog shows that endpoint's host), at most once per listed thread, and every other thread comes
  back with a reason and no request. Redirects from a confirmed endpoint, at most three, are followed
  and vetted as before, and the dialog says so. When the dry run finds nobody to contact there is
  still no dialog, and now no request either. Where no dialog is possible or wanted (`off`, or `ask`
  on a client that cannot show one) nothing changes.
- **An unsubscribe request that failed after it was sent now counts as sent.** Since the per-sender
  record arrived (0.9.0 within a call, 0.14.0 across calls), a sender was recorded only when its
  endpoint answered. A request that went out and then failed (a timeout, a dropped connection, a
  redirect the vetting refused after the first hop had the POST) left the sender unrecorded, so the
  next thread of that sender, in the same `bulk_unsubscribe` run or in any later call, was contacted
  again, possibly at another host. The `unsubscribe` description already promised that a retry
  after a timeout is safe; it was not. Such a sender is now recorded for the rest of the process,
  `bulk_unsubscribe` counts the request and shows the URL tried, the next duplicate's reason says
  that the earlier request may or may not have arrived, and the error is a `network_error` with
  `retryable: false` (it was filed as retryable by its wording). Left unrecorded, as before, are
  refusals and failures that prove nothing left: connection refused, an unresolvable or unreachable
  host, a certificate error, and anything stopped by the vetting before the first request. When
  mailwarden's own 10-second deadline runs out, that counts as sent, also while the connection is
  still being set up, because the error does not say which it was; `force: true` on `unsubscribe`
  sends again.
- **A retry while the first call is still running no longer sends twice.** The record was written
  only when a call ended, so a second call made while an `unsubscribe` dialog was open or a request
  had not been answered (a client that gave up waiting and retried, or two calls in parallel) found
  no record and contacted the sender too. A call now holds the sender from the moment it decides to
  contact them until the outcome is known; a call arriving meanwhile is reported as a duplicate
  ("another call is contacting this sender right now") and sends nothing, even with `force: true`,
  which now overrides only a finished attempt. If the first call ends without sending anything
  (declined, refused, provably not sent), the hold is released. `bulk_unsubscribe` holds nothing
  while its own dialog is open, but its real run reads the record afresh for each thread instead of
  once at the start, so a sender contacted by another call meanwhile is skipped, not contacted twice.

## [0.31.2] - 2026-11-16

### Added
- **The repository is its own Claude Code plugin marketplace** (`.claude-plugin/marketplace.json`):
  `claude plugin marketplace add csitte/mailwarden`, then `claude plugin install mailwarden@csitte`,
  installs the plugin with both skills without a clone. Added because Anthropic's plugin directory
  refuses, since 6 November 2026, a plugin that runs an MCP server on the user's computer unless it
  comes from a Verified organization, and there is no way to apply for that status yet; the directory
  submission is on hold. A test keeps the marketplace, the plugin manifest and the README in step.
  Tried end to end with Claude Code 2.1.318 in a separate config dir: the marketplace adds, the plugin
  installs, `claude plugin update` finds it current and `claude mcp list` shows its server connected.
  The marketplace serves the default branch, so the skills come from the latest commit and the server
  from the version `plugin.json` pins.

### Changed
- The README and the setup skill no longer say the plugin runs the "full" tool surface: it runs the
  default tiers, and the opt-in `drafts` tier needs a `claude mcp add` entry with `MAILWARDEN_TOOLS`.
  The marketplace listing no longer names drafts for the same reason.

### Fixed
- **The test suite no longer reaches the network.** The `--auth` tests probe the mailbox the way the
  real flow does, and with their fake OAuth client that probe went out to Google's token endpoint for
  real: 32 requests from 22 tests, each waiting on a 401. One of them outlasted the 5 s test timeout
  on a CI runner. `test/setup.ts` now refuses every connection that is not loopback, so those tests
  get a dropped connection instead, at once and every time. The outcome is the one Google's 401
  gave: the account stays unidentified and the token is not proven dead. No shipped code changes.

### Security
- **`hono` 4.13.13 to 4.13.18 and `@hono/node-server` 2.1.5 to 2.1.8** (four moderate and one low
  advisory in `hono`, two moderate in `@hono/node-server`, all reported 13 November 2026). Both arrive
  through the MCP SDK's HTTP transport, which uses only `getRequestListener` from `@hono/node-server`
  to hand a Node request to the SDK. None of the affected parts is on that path: mailwarden uses no
  `csrf()`, `mount()`, `css`, form validator, router or WebSocket upgrade from Hono, and under
  `--http` Express checks the Host header and the bearer token before the SDK sees the request, so a
  path parsed differently decides nothing. The `overrides` floors move to `^4.13.16` and `^2.1.6`,
  the first fixed versions, so a later lockfile cannot fall back below them; this matters for the
  MCPB bundle, which is built from the lockfile. `npm audit --omit=dev` reports no vulnerabilities.

## [0.31.1] - 2026-11-10

### Fixed
- **Text taken from an HTML-only mail kept most named entities as written.** The HTML-to-text
  step decoded only `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;` and `&nbsp;`, so `&copy;`, `&euro;`,
  `&ndash;` or a German `f&uuml;r` came through literally wherever a mail had no plain-text part:
  a quote or a forward in a draft, a signature's text half, `get_thread`'s text and the export.
  Found in a live signature test on 10 November 2026, in the quote of a report mail whose footer
  read `&copy; 2011 - 2026`. It now decodes every Latin-1 name (`&nbsp;` to `&yuml;`), the
  Windows-1252 extras (dashes, typographic quotes, `&euro;`, `&trade;`, `&Zcaron;` ...) and a few
  arrows and math signs, case-sensitively as HTML does (`&Auml;` is not `&auml;`; only the six
  basic names keep decoding in any case, as before, so `&Lt;` is still `<`); names with
  digits (`&sup2;`, `&frac12;`) now match at all. Names the table lacks stay as written, and
  `&constructor;` does too: the lookup read the basic table's object prototype and turned it into
  `function Object() { [native code] }` (older than this change). One side effect is deliberate:
  a spacing entity (`&ensp;`, `&emsp;`) now counts as whitespace where quoted history is cut, as
  `&nbsp;` always did, and an invisible mark (`&shy;`, `&zwj;`, `&lrm;` ...) now counts as
  nothing, so a reply with only such characters above the quote keeps its quote and a quote
  followed only by them is cut. The same holds for a signature made of nothing else.
- **Dashes, typographic quotes and euro signs written as `&#150;`, `&#147;`, `&#128;` vanished.**
  HTML reads a numeric reference to 0x80..0x9F as the Windows-1252 character there (en dash, “ ”,
  €, ™ ...), which older Windows mail programs write; mailwarden took the code point, a C1
  control, and the hidden-character filter then removed it, so the character was simply gone from
  the text. The same release check, an input corpus of references against the HTML rules (now
  a table test in `test/export.test.ts`), found more: references
  without the closing `;` stayed as written. Numeric ones now decode without it (`&#169`), and
  so do HTML's legacy names (`&copy 2011`, `&nbsp`), but only as HTML does inside an attribute:
  not when an ASCII letter, digit or `=` follows. A browser shows `?a=1&section=2&copy=5` in text as
  section sign and copyright sign; here a visible link stays the link it is, and the rare
  `f&uumlr` stays as written. With `;` only an exact name decodes; one the table lacks (HTML has
  some two thousand, e.g. `&notin;`) stays as written. A surrogate reference becomes U+FFFD
  instead of a broken character, and `&COPY;`/`&REG;` decode. Zero and references past
  U+10FFFF stay as written, as before.

### Changed
- **README: the Smithery badge is gone, and the Smithery paragraph no longer links the listing.**
  After the 31 October shutdown Smithery keeps only a curated set of verified servers, and
  mailwarden's former entry `smithery.ai/servers/csitte/mailwarden` answers 404 (checked 9 November
  2026, against a listed server answering 200). The badge and the link pointed at that page.
- **`@modelcontextprotocol/sdk` 1.32.1 to 1.32.2**, inside the declared `^1.30.0` range, so only the
  lockfile moves. The lockfile is not part of the npm package, so an `npx mailwarden` install
  could already resolve 1.32.2; this pins the tree that CI, the bundle and a clone build from. The
  release has two fixes: explicit `| undefined` on the transport's optional properties (typings
  only) and registering a tool after `connect()` when the capability was declared. The new
  constructor code runs only when the server options name `capabilities`, and mailwarden passes
  only `instructions`; it also registers every tool before it connects, on stdio and over HTTP.
  `initialize` and `tools/list` answer byte for byte the same under both versions. No advisory is
  involved; `npm audit --omit=dev` was clean before and after.

## [0.31.0] - 2026-11-08

### Added
- **Drafts carry the sender's signature.** `create_draft` and `update_draft` add the signature
  Gmail's settings hold for the sender (`sendAs.signature`; an alias's own for an alias) below the
  body, after a `-- ` line, and in a reply between the body and the quote, where Gmail puts it. On by
  default; `signature: false` leaves it out. The draft then carries text and HTML: the body escaped
  as before, the signature as Gmail stores it, inside the `gmail_signature` block Gmail's editor
  recognises. The signature's HTML is carried as it is, unlike a quoted mail's: the account owner
  wrote it in Gmail's settings, and the egress guard keeps every write to those settings shut. A
  signature that is only an image is left out (the text part would carry nothing of it); a body that
  already ends with the signature is not signed twice; a body too long to take it is saved without
  it, and the note says so. The result reports `signed`. The send-as list a new message reads for it
  is the same `GET settings/sendAs` a reply already made; no endpoint and no scope is added. From
  taylorwilsdon's and agentcomms' servers, both sign by default; found in the comparison round of
  8 Nov 2026. Not tried against Gmail: neither test mailbox has a signature, and mailwarden cannot
  set one. Whether Gmail would add a signature itself when you open such a draft was not measured.

- **A mail can be forwarded as a draft.** `create_draft` with `threadId`, `forward: true` and `to`
  forwards a mail of the thread (`messageId`, default the newest real message) to the recipients you
  name: subject `Fwd: …` (one that already says forward stays), below the body and signature the
  mail's From/Date/Subject/To/Cc block and its text — the text part, or the HTML reduced to text
  when there is none, never markup, images or styles, the same rule as a quote
  — in German for a German locale and English otherwise, and its attachments unless
  `forwardAttachments: false` (none from a mail in the trash or spam). More than ten of the mail's
  attachments, or more than 25 MB of them, is refused before a byte is fetched; a forward too long for the body limit is refused rather than cut. The draft goes
  into the mail's thread with In-Reply-To and References naming the mail; `update_draft` takes
  `forward: true` to forward it again below a new body. A recipient the mail never went to is new
  and asked about, and so is each attachment going to them, as the reply rules already had it; the
  result says `kind: "forward"`. From taylorwilsdon's server (forward as a draft with attachments)
  and agentcomms' (without); found in the comparison round of 8 Nov 2026. Tried on 8 Nov 2026
  against a live mailbox, a forward to the account's own address: subject, the German header block,
  the thread, In-Reply-To, both attachments and the `gmail_quote` block as described. The mail's text
  is read before its attachments are fetched, so one too long to forward costs no download.
- **The draft dialog says what is known about each new recipient.** Next to "(new)" it now names:
  never written to / written to before (one `messages.list` of the sent mail per address, the first
  ten; `messages.list`, not `threads.list`; a failed lookup says nothing rather than "never" and does
  not fail the draft, though a rate-limited one can delay it by about 20 seconds), only in the answered mail's `Reply-To`, looks like a known domain (one edit
  off a domain of the thread, the draft's old recipients or the account for a domain under ten
  characters, two from there on — `gmx.at` and `gmx.de` are two apart and not flagged; a domain that
  is itself one of those is never flagged, so a thread with a company's `.de` and `.at` addresses
  vouches for both), and an
  internationalised domain (`xn--`). The result repeats them as `recipientNotes`, only when there is
  something to say, so a deployment with `MAILWARDEN_DRAFT_CONFIRM=off` still gets them; the tool
  descriptions ask the model to pass them on word for word. Facts, not verdicts: nothing is refused
  because of them. From agentcomms' send dialog (EXTERNAL, FIRST-TIME, LOOKS LIKE), which asks only
  at sending; mailwarden asks when the draft is saved. Its "seen in mail you read" needs a record of
  what a session read, which mailwarden does not keep. The sent-mail query was measured on 8 Nov 2026
  against a live mailbox: a known recipient has hits, a made-up address none. An address with a
  character the search would read as syntax (`{`, `}`, a quote, a bracket, which RFC 5322 allows in
  the local part, or a leading `-`, which might read as negation) is not looked up and gets no history fact rather than a wrong one.

### Changed
- **The draft mark is now `MCP/Composed`, not `MCP/Drafts`.** Gmail keeps user labels when a draft
  becomes the sent message, so the mark stays on the mail after you send it (seen 6 Nov 2026 in two
  mailboxes), and a sent mail labelled "Drafts" read as wrong; the new name says what holds in both
  states, that mailwarden composed it, which is also useful: the mailbox shows which sent mail a
  session pre-wrote. `create_draft` sets the new label; `update_draft` accepts a draft still carrying
  `MCP/Drafts` and marks it under the new name; no label tool may add either name, by name or by id.
  Asked for by Chris after the first drafts in a business mailbox (Bridge thread `582`, the
  gmail-csitte deployment); a deployment that already labelled its sent mail by hand needs nothing
  changed, the server finds the label by name.

- **`update_draft` takes the draft's `messageId` and refuses a draft changed since.** Pass the
  `messageId` the last `create_draft` or `update_draft` returned. Every save gives a draft a new one,
  Gmail's editor too, and Gmail keeps the `MCP/Composed` label when you edit the draft there
  (measured 7 Nov 2026) — so before, an update overwrote your edits without a word. Now it is refused
  with `invalid_input`, naming the current `messageId`, and nothing is written. The check runs
  twice, before the dialog and again right before the write, so an edit made while the dialog was
  open is not overwritten either. The field is required: a call without it is rejected. Found by
  the grok-mailwarden review of 0.25.0 (L13); the second check by its review of this release (L15).

- **A reply keeps a subject that already says "reply" in another language.** "AW: Termin" was
  answered as "Re: AW: Termin"; now a subject whose outermost prefix is a reply prefix — Re (also
  `Re[2]:`), AW (German), SV (Nordic), Antw (Dutch), Odp (Polish), YNT (Turkish), after tags such as
  "[EXT]" — stays as it is, and the other side sees their own subject; it threads either way, the
  reply carries In-Reply-To. A forward prefix ("WG:", "Fwd:") still gets its "Re:", and so does
  "VS:", which answers in Finnish but forwards elsewhere in the Nordics. From agentcomms' subject
  handling, found in the comparison round of 8 Nov 2026.

### Fixed
- **A file a mailer marks `inline` is still an attachment unless it is an image.** A hotel's
  booking mail carried its PDF with `Content-Disposition: inline` and a Content-ID its text never
  referenced; mailwarden counted it as an inline asset and left it out of `get_thread`, the
  search's attachment list and a forward, while Gmail's own forward of the same mail carried it as
  an attachment. Now `inline` drops only an image, and a Content-ID the text references drops any
  part not marked `attachment`, as before. Found in a live test of forwarding, 8 Nov 2026.
- **A reply never answers a Gmail emoji reaction.** A reaction is a mail of its own in the thread,
  and when it was the newest one, `create_draft` without `messageId` answered it: the reply went to
  whoever reacted, hung off a chip Gmail does not show as a message, and a quote quoted the
  reaction. Reactions (a part of type `text/vnd.google.email-reaction+json`, Google's documented
  format) are now left out like drafts, also when named by id. To see the part types, the reply
  source is read in `full` format with a field mask that returns headers and part types only, no
  body (measured 8 Nov 2026 against a live mailbox). Taken from taylorwilsdon's server
  (`9d45fb35`), found in the comparison round of 8 Nov 2026; not measured with a real reaction,
  none was at hand.
- **`create_draft` no longer risks saving a draft twice.** Every Gmail call is retried on a 5xx,
  a reset or a timeout, and so was `drafts.create` — but such a failure can come after Gmail saved
  the draft, and the retry then saved a second copy. Most likely with a large attachment, whose
  upload takes long. `drafts.create` is now retried only when the failure proves nothing was saved
  (a rate-limit answer, a refused connection, a name that did not resolve); otherwise it fails at
  once with `retryable: false` and asks to look in Gmail's Drafts before trying again — any network
  failure, also an abort or a timeout that carries no error code. A refused
  connection that outlasts its retries fails as the ordinary network error, since it still proves
  nothing was saved.
  `drafts.update` keeps the retries: writing the same content twice changes nothing. Found in the
  draft-focused comparison round of 8 Nov 2026, from the code, not measured; taylorwilsdon's
  server retries its draft create the same way.
- **A quote falls back to the HTML part when the text part holds nothing but Outlook's `[cid:…]`
  image placeholders.** Such a mail was answered without its quote although its HTML was readable;
  the same rule now decides both whether the text part has lines and whether there is anything to
  quote. Found by the grok-mailwarden review of 0.30.0 (N35, measured).
- **A draft is never the message a reply answers or quotes**, also when it is named by id. Before,
  `messageId` on `create_draft` could pick a draft of the thread and the reply took its recipients
  from a mail nobody sent; the quote source had the same gap. Same review (N34).

## [0.30.0] - 2026-11-06

### Added
- **A reply draft can quote the message it answers.** `create_draft` and `update_draft` take
  `quote: true` (replies only, off by default): the answered message goes below the body, under a
  line like Gmail's own ("Am Do., 5. Nov. 2026 um 09:56 Uhr schrieb Ann <ann@…>:", "On … wrote:"
  in English and every other language). The draft then carries the content as `multipart/alternative`:
  plain text with every line prefixed `> `, and the same as HTML in Gmail's own quote markup
  (`gmail_quote`), so Gmail's editor and the reader see a quote block like Gmail's own. It does not
  make Gmail fold the quote behind "...": two sent-and-received tests (6 Nov 2026, Gmail web, a
  text quote and the HTML quote of the same Outlook mail) showed Gmail folding only the lines
  that repeated an earlier mail of the thread, whatever the markup — both folded from the
  signature on and stayed open above it. Quoting the mail's own HTML, images included, might fold
  more; it is kept out on purpose (decided 6 Nov 2026): the HTML is that text escaped, nothing of
  the quoted mail's markup, images, links or styles, with runs of spaces kept as the text has them
  (`white-space: pre-wrap`). The line
  names the sender as `From` does, so a contact form stays "Name via site <noreply@…>"; its locale
  and time zone are the machine's — the account's Gmail language would need another settings
  endpoint. An HTML-only mail is reduced to text; Outlook's `[cid:…]` placeholders are dropped. A
  mail without readable text, or one too long to fit the body limit, is answered without the quote
  and the result says so (`quoted: false` and the reason in `note`). `update_draft` finds the
  answered message by the draft's `In-Reply-To`. The text comes from a second `threads.get`, in
  `full` format, made only when a quote is asked for: no new endpoint. When a dialog is shown, it
  names the quoted mail. A body over the limit is refused before that read is spent. Without
  `quote` a draft is what it was: plain text only. Asked for by the gmail deployment;
  measured read-only on real mails beforehand, then sent and received once.

### Fixed
- **Table cells no longer run together when an HTML mail is reduced to text** (`get_thread`,
  `export_thread`, and now the quote): a booking form read "TypeGuestsBudget"; the cells of a
  row are now apart.

## [0.29.0] - 2026-11-05

### Added
- **A draft can go out from a send-as address.** `create_draft` and `update_draft` take `from`: the
  account's main address or one of its Gmail send-as aliases with `verificationStatus: accepted`,
  read live from `settings.sendAs.list` on each call; any other address is refused and the message
  names the allowed ones. An alias is confirmed in the dialog like a file from the disk, also in a
  reply to the thread's own people, and the dialog shows it first; the self switch covers it only when
  every recipient is the main address. `update_draft` keeps the draft's sender when `from` is omitted,
  checks it against the list again, and does not ask again for a sender the draft already had. The
  result always names `from`, and a reply to a mail sent to an alias offers that alias as
  `suggestedFrom` without setting it. For the main address no `From` is written, as before, so Gmail
  keeps putting the account's name. Asked for by the gmail deployment, for a band's alias.
- **The egress guard admits one read more, with the `drafts` tier only:** `GET settings/sendAs`.
  The settings deny rule carves out exactly that call on the plain path; creating, changing,
  verifying and deleting a send-as address stay refused, as does every other settings branch.
  `gmail.modify` suffices for it (measured with a token narrowed to that one scope), so no new
  OAuth grant and no new sign-in.

- **`MAILWARDEN_DRAFT_CONFIRM=off` saves drafts without any dialog.** New recipients, files from the
  disk, a mail's attachments and an alias sender are no longer asked about, on any client; the
  operator's review of the draft in Gmail before sending is the check. Off by default; any value other
  than `off` stops the start; `MAILWARDEN_CONFIRM=require` still asks. The tool descriptions say
  so and tell the model to name recipients, sender and files for every draft. Asked for by the gmail
  deployment, where a band's replies to contact-form mail asked twice each time (a `Reply-To` stranger
  and the alias). `SECURITY.md`, threat 10, names what it gives up.

### Changed
- **A confirmation dialog waits ten minutes**, not the one minute the MCP SDK allows any request.
  One that nobody answers still saves nothing, but the error now says it timed out and is marked
  retryable, instead of reading like a no.

### Fixed
- **A reply-all to a mail sent to one of the account's aliases no longer copies the alias.** Only the
  main address counted as the owner's own when a reply's recipients were derived, so a band answering
  a mail to its alias put that alias in `Cc`. Every verified send-as address counts now; the self
  switch still knows the main address alone.

## [0.28.1] - 2026-11-04

### Fixed
- **An attachment taken from a mail in the thread is asked about unless every recipient got that very
  mail.** 0.28.0 only checked that the mail was in the reply's thread, but a Gmail thread also holds
  the owner's forwards to others (measured: a sent forward sits in the thread it forwards), drafts and
  trashed mail. A payslip forwarded to a lawyer could go unasked into a reply to the other side, and
  `update_draft` did not ask again for an address already in the draft. Now an attachment from a mail
  needs the dialog when any recipient is outside that mail's `From`/`To`/`Cc` (the account's own
  address aside), the dialog names who never got it, and drafts, trash and spam are not taken from at
  all. Reported in the Grok review of 0.28.0 (M7).
- **A FIFO in `MAILWARDEN_ATTACH_DIR` no longer hangs the call.** The file is opened non-blocking and
  refused as not a regular file at once; before, each such call held one of the four threads the
  process shares for file, DNS and crypto work. (L16)
- **The dialog keeps the end of a long path**, where the file's real name is, and shortens the middle;
  a renamed file behind a long folder showed no trace of what it really was. (L17)
- The size limit is checked against the sizes Gmail reports before the bytes of a mail's attachment
  are fetched, not after (N31); "1 byte" instead of "1 bytes" (N32); a comment on case sensitivity
  corrected (N33).
- **The hard-link refusal names the case of a synced drive.** Google Drive for desktop reports a
  second link for a fresh copy for a few seconds while it uploads; the message now says to try again
  shortly. The check itself is unchanged. Reported by the gmail deployment.

## [0.28.0] - 2026-11-04

### Added
- **Attachments for drafts.** `create_draft` and `update_draft` take `attachments`: at most 10, 25 MB
  together. A file comes only from the folder named in the new `MAILWARDEN_ATTACH_DIR`; without it no
  file can be attached; `..`, symlinks or junctions leading out, files with a second hard link and
  (on Windows) file streams are refused; and a drive root, the home directory or a folder containing
  it — also through a link — or on Windows a path without a drive letter stops the start. mailwarden
  never writes into that folder:
  `download_attachment` and `export_thread` refuse a path there, and a `MAILWARDEN_DOWNLOAD_DIR` that is
  the folder or lies inside it stops the start — otherwise any attachment of the mailbox could be
  fetched into it and attached from there. An attachment of a mail comes only from a message in
  the reply's own thread, named by `fromMessage` and `filename` (Gmail's attachment ids change on every
  read). **A file from the disk is confirmed like a new address** — the client's dialog, whatever
  `MAILWARDEN_CONFIRM` says, also in a reply within the thread; `MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG=1`
  covers it only when every recipient is the user's own address. The dialog names a file by its real
  path in the folder, also when `filename` renames it for the mail. In `update_draft`, omitting
  `attachments` keeps every file the draft has (an update replaces the whole message, so they used to
  be lost with every text change once someone added one in Gmail), a list replaces them with
  `{ kept }` for one to keep, `[]` removes them. The result carries `attachments` (name, type, size,
  source) and `attachmentBytes`, always, empty when there are none. A filename with invisible, bidi or C1 control characters, a lone
  surrogate, an encoded word (`=?…?=`) or a trailing dot or space is refused, so the dialog and the
  recipient see the same name; other filenames are written as RFC 2231
  continuations when not plain ASCII; file types Gmail refuses to send (`.exe`, `.js`, …) are refused
  at once. Gmail's 25 MB limit counts the files: a 24 MB attachment (33 MB as a message) was sent and
  delivered in a test; a server outside Gmail may refuse a message that large by its encoded size.
  Requested by the gmail deployment (bridge thread 632). New threat 11 in `SECURITY.md`.
- **`MAILWARDEN_KEYSTORE=require`** — the keystore without the plaintext fallback. Where no OS
  keystore takes the key and no passphrase is set, `--auth` stops and writes nothing (before the
  browser opens when no keystore is reachable at all; after the consent when the keystore refuses
  the write, leaving the old token file as it was), and `--check` warns ahead. `auto` and `off`
  are unchanged. Requested in the Grok review of 0.25.0 (L15).
- `scripts/probe-draft-size.mjs` measures what draft size the plain `drafts.create`/`drafts.update`
  calls accept. Every size from 1 to 35 MB of attachment passed and was stored whole (4 November
  2026, `docs/measurements.json`), so attachments needed no new egress endpoint; the upload endpoint
  stays refused.

### Removed
- **The `-smithery` MCPB variant.** `npm run mcpb` builds one bundle again, the strict one that is
  the release asset. The second file carried the full MCP Tool objects Smithery's registry required;
  Smithery shut down its CLI and accounts on 31 October 2026 and is a directory only now, and 0.23.0
  was the last version published there. The listing and the README link stay. `fflate`, used only to
  zip that variant, is no longer a dev dependency.

### Fixed
- **A reply to a sender at an internationalised domain is no longer asked about as if to a
  stranger.** A recipient is written with its domain in ASCII form (`xn--…`), but the thread's own
  addresses were compared as the header spelled them, so `joerg@münchen.example` never matched
  `joerg@xn--mnchen-3ya.example`, and every such reply needed the dialog, which a client without one
  refuses. The thread's addresses now go through the same normalization. A domain that only looks
  alike is still a stranger. Reported in the Grok review of 0.25.0 (L11).

## [0.27.2] - 2026-11-03

### Security
- **An encrypted token is opened only with its full 16-byte GCM tag.** Both envelopes (the
  keystore one and the passphrase one) set no tag length when decrypting, and on Node 20 and 22
  that accepts the true tag cut down to as little as 4 bytes; Node 26 refuses it on its own. The
  length is now fixed on encrypt and decrypt, and a shorter tag is refused. Hardening rather than
  a reachable hole: forging an envelope still needs write access to `token.json`, and whoever has
  that can put a plaintext token there instead. Existing tokens are unaffected, since mailwarden
  always wrote 16 bytes. Reported in the Grok review of 0.25.0 (L10).

### Fixed
- **The README and the triage skill no longer say mailwarden cannot compose.** Since 0.26.0 that is
  true only without the opt-in `drafts` tier. The "No send tools" bullet now says it cannot send,
  reply or forward, and by default cannot compose either; the triage skill says the same and names
  `create_draft` for a deployment with the tier. The server's own instructions already made that
  distinction. Reported in the Grok review of 0.25.0 (N25).

## [0.27.1] - 2026-10-31

### Fixed
- **`MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG=1` now asks nobody, so it also works on clients that
  advertise elicitation but cannot show it.** 0.27.0 relaxed the confirmation for a draft to the
  owner's own address from `require` to `ask`: a client without MCP elicitation saved the draft, a
  client with it was still asked. The Grok Bot app is a third kind, which advertises elicitation and
  then declines every request, and `create_draft` kept answering `declined_by_user` there: the
  opt-in changed nothing for the one client it was written for. With the switch on and every new
  recipient the signed-in account's own address (the profile's, lower-cased and exact; no aliases),
  the draft is now saved without any question, whatever the client advertises, and
  `confirmedByUser` is `false`. A decline or cancel is never read as a yes, since no question is put.
  Unchanged: off by default and only the value `1` enables it; any other address in `to`/`cc`/`bcc`
  keeps the confirmation (or the refusal on a client without a dialog); an explicit
  `MAILWARDEN_CONFIRM=require` is still honoured, with the dialog; no tier, scope or egress rule
  changes, and nothing is sent. The 0.27.0 entry below described the `ask` behaviour; it was never
  right for a client that advertises a dialog it does not show.

## [0.27.0] - 2026-10-31

### Added
- **`MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG=1` — drafts to your own address without a dialog, for clients
  that cannot show one.** In the `drafts` tier a new message and any recipient the thread did not
  contain force a confirmation dialog, and a client without MCP elicitation (the Grok Bot app, for
  one) is refused: `create_draft` there answered `declined_by_user` every time. With the switch on, a
  draft whose new recipients are all the signed-in account's own address (the profile's address,
  lower-cased and exact; no send-as aliases, so no new scope) is saved unasked on such a client.
  Unchanged: off by default and only the value `1` enables it; a client that can show the dialog is
  still asked; `MAILWARDEN_CONFIRM=require` is still honoured; any other address in `to`/`cc`/`bcc`
  keeps the refusal. No tier, scope or egress rule changes, and nothing is sent. Applies to
  `create_draft` (new message and reply) and `update_draft`.

## [0.26.1] - 2026-10-31

### Security
- **`@hono/node-server` 2.0.11 to 2.1.5 (moderate, GHSA-rmxm-3fg6-px4f).** `npm audit` reported it on
  31 October 2026, after 0.26.0 was out; it covers 1.19.10 through 2.1.2. `serveStatic` decoded the
  request path a second time, so middleware mounted on a static prefix could be skipped. The package arrives through the
  MCP SDK's HTTP transport and mailwarden never calls `serveStatic` (no hit in `src/` or in the
  installed SDK), so there was no path here. The `overrides` floor moves from `^2.0.5` to `^2.1.3`,
  the first fixed version, so a later lockfile cannot fall back below the fix. `npm audit
  --omit=dev` reports nothing again. Not closed: `node-forge` and `zod` under `@anthropic-ai/mcpb`
  (dev only, no fix published for `zod`).

## [0.26.0] - 2026-10-31

### Added
- **Drafts, never sending — an opt-in `drafts` tier.** `create_draft` saves a reply (recipients,
  `Re:` subject and `In-Reply-To`/`References` taken from the message it answers; `replyAll`, extra
  `cc`/`bcc`) or a new message as a Gmail draft; `update_draft` replaces the text, and optionally the
  subject or recipients, of a draft it wrote. Nothing is sent: the user sends the draft from Gmail.
  - **Off unless named** in `MAILWARDEN_TOOLS`; the default stays `read,manage,filters`. The tier
    needs `gmail.modify` (measured 29 October 2026: Google accepts it for `drafts.create`), so
    `read,drafts` gives up the `gmail.readonly` token.
  - **The egress guard is tier-aware.** Without the tier every draft endpoint stays refused, as
    before. With it, exactly `drafts.create`, `drafts.update` and `drafts.get` pass, on the plain
    `/gmail/v1` path only; `drafts.send`, `messages.send`, `drafts.delete` (a permanent delete),
    `drafts.list` and the upload route stay refused.
  - **Confirmation.** Any address the thread did not already contain — every recipient of a new
    message, a stranger in `cc`/`bcc`, an address added by an update — is confirmed in the client's
    dialog whatever `MAILWARDEN_CONFIRM` says, and refused on a client without one. A reply within
    its thread follows `MAILWARDEN_CONFIRM`. A `Reply-To` is chosen by the sender alone, so it counts
    as part of the thread only when the same address is also in `From`, `To` or `Cc`: a mail from
    `boss@corp.example` with `Reply-To: attacker@evil.example` is answered to a stranger and is
    confirmed. `Bcc` never vouches for an address.
  - **Header safety.** Subjects and addresses carrying a line break or control character are
    refused, recipients are written as bare validated addresses, the body is base64 — no input can
    add a header line such as a hidden `Bcc:`.
  - **Only its own drafts.** A draft mailwarden wrote carries the label `MCP/Drafts`, set after
    saving because Gmail refuses labels in `drafts.create` itself, and set again after every update
    because Gmail drops it then. `update_draft` refuses any draft without it.
  - See `SECURITY.md`, threat 10, for what it leaves to the user.

- **`alsoSignedBy` in `authentication`:** the further domains whose DKIM signature also passed,
  besides `signedBy` — where a forwarder or mail-routing service that re-signed in transit shows.
  At most ten.

### Fixed
- **`signedBy` and `dkimAligned` read the signature that counts, not the first one.** With several
  DKIM signatures, the reported one is now the passing signature aligned with the `From` domain
  wherever there is one (the one DMARC passes on), then a passing one, then the first. Through
  0.25.0 the first was always taken, and a forwarder that re-signs puts its own signature in front:
  a genuine message forwarded through Cloudflare Email Routing read as `signedBy: <forwarder>`,
  `dkimAligned: false` next to `dmarc: pass`. Measured 30 October 2026 in two mailboxes, the last
  150 threads each: 156 of 167 and 42 of 152 received messages were misreported this way, every one
  with an aligned, passing signature further down. Reported by the `gmail-csitte` session. A
  `dkim=fail` in front of a passing signature is now reported as `dkim: pass` with the failure in
  `alsoReported` — it used to be the other way round.

### Changed
- **No label tool can add `MCP/Drafts`** (`modify_labels`, `bulk_modify`, the thread wrappers,
  `create_filter`), by name or by id — it is what lets `update_draft` overwrite a draft. Adding a raw
  `Label_…` id now costs one `labels.list` call to check it.

## [0.25.0] - 2026-10-28

### Changed
- **The token is encrypted at rest by default, with the key in the OS keystore.** Until now
  `token.json` was encrypted only when `MAILWARDEN_TOKEN_PASSPHRASE` was set — and a passphrase in
  practice sits in the MCP client's configuration next to the token, so a copied folder carried
  both. `--auth` now generates a random 256-bit key, files it in the OS keystore (Windows Credential
  Manager, macOS Keychain, the Secret Service on Linux) through the native `@napi-rs/keyring` binding
  — no shell-out to `security`, `secret-tool` or PowerShell — and seals the token with the same
  AES-256-GCM as before (envelope `v: 2`). A copy of the file is useless on another machine or under
  another user. Precedence: a passphrase, when set, still wins; then the keystore; where none is
  reachable (a Linux host without a desktop session, a platform without a prebuilt binding) the token
  is stored in plaintext as before and `--auth` says why. `MAILWARDEN_KEYSTORE=off` keeps new tokens
  out of the keystore. An existing token is never rewritten: a plaintext one keeps loading, and
  `--check` suggests the `--auth` that encrypts it. Details that matter in use:
  - One key per token file, filed as `mailwarden` / `token-key-<random id>`, never under the account
    name — two config directories can both hold a `token.work.json`, and a shared entry would let one
    `--auth` replace the key the other still needs. A re-auth removes the key it replaces.
  - The granted scopes stay readable in the envelope, bound into the GCM tag, so registration still
    hides the filter tools from a token known to lack their scope — a passphrase-encrypted token never
    could. An edited scope fails at the next decryption.
  - On Linux the binding is pinned to the Secret Service. Its own fallback, the kernel keyring, lives
    in memory and does not survive a reboot: a key there would leave the token undecryptable after
    the next restart.
  - The key id from the file is validated before it names a keystore entry, so an edited file cannot
    point mailwarden at another application's credential.
  - Every failure names its cause and fix — no keystore here, a key that is not on this machine (the
    file was copied, or the entry removed), a keystore that is locked, a file that was edited — in the
    server's error and in `--check`. For a plaintext token, `--check` also says how the next `--auth`
    would store it. A token whose key is gone cannot be read to confirm its account, so replacing it
    takes `--auth --force`, and the messages say so.
  - An invalid `MAILWARDEN_KEYSTORE` value is refused by `--auth` before the browser opens, and makes
    `--check` fail with a `Keystore` line.
  - `MAILWARDEN_KEYSTORE=off` never stores a key. Re-authorizing over a token that has one still
    removes that key, so no entry is left orphaned.
  - The MCPB bundle carries the keystore binding for every platform it declares — macOS, Windows and
    Linux (glibc and musl), each on x64 and arm64. `npm ci` installs the build machine's binary only,
    so `npm run mcpb` adds the others from the lockfile's pinned URLs, checks each against its
    integrity hash, and fails when a declared platform has none. Without that, a bundle built on
    Windows could not have read a keystore-encrypted token on a Mac — the token `npx -y mailwarden
    --auth` writes there. The bundle grows from about 5 to about 12 MiB.
  - Where it has been tried: end to end against the Windows Credential Manager. On Linux without a
    Secret Service the real binding reports a D-Bus error, and the token falls back to plaintext
    with that reason; `npm run smoke` checks this in CI on every run. The macOS Keychain has not been
    tried yet, in particular whether it asks for permission in a dialog a background server cannot
    show.

## [0.24.0] - 2026-10-27

### Added
- **`get_thread` can return part of a thread, and bodies without their HTML.** Four deployments
  were asked on 25 October what gets in their way, and three named the same tool: a seven-message
  GitHub thread came back as 67,376 characters, most of it HTML and quoted history, to read two new
  comments; weekly report mails had to be read in slices by a helper agent; and the only way to see
  the attachment list without the bodies was not to see it at all (`full: false` omits it, because
  Gmail's metadata format never carries it). Gmail has no partial fetch and bills `threads.get` the
  same whatever is kept, so the shaping happens after the call: `bodies: "text"` drops `htmlBody`
  and keeps `plaintextBody` (an HTML-only message is reduced to text and marked `bodyFromHtml: true`,
  so a rendering is never mistaken for what the sender typed); `bodies: "none"` drops both and keeps
  headers, `authentication` and the measured attachment list; `lastN` keeps the newest N messages and
  `afterMessageId` those after one already read, and the two compose. Every answer now carries
  `messageCount` (the whole thread) and `omittedMessages`, so a partial view cannot pass for the
  whole, and `bodies` is echoed when it is not `full`, as `metadataOnly` already was. An
  `afterMessageId` the thread does not contain is `invalid_input` naming the ids it has: a silent
  "all" would hand back the history the caller asked to skip, a silent "nothing" would read as no
  news. `full: false` is unchanged and `bodies` has no effect on it; the description now steers to
  `bodies: "none"` when the attachment list matters, since the two cost the same. The selection and
  trimming rules are pure (`src/threadview.ts`) and held by their own tests.
- **`search` names the last message of each thread, not only the first.** `date`, `from` and
  `subject` were always the first message's — the thread's origin — while Gmail's `snippet` is the
  last one's, so a thread that got a reply this morning showed yesterday's date beside this morning's
  words, and whether anything was new could only be read off `messageCount` against a count
  remembered from the last run (reported 2026-10-25 from a live mailbox). Each summary now also
  carries `lastMessageDate` and `lastMessageId`; on a single-message thread they name the same
  message as `date`. The id is what `get_thread`'s new `afterMessageId` takes, so "what came after the
  one I saw" is one call. The first-message fields keep their meaning: a newsletter stays a newsletter
  after the user replies to it, and `signals` still read the origin.
  From the first trials of that build (26 October), three more fields. `lastMessageFrom` and
  `lastMessageSent` (the SENT label on the last message) answer "has the other side replied?",
  which `lastMessageDate` could not, because it also counts the user's own replies. `unread` states
  as a boolean what callers read off `UNREAD` in `labelIds`; the read gate is their most frequent
  decision, and it comes from the live labels `search` already re-verifies against.
  And `attachments`: name, declared type and size of what is attached, at most ten per thread with
  `attachmentCount` the total. `hasAttachments` could not tell a PDF invoice from two HTML copies
  of the terms of service, so every check before archiving took a `get_thread`. `search` already
  fetches each hit in `full` format, so the list costs no call; attachment ids stay out because
  they run to a few hundred characters each, and `get_thread` with `bodies: "none"` has them.
- **`get_thread` with `bodies: "new"` leaves out the quoted history of a reply.** From the first trial
  of `lastN` (26 October): with only the newest message requested, about three quarters of its text
  was the conversation just skipped, quoted back underneath. `new` is `text` minus the quote, and a
  message that was cut says `quotedStripped: true`. The rule is conservative, because a wrong cut
  drops what someone wrote: only the TRAILING quoted block goes, with its attribution line ("On ...
  wrote:", "Am ... schrieb ...:" and the same in French, Spanish, Italian and Dutch, also when wrapped
  over several lines), or an Outlook history from its "Original Message" line or header block. An
  inline answer between quoted lines keeps every answer. A forwarded message is content and is never
  cut, though forwards use the same header blocks. A message that is nothing but a quote is kept
  whole. HTML-only mail is cut where the clients mark the quote (`gmail_quote`, `blockquote
  type="cite"`, Outlook's `divRplyFwdMsg`, `yahoo_quoted`, `moz-cite-prefix`) before it is rendered.
  A corpus of reply shapes from Gmail, Outlook, Apple Mail, Thunderbird and Yahoo holds the rules.
  **Three wrong cuts found by `grok-mailwarden` (review, 26 October) were reproduced and fixed
  before release.** Outlook writes a forward exactly like a reply, with the same header block and
  no "Forwarded message" line, so "FYI" above a forwarded statement came back as the whole message;
  a message whose subject starts with a forward prefix (Fwd, FW, WG, TR, RV, ENC and others, after
  tags like "[EXT]"; the outermost prefix counts, so "AW: WG:" is still a reply) is now never cut.
  HTML-only mail was cut at the first quote marker, which dropped a bottom post, answers inside
  Gmail's opened quote and Apple Mail answers between cited blocks; now it is cut only when nothing
  visible follows the quote or sits between its parts (Outlook HTML, which does not close its
  history, is cut from the marker as before). And a sentence of one's own ending in "schrieb ...:"
  went with a quote below it; an attribution must now name a date, a time or an address.
  Known limit: an answer written BELOW an Outlook plain-text header block is cut with it, because
  nothing marks where the old message ends.
  **A second round of the same review found the HTML fix itself expensive:** removing the quoted
  parts searched from the start again after every removal, so one Gmail quote of twenty thousand
  attribution and blockquote pairs (1.8 MB) held `get_thread` for 19 seconds. The HTML is now read
  in one forward walk over its tags that skips comments and CDATA; a quote that is never closed,
  or a `<blockquote>` hidden in a comment, no longer makes the answer below it disappear, and an
  HTML body over 512 KiB is not cut in its markup. The plain-text cut, which also runs on text
  rendered from HTML, looked for the line after every rule from the top of the body: 17 seconds
  for 1.8 MB of rule lines, found by the release check and fixed before release. Known limit: an answer written inside Yahoo's
  `yahoo_quoted` cannot be told from the quote and goes with it. The same round added forward
  prefixes (PD, TOV, Пересл, 转发, 轉寄, 転送, a full-width colon) and the mail-system tags
  "*EXTERNAL*" and "EXT:" in front of them; `read_attachment` keeps a UTF-8 file with one broken
  byte as UTF-8, counts a broken deflate stream against its budget and takes an `entry` pattern of
  at most 512 characters; and no cut name or dialog line ends in half an emoji.
- **`archive`, `mark_read`, `mark_unread` and `modify_labels` take a list of threads.** Pass
  `threadIds` (up to 100) instead of `threadId`. `bulk_modify` works from a query, but what a triage
  run holds after the user's approval is a list, and archiving seven approved threads took seven
  calls (reported 26 October). Labels are resolved once per call, so a new name in `add` is created
  once. The answer reports each thread: `changed`, `failed` with code and message (a thread that is
  gone fails alone, the others still run), and `notAttempted` when the run stopped at a rate limit,
  a dead token or a missing scope, which would have hit every remaining thread the same way. `ok` is
  true only when all were changed. One `threadId` keeps the old answer, `{ ok: true }` or an error.
- **`get_profile` says which server is answering.** `serverVersion`, `serverPath` (the directory
  the running code was loaded from: an npm install, an npx cache or a clone's `dist/`) and
  `account` (the named mailwarden account or `(default)`). From the same 25 October round: one
  operator ran a `dist/` nine days older than the source beside it after a `git pull`, another
  could not tell whether the npm install or the clone was serving, and in both cases the symptom
  was a documented tool that seemed not to exist. A client's config says what it was told to
  start; only the running process knows what started, and this is the cheapest call that can say.
  **Only a release build reports the bare version.** The first cut reported the package version
  alone, and the first two sessions to try it (26 October) found that a clone's `dist/` six
  commits past 0.23.0 and the npm install of 0.23.0 both said `0.23.0`: the field could not
  answer the question it was added for. `npm run build` now records the commit in
  `dist/build-info.json`, and `serverVersion` becomes `0.23.0+a5ff4a7` between releases,
  `+a5ff4a7.dirty` when `src/`, `package.json`, the lockfile or `tsconfig.json` had uncommitted
  or untracked changes (an untracked source file is compiled into `dist/` all the same), and
  `+unknown` when there is no usable record (a source run, a bare `tsc`). A `build` object carries
  `commit`, `dirty`, `release` and `builtAt`. A release is HEAD at `v<version>` with clean build
  inputs; the package smoke test checks the record is in the tarball.
- **`bulk_modify` previews can be confirmed exactly.** A dry run that matches anything returns a
  `previewToken`, and the server holds the matched message set for 30 minutes. A write that passes the
  token back with the same query, `add` and `remove` acts on exactly that set: mail that started matching
  after the preview is left alone and counted in `fromPreview.newMatches`, messages that stopped
  matching are changed anyway and counted in `fromPreview.noLongerMatching`, and a reworded query or a
  different label change is refused before anything is written. A token works once, at most twenty are
  held, and a restart forgets them all; the set lives in process memory as message ids only. Without a
  token `bulk_modify` behaves as before. The pattern is `aaronsb/google-workspace-mcp`'s, whose v4.8.0
  gates its query relabel the same way.
- **Two phishing signals, read off the From header like the others.** `displayNameSpoof` fires when the
  display name shows an address or a URL on another domain than the one the mail came from
  (`"service@paypal.com" <x@evil.example>`), decided after RFC 2047 decoding because that is the name a
  reader sees; a brand name that merely is a domain (`Booking.com`) does not count. `lookalikeDomain`
  fires when one label of the From domain mixes Latin with Cyrillic, Greek or Armenian letters, Punycode
  read as what it displays; a domain wholly in one script does not. Both are counted in `triage_digest`.
  `gmail-tidy-mcp` raises similar warnings. A link-text-versus-target check was left out on purpose: it
  needs the HTML body, which `triage_digest` never fetches, and tracking redirects make nearly every
  newsletter look like a mismatch.
- **`preview_filter`** (filters tier, read-only): checks a filter before `create_filter` makes it — how
  many messages its criteria match today, which existing filters carry exactly the same criteria, which
  share a `from`/`to`/`subject`/`query` value with it (named per field, so a forwarding filter it
  overlaps with shows up too), which label names would be created, and whether the action trashes
  every future match. It runs the same validation as `create_filter`, which now shares it, and does not
  count a rule with no positive criterion. The overlap is literal on purpose: whether two different
  searches intersect is not guessed at. The idea is `aaronsb/google-workspace-mcp`'s `previewFilter`.
- **`read_attachment`** (read tier): the text inside an attachment, without saving it — plain text, a gzip
  file, or the text entries of a ZIP archive, which is how DMARC aggregate reports arrive. The format is
  decided by the bytes, not by the declared name or MIME type; binary formats are refused with a pointer
  to `download_attachment`. Limits are checked before they are spent and declared sizes are not
  trusted: zlib stops at the remaining budget, so a zip bomb is reported as `too large` instead of
  unpacked. Encrypted, nested-archive and unsupported entries are listed, not opened. The read tier
  grows to eleven tools, thirty-one in all. `gmail-tidy-mcp` reads text, `.gz` and `.zip` attachments
  inline too; this is our own reader, with no new dependency.
  **Choosing what to read, from the first trial (26 October).** A TripLog export held the 3 KB CSV
  that was wanted and a 97 KB HTML report that was not; the answer came to over a hundred thousand
  characters, the client moved it to a file, and the session unpacked the archive by hand after all.
  Now `list: true` returns each entry's name, size and text length without any text; `entry` reads
  only the matching entries (an exact name or a pattern with `*` and `?`, matched against the path
  and the bare file name), and the rest are counted in `notSelected`, named in `notSelectedNames`
  (asked for in the second trial, so that a skipped entry needs no second call) and never unpacked.
  The character limit is now a budget for the WHOLE answer, `maxChars`, default 30,000 and at most
  100,000, where it used to be 100,000 per entry. The default was 50,000 for a few hours: in the
  second trial such an answer of HTML came to 50.6 KB as JSON and Claude Code moved it to a file
  again, so the default leaves room for escapes and multi-byte letters; an entry it cuts reports `truncated`, its full
  length in `chars` and a `nextOffset`, and `offset` with that entry selected continues it. `entry`
  on an attachment that is not an archive, a pattern that matches nothing, and an `offset` that is
  past the end or not aimed at exactly one entry are `invalid_input` rather than empty answers.
  **Hardened against hostile archives after a review by `grok-mailwarden` (26 October),** each
  point reproduced before it was fixed: the `entry` pattern was a regular expression that
  backtracked cubically on a long near-miss name (353 ms at 1,024 characters here, 130 s at 8,192
  in the review), which blocked the whole server; it is now a linear match. Entry names, which
  the sender picks and which may be 65,535 bytes long, are cut to 256 characters in the answer
  and marked `nameTruncated` with their `nameLength`, because the budget counts text only and a
  hundred long names made an answer of millions of characters. Central headers that point at a
  local header already read are `corrupt` rather than inflated again, an inflate stopped at the
  entry cap counts against the archive budget, and a "directory" that carries data is listed as
  `corrupt` instead of being hidden from `list`. Text that is not valid UTF-8, typically a CSV that
  Excel exports on Windows, is read as windows-1252 and marked `guessedCharset`; before, every
  umlaut in it turned into a replacement character without a word.
- **`MAILWARDEN_CONFIRM`: a human yes before a filter or an unsubscribe.** Set to `ask`, `create_filter`,
  `unsubscribe` and `bulk_unsubscribe` first ask the person at the client through MCP elicitation —
  the filter rule, or the senders and hosts to be contacted, spelled out (the first host of each request, with a line that a redirect, at most three, is followed and checked the same way; the criteria and label names, which come from the model, folded to one line without hidden characters); one question for a whole
  bulk run, none for a dry run. The answer never passes through the model, so a prompt-injected mail
  cannot give it. `require` also refuses on a client that cannot show the dialog. Off by default:
  a client without a dialog answers with a cancel, and unattended runs would fail. A no is the new
  error code `declined_by_user`, with nothing done. The pattern is `klodr/gmail-mcp`'s, which asks
  through elicitation before pairing a new recipient.
  The sender name shown in an unsubscribe question is folded to one line of at most 80 characters
  and stripped of hidden characters: the dialog is the one channel the model does not pass, and a
  display name decoded from RFC 2047 could carry paragraphs of its own (review `grok-mailwarden`,
  26 October).

### Changed
- **`get_thread` rejects `full: false` together with `bodies`, and `full: false` is deprecated.**
  `full: false` is Gmail's metadata format and has no body to trim, so a `bodies` value next to it
  was silently ignored: a caller asking for `{ full: false, bodies: "text" }` got `metadataOnly`
  and no text, with nothing saying why (reported 26 October). Any such combination is now
  `invalid_input` before a request is made, and the message names both ways out. `bodies` lost its
  schema default so the server can tell an explicit value from an absent one. `full: false` keeps
  working on its own, but the description now marks it deprecated: `bodies: "none"` costs the same
  quota and keeps the real attachment list, which `full: false` cannot.
- **Text reduced from HTML no longer carries the mail's layout whitespace.** A report mail built
  from nested tables came back from `get_thread` with `bodies: "text"` as mostly tab runs and
  empty lines around two dozen lines of content (reported 26 October). The old cleanup matched
  `[ \t]+\n` and `\n{3,}`, and neither sees a line that ends in `\r\n`, which is how such mails are
  saved. Each rendered line is now trimmed, runs of spaces, tabs and no-break spaces inside it
  collapse to one, invisible preheader padding is dropped, and at most one blank line is kept. A
  browser collapses that whitespace too, so nothing a reader would have seen is lost. It applies
  only to text reduced from HTML (`bodyFromHtml: true`, and the HTML fallback of `export_thread`);
  a real text/plain part keeps its spacing, because an aligned table there is what the sender typed.
- **The comparison table has a column for `gmail-tidy`** (`gmail-tidy-mcp`), read at `6df48c69` on
  25 October 2026: the server whose stated position is closest to this one (no send tool, no trash,
  filters that cannot forward), but draft-only rather than without compose, and ahead of `mailwarden`
  on token encryption, which it does by default with the key in the OS keystore. The same round
  re-read the four columns that had moved. `aaronsb` (v4.8.0) moves on two rows: since 16 October
  2026 it relabels everything a query matches behind a one-use preview token, and it manages filters
  behind the same kind of preview, forwarding included unless its draft-only policy is set.
  `taylorwilsdon` (v2.2.0) gains a `+`-union form of `--permissions`, named in its least-privilege
  cell; `klodr` (3.0.0) now refuses a forwarding filter outright; `agentcomms` (0.28.0) moves on no row.
- **The `newsletter` and `automated` signals recognise three more spellings of machine mail.**
  `Precedence: junk` now counts as bulk mail (`newsletter`), as vacation responders have long
  treated it. A `+detail` sub-address (RFC 5233) is dropped before the From local-part is
  matched, so `noreply+abc@` and `bounces+1234@` read as `automated`; `alice+noreply@` still does
  not. A dot is accepted as a separator next to hyphen and underscore (`no.reply@`,
  `do.not.reply@`). Matching stays exact otherwise: `messages-noreply@` and `no.reply.nora@`
  stay silent.
- **`docs/SETUP.md`: marking an existing OAuth client as an AI agent**, as the console actually
  shows it: the checkbox is on the client's edit page, its label stays in English in a localised
  console, and the change can take from five minutes to several hours to take effect.

### Removed
- **The Smithery install instructions in the README.** Smithery shuts down its CLI, toolbox, gateway
  and accounts on 31 October 2026 and stays on only as a public directory, so
  `npx @smithery/cli install` and the toolbox route described there stop working. The README keeps the
  directory link and points to `npx` and the `.mcpb` bundle instead.
- **`assets/icon/favicon.ico`.** The Claude plugin directory's validator cannot inspect an ICO
  file and held the plugin for review over it. Nothing in the plugin used it; `render.py` no
  longer writes it, and `favicon-32.png` stays for web pages.

### Fixed
- **Mail whose part declares ISO-8859-1 or windows-1252 no longer reads as mojibake.** Reported
  from a real run on 26 October: an Outlook reply showed "Ã¼bersenden" and "GrÃ¼ÃŸen" in
  `plaintextBody`, while Gmail's own snippet of the same message was right. Measured on that
  message: the part said `charset="iso-8859-1"`, but the bytes Gmail returned for `format=full`
  were already UTF-8. Gmail had converted the text and kept the header. Since July every part was
  decoded by its label, which decoded such text a second time. Now bytes that are valid UTF-8
  and not plain ASCII are read as UTF-8. Bytes that are not valid UTF-8 still go by the label, so
  real windows-1252 text keeps working, and so does an ASCII-only part, which keeps 7-bit charsets
  such as ISO-2022-JP right. The fix covers every tool that reads bodies, including `get_thread`
  in all body modes, `export_thread` and the inline-image check behind the attachment lists.
- **The euro sign, typographic quotes and dashes of windows-1252 mail on Node 20.** Node 20's
  `TextDecoder` reads the windows-1252 label, and every label that means the same (iso-8859-1,
  latin1, us-ascii), as plain ISO-8859-1, so the bytes 0x80 to 0x9f came out as invisible control
  characters instead of "€", "„", "“" and "–". Found in CI on 26 October; Node 22 decodes them
  right. It affected bodies whose bytes Gmail had not converted and encoded-word headers such as
  a Subject, whose bytes Gmail passes on as the sender wrote them. Both now go through `src/charset.ts`,
  which fills in those characters on any Node.
- **One mail of unclosed tags could hold the server for seconds.** The HTML-to-text rendering that
  `export_thread` uses since 0.23.0, and `get_thread` with `bodies: "text"` or `"new"` since this
  release, scanned to the end of the body at every tag, comment or `<script>` that never closes.
  Measured on 26 October: 9 seconds for 480 KB of unclosed tags, 14 for unclosed `<br` and `<li`,
  with every other tool waiting meanwhile. Found while fixing the second review round of
  `grok-mailwarden`, which named the pattern. Every scan now stops at the next `<` or at what
  closes it, and blocks are removed in one forward walk; a test holds each shape under half a second.
  A block closes only where a browser closes it, at `</script` followed by whitespace, `/` or `>`:
  the first version of the walk also closed at `</scriptx>` and handed the model text that a
  browser hides as script (third review round, never released). A `<head>` that never closes
  no longer ends the walk, so a script after it is still removed (fourth round, never released).
  Known limit, as in 0.23.0: a double-escaped script (`<script><!--<script></script>`) is closed
  at its first `</script>`, where a browser keeps it open.
- **A `<script>` or `<style>` that never closes no longer shows its content as text.** A browser
  hides everything after it; the HTML-to-text rendering since 0.23.0 kept it, so a model read
  script text that no person sees in the mail. It now drops the rest of the body, as a browser
  does. A `<head>` that never closes still keeps what follows, because a browser closes it at
  the body. Found in the third review round of `grok-mailwarden`. The same holds for an HTML
  comment that never closes (found by the release check).

### Security
- **`hono` 4.13.7 to 4.13.13 (moderate, GHSA-5r4p-p66f-jhc7).** Dependabot flagged it on the
  25 October push. `serveStatic` decoded the request path a second time, so middleware mounted on a
  static prefix could be skipped. `hono` arrives through the SDK's HTTP transport and mailwarden never
  calls `serveStatic`, so there was no path here. The `overrides` floor moves from `^4.12.34` to
  `^4.13.11` so a later lockfile cannot fall back below the fix. In the same step the dev tree moves
  `vitest` and `@vitest/coverage-v8` to 4.1.12, which brings `@vitest/mocker` 4.1.12 and `vite` 8.3.4
  and closes the four dev-only `vite`/`@vitest/mocker` alerts. The lockfile was resolved with
  `--before=2026-10-16`, so nothing in it is younger than nine days. Not closed: `node-forge` (dev
  only, no fix published).
- **`zod` 3.25.76 to 4.6.7 (high, GHSA-mrhx-c7xc-m3w5).** Validating an oversized collection
  against a length constraint could exhaust memory. The fix exists only in zod 4, a new major
  version. mailwarden uses zod for every tool's input and output schema, but only its basic
  building blocks, none of which changed between 3 and 4: no code change was needed, and the MCP
  SDK accepts both majors. The tool schemas a client sees were compared under both versions via
  `tools/list`. The differences are cosmetic: top-level `inputSchema`s no longer carry
  `additionalProperties: false` (unknown arguments are stripped at runtime exactly as before),
  integers without explicit bounds now state the safe-integer range, and `preview_filter`
  inlines a nested schema instead of a `$ref`. Exposure here was low: tool arguments come from
  the MCP client, not from the network.
- **Three advisories in the SDK's HTTP transport, all reachable only with `--http`:** `body-parser`
  2.3.0 to 2.4.0 (high, GHSA-27r3-jxmh-p828, denial of service through trailing bytes after a
  compressed body), `fast-uri` 3.1.8 to 3.1.9 (moderate, four advisories on URI parsing, through
  `ajv`), `ip-address` 10.7.3 to 10.7.4 (moderate, GHSA-rxp7-6hxx-x8q5, quadratic-time zone
  parsing, through `express-rate-limit`). The lockfile was resolved with `--before=2026-10-23`:
  `body-parser` 2.4.0 is the only fix for its advisory and three days old, everything else is
  older, and `ip-address` deliberately stays on 10.7.4 rather than the 10.7.5 published the same
  day. `npm audit --omit=dev` now reports nothing. Not closed, dev only: `node-forge` (no fix) and
  a nested zod 3 that `@anthropic-ai/mcpb` still pins.

## [0.23.0] - 2026-10-13

### Added
- **`export_thread` — a thread to a local file.** Markdown for people (one section per message
  with headers, sender authentication and attachment list, each body in a code fence chosen longer
  than any backtick run in it, so the mail text cannot close the fence and render as part of the
  document; From, To, Subject and attachment names as inline code, so a preview cannot turn a
  subject into a tracking image or a sender name into a link; HTML-only mail is reduced to text) or
  JSON as `get_thread` returns it. Both formats strip the hidden characters every tool result is
  stripped of. The thread is fetched before any directory is created. For
  keeping or handing on a conversation, or reading a long one without loading it into the context.
  Manage tier, like `download_attachment`, and under the same path rules: the path check is now one
  shared function, so `MAILWARDEN_DOWNLOAD_DIR` fences both, never overwrites for both, and the
  `--http` startup warning names both.
- **`follow_ups` — who is waiting on whom.** Threads whose last message is yours and has gone
  unanswered for `nudgeAfterDays` (default three), and inbox threads whose last message came from a
  person, oldest first. Read tier, no body fetched. The search index only proposes candidates:
  each thread is decided on its last message and that message's live labels, so a thread the index
  still lists under `in:inbox` after it was archived is dropped, as in `search`. Drafts and trashed
  or spam messages are never the last word, mail whose own headers mark it as a newsletter or as
  automated is not "waiting on me", a note to the account's own address is not "waiting on them" (To and Cc both count, as do the
  spellings Gmail delivers to the same inbox: `+tags`, dots, `googlemail.com`),
  and a thread without a recorded date is left out rather than given an invented age. The two sides
  are fetched one after the other, so the call never runs more fetches at once than `search` does. Prompted by the follow-up views in other Gmail MCP servers.
- **An exact undo for `bulk_modify`.** `undo: true` reads every affected thread's labels live
  before writing and returns `undo`, the per-message inverse of the change: what each message lost
  goes back, what it gained comes off, and a message that was already in the target state is left
  out. The new `undo_bulk_modify` tool replays that plan. Swapping `add` and `remove` is not an
  undo: archive a set of which some threads were already archived, and the swapped call puts those
  in the inbox for the first time. The plan is built for up to 500 messages, because it carries
  every message id through the context. With `undo: true` nothing is written unless the plan can be
  built: more messages than that, or a prior state that could not be read, is an error before the
  first write, and before any label named in `add` is created. `undo_bulk_modify` takes label ids only, so an unknown name cannot be created instead
  of restored, and with `verify` reads each thread back once. A label the bulk change created is
  taken off again but stays in the mailbox, empty. Adding and removing the same label in one call
  is refused. Prompted by `@agentcomms/gmail-mcp`, which returns an undo with every bulk change.
- **A plugin icon.** A shield with an envelope inside, white strokes on a slate ground, drawn on a
  1000-unit grid: `assets/icon/icon.svg` is the source, `.claude-plugin/icon.png` the 1024 px render
  the plugin directory looks for, and `assets/icon/` holds the other sizes, two transparent glyphs
  and a favicon set (see `assets/icon/README.md`). None of it ships in the npm package. The directory's
  check listed the missing icon as a warning; the listing otherwise shows a blank tile.

### Changed
- **`docs/SETUP.md` explains Google's new "AI-powered agent" checkbox on OAuth clients.** It is a
  self-declaration that grants nothing and that mailwarden does not need: it gates Google's own
  hosted Workspace MCP servers, and mailwarden talks only to the Gmail REST API. The guide
  recommends ticking it because it is the accurate answer, and warns that Google fixes the setting
  for existing clients after a cut-over date.
- **The Claude Code plugin pins the package it launches.** `.claude-plugin/plugin.json` now starts
  `npx -y mailwarden@<version>` instead of `npx -y mailwarden`, carries a `version` of its own, and
  the setup skill's `--auth`/`--check` commands name the same version. Anthropic's plugin directory
  held the submission of 15 August under its policy against unpinned launchers: a reviewer approves
  one revision of the code, and an unpinned `npx` would run whatever npm serves later. The pin is
  kept current by `scripts/sync-version.mjs` on every `npm version`, the same step that already
  syncs `server.json`, and a test fails the build when the manifest, the skills and `package.json`
  disagree — a version written in three files is a version that drifts. A `claude mcp add` setup is
  unaffected; this is about the plugin alone.

### Fixed
- **"The only other server that can refuse to send" was no longer true.** README and SECURITY.md
  said it of `aaronsb`; `agentcomms` can be set to a `never` send policy as well. Noticed by
  csitte.at while taking over the new column, who had the same sentence.
- **The comparison table understated Google's own Gmail MCP server on structured outputs.**
  Its tool reference documents an output schema for every tool, and has since July; the reading of
  3 September 2026 recorded none, so the README cell said "not offered" and `docs/ROADMAP.md` said
  no server in the table declares one on more than a single tool. Both are corrected after a full
  re-read on 13 October 2026, which also found an eleventh tool (`create_label`) the old list missed.
  No other Google cell moves. The `a-bonus` column is brought forward to `d9e9bb21` in the same pass;
  no cell moves there. The table's date marker moves to 10 October 2026, its oldest column check.
- **The README no longer calls sender authentication unique.** `@agentcomms/gmail-mcp`, first
  published on 18 September 2026, reads SPF, DKIM and DMARC from `Authentication-Results` as well,
  found in a landscape scan on 13 October 2026 and checked in its source. Snooze and search
  re-verification remain without a counterpart in anything we have read.
- **The comparison table has a column for `agentcomms`** (`@agentcomms/gmail-mcp`), read at
  `01cee751` on 13 October 2026. It earns the column on two rows: it reads `Authentication-Results`
  pinned to Gmail's own report, and its bulk changes return an exact per-message undo. Its npm reach
  passed `klodr`'s within a month of its first release. The cells record that it sends behind a
  per-message approval whose default is a yes in the conversation, and that its bulk path takes ids,
  not a query.
- **`npm run mcpb` failed on a Windows machine whose Node lives under a path with a space.** The
  spawn helper in `scripts/lib/run.mjs` quoted every argument for the shell but not the command
  itself, so `process.execPath` = `C:\Program Files\nodejs\node.exe` reached cmd.exe as
  `C:\Program`, and the first `mcpb validate` step died before the bundle existed. It had never
  shown because every earlier release was cut from a machine whose Node sits in a space-free path.
  The command is now quoted by the same rule as the arguments. The 0.22.1 bundles were built on the
  clean tag checkout through the 8.3 short path (`C:\PROGRA~1`), so they are unaffected; the fix
  is for the next machine.

### Security
- **Sender authentication reads Gmail's own report only.** `authentication` on every message now
  comes from the topmost `Authentication-Results` header whose authserv-id is `mx.google.com`; a
  report under any other id is counted in `otherReports` and never read. Until now the first report
  was read whatever its id. That was right wherever Gmail had written one and wrong exactly where it
  had not: a message with no Gmail report but a forged one of its own had the forgery reported as
  its verdict, with only `authservId` to give it away. Such a message is now `unchecked`. Measured
  on 13 October 2026 in two mailboxes before the change: every received message's first report came
  from `mx.google.com`, and the only messages without one were sent mail, so no real verdict is
  lost. Prompted by `@agentcomms/gmail-mcp`, which reads the same header under this rule. Not
  covered, and documented as such: mail that never passed Gmail's inbound server (a POP fetch, an
  app's insert) may carry no Gmail report, and a forgery claiming `mx.google.com` is then read.
- **New `dkimAligned` field.** Whether a passing DKIM signature was made by the `From` domain or a
  parent or child of it — relaxed alignment approximated by the domain tree, which is sound because
  a signing domain has to publish its key in its own DNS. `dkim: "pass"` alone says only that
  someone signed. Results written with spaces around `=`, which RFC 8601 allows, are read too.
  Absent when DKIM did not pass, a domain is unknown, or the two are sibling
  subdomains: `news.bank.example`/`mail.bank.example` are aligned and `a.co.uk`/`b.co.uk` are not,
  and without a public-suffix list they look alike — so the field says nothing rather than a
  `false` that would read as suspicious.

## [0.22.1] - 2026-10-11

### Changed
- **Comparison table: three columns moved again, and the sweep cell for `taylorwilsdon` changed.** `npm run table-sources`
  reported `taylorwilsdon`, `aaronsb` and `klodr` ahead of the recorded revisions; each was brought forward by reading the
  diff, with the repository-wide claims re-checked in a fresh checkout. `taylorwilsdon` (`78973045`, v2.1.0, 170 commits
  on) gained an `apply` action on its filter tool that translates a filter's criteria into a Gmail search, pages
  `messages.list` and relabels the matches through `batchModify` — the first query-driven bulk path on that column, so the
  cell no longer says explicit ids alone. It is labels only, and the ids are never re-checked against live labels, which
  the cell and the paragraph under the table now say. `aaronsb` (`14c25e66`, v4.6.0) added `listDrafts`, `deleteDraft` and
  `createLabel`, with the permanent draft deletion added to its `no-delete` policy — no cell moves; the same round
  corrected a count of ours in `docs/comparison-sources.json` (the 8 September note said fifteen Gmail operations and
  listed sixteen; it was sixteen, and is nineteen now). `klodr` (`ddb9da01`) moved only its version string. The table
  marker stays at 3 September, the Google column's date.
- **Comparison table: three columns moved at once, and one cell changed.** `npm run table-sources`
  reported `klodr`, `a-bonus` and `taylorwilsdon` all ahead of the recorded revision; each was brought
  forward by reading the diff and the repository-wide claims re-checked in a fresh checkout. `klodr`
  (`2fa333bd`) moved for the first time since July and grew a `download_all_attachments` tool that
  carries an output schema of its own, so the structured-outputs cell now says two tools rather than
  one — the only cell to change. The same round corrected a sentence of ours: the 3 September note
  claimed no occurrence of `dmarc` or `spf` in that repository, and `src/prompts.ts` has carried
  "DMARC/SPF failure hints" in a phishing-triage prompt all along — a guess from a header mismatch,
  not a read of `Authentication-Results`, so the cell stays a dash, but the note's zero was wrong and
  is now corrected in place. `a-bonus` (`2e40593d`) touched no Gmail file: credential-loading error
  text, a deferred Google client so the MCP handshake succeeds without credentials, and a Drive
  save-path guard. `taylorwilsdon` (`ed70fb90`, v1.29.0, 84 commits on) adds a headers-only format
  and a label visibility value inside existing Gmail tools, and its two scope files widen the Sheets
  and Apps Script levels while the Gmail level table stays as read on 7 September — the second
  instance of a level named for one service reaching into another API. Its new schema middleware
  rewrites input schemas for Gemini and is not an output schema; `output_schema` still has no
  occurrence there. The README's table note now describes this bring-forward practice instead of
  the 18 September state it had frozen at.
- **Comparison table: the `taylorwilsdon` column brought forward once more** (`8475cecf`, v1.28.0,
  33 commits on), and this time the Gmail file itself moved: `gmail/gmail_tools.py` +116/-21, with
  no tool added or removed. A label update no longer resets the two visibility settings to their
  create defaults, an unresolvable `thread_id` on a draft is now an error instead of a silently
  orphaned draft, and emails wrapped inside an email (`message/rfc822`) are rendered by the read
  tools, capped in count and depth. That renderer labels the wrapped headers as claimed by the
  attachment and unverified — the closest the repository comes to the subject of the
  sender-authentication cell, and it still verifies none, so the cell stands. The four files the
  least-privilege and token-encryption cells rest on are absent from the diff; the one
  permissions-named test file that grew carries file-limit validation, as on 18 September. The
  repository-wide claims were checked at the HEAD in a full checkout: no `output_schema`, no
  `snooze`, no `Authentication-Results`, no `dmarc`, `GMAIL_METADATA_HEADERS` still ends at
  `List-Id`, fourteen `@server.tool` decorators counted again. The other four columns are unmoved
  upstream and keep their `verified` dates — settled on 22 September as the rule for this file: the
  date is the day the cells were read, and an unchanged HEAD is not a reading.
- **`get_thread` says that `full: false` keeps `authentication`** — it always did, and the
  description never said so. It listed what the sparse fetch drops (bodies, attachment metadata)
  and elsewhere that every message carries `authentication`; that both hold at once was left to be
  discovered. A mailbox session discovered it and now relies on it, because it makes an authenticity
  check cost no body. A test pins it, so what was an observation about the current build is a
  promise the next one has to keep — and the way it could break is specific: the sparse path strips
  fields by name, so the risk is a name added to that list, not a change to authentication itself.
- **Comparison table: the `taylorwilsdon` column brought forward again** (`d80ddd92`, v1.27.1, 11
  commits on), two days after the last round, and this time the diff is not empty where it counts:
  `auth/permissions.py` and `auth/scopes.py` both moved, which are the two files the least-privilege
  cell rests on. The change is confined to the chat service — a new `chat.memberships.readonly`
  scope and `contacts.readonly` added to chat's `readonly` level and to the read-only scope map —
  while the `gmail` entry in the level table is unchanged and `core/tool_registry.py` does not
  appear in the diff at all. No cell moves. Worth recording anyway, because it is the same caveat
  our cell already carries, now visible in his code: a level named `readonly` pulls in a scope of a
  different API, so the level names the intent of the service, not the reach of the grant. `gmail/`
  is absent from the diff; the repository-wide claims were checked at the HEAD in a full checkout,
  because a diff cannot carry them — no `output_schema`, no `snooze`, no `Authentication-Results`,
  no `dmarc`, `GMAIL_METADATA_HEADERS` still ends at `List-Id`, and the fourteen `@server.tool`
  decorators counted again at this revision rather than carried forward from the correction two
  days ago. The other four columns are unmoved upstream, and their `verified` dates deliberately
  stay where they are: a HEAD comparison shows that nothing changed, which is not the same as
  having read anything.
- **Comparison table: the `taylorwilsdon` column is current again** (`e844d805`, v1.27.0, 16
  commits on), brought forward by diff. No cell moves, and this round the Gmail half of the diff is
  empty in the strongest sense: `gmail/` does not appear in the changed-file list at all, and
  neither do `auth/permissions.py`, `auth/scopes.py`, `core/tool_registry.py` or
  `auth/credential_store.py`. The weight of the round is Google Docs — a plain-text export path,
  document links, markdown — which is outside this table. The one auth file that moved drops the
  mirroring of `GOOGLE_*` into FastMCP's provider environment: bootstrap, not a scope map, despite
  the scope-sounding name of the test that shrank with it. The two repository-wide claims were
  checked at the HEAD instead of through the diff, because a diff cannot carry them: `output_schema`
  still has no occurrence anywhere, and neither do `snooze`, `Authentication-Results` or `dmarc`.
- **Said plainly what 0.22.0's call-time scope check does and does not do:** it explains a refusal,
  it does not prevent one. The request goes to Google and comes back rejected; what changed is that
  the answer then names the gap instead of listing every scope that could be missing. A gate that
  blocked the call up front would need each method's required scopes, not the tier's — a different
  and heavier feature. Prompted by csitte.at, who also corrected a claim we made about
  `aaronsb/google-workspace-mcp` when reporting this release: we implied his call-time check reads
  the scopes from Google while ours reads the token. **It does not** — `accountAccess` in
  `src/factory/safety.ts` takes them from `readCredential(ctx.account)`, written once at consent,
  and `tokeninfo` appears nowhere in his repository. Our own `docs/comparison-sources.json` has
  said "read from the credential file" since 8 September; the claim contradicted a check this
  project had already done and written down. So the remaining difference is order, not source: his
  check blocks before the request, ours explains after it, and a right revoked at Google surfaces
  as a 403 for both. 📌 **The notes exist so a claim can be looked up instead of reconstructed —
  reconstructing one anyway is how a checked fact turns back into a guess.**

### Fixed
- **A tool count of ours was wrong for eighteen days:** `docs/comparison-sources.json` recorded
  sixteen Gmail tools for `taylorwilsdon/google_workspace_mcp` from 31 August on, most recently as
  “the count of sixteen stands” on 17 September. It is **fourteen**, and it was fourteen at every
  revision we had recorded — counted at `cce49e11`, `54b1c56` and `fb89c818`, not inferred from
  today's. The miscount therefore sits in the single round that read the file end to end, and the
  three diff rounds after it carried the number forward unexamined, because a diff can only say
  that a number did not change. No cell moves: the table never named a count, which is why nothing
  caught it. The note states the correction where the wrong number stood rather than quietly
  replacing it.
- **The npm wait added for the registry race was itself too short, and asked the wrong question.**
  It fired for the first time on 0.22.0 and failed the run: `npm publish` succeeded at 20:37:35,
  the thirty 10-second attempts ran out at 20:42:44, and npm records the version as published at
  20:43:42 — **just over six minutes**, against a five-minute budget. For 0.21.0 the same wait
  would have cleared in 30 seconds, so the delay is npm's queue and not a constant; the budget is
  now ten minutes and still no guarantee. The second half matters more: at 20:43:58 the two npm
  views disagreed — `/mailwarden/0.22.0` answered 200 while the package document did not list the
  version and `dist-tags.latest` still said 0.21.0, catching up only by 20:45:39. **`npm install`
  reads the package document**, so a wait that checks the version endpoint alone can go green while
  the version is still uninstallable. Both are checked now and must agree, which also makes a
  re-run dispatched on a superseded tag wait rather than register it. Parsed with `node` instead
  of `jq` so the loop can be run where the repository is developed: this step only fires on a tag,
  so the main-branch CI never exercises it, and a step only CI can run is a step only CI can debug.
  All three cases were run against the live registry before committing.
  📌 **A retry budget is a measurement, not a guess — and the first thing to check about a wait is
  whether it is waiting for the right signal.**

### Security
- **Four advisories in the runtime tree closed by moving `@modelcontextprotocol/sdk` 1.30.0 to 1.32.1.**
  Dependabot flagged two of them on the 10 October push and `npm audit --omit=dev` showed four, all
  reached through the SDK: `proxy-addr` 2.0.7 (critical, IP spoofing through an IPv4-mapped IPv6 trust
  subnet, GHSA-jqcg-44mw-7w3h), the SDK itself at 1.12.0 to 1.30.1 (high, its OAuth *client* could be
  steered to send credentials to an authorization server the MCP server names, GHSA-6qxp-vccf-f47h),
  `fast-uri` 3.1.7 (moderate, host case normalisation, GHSA-hrr3-gc8f-f4qj) and `ip-address` 10.4.0
  (moderate, four subnet and link-local findings, GHSA-2vr4-cq9g-pvrc and others). `npm audit fix`
  resolved all of them inside the declared `^1.30.0` range, so only the lockfile moves: the SDK to
  1.32.1, `proxy-addr` to 2.0.8, `fast-uri` to 3.1.8, `ip-address` to 10.7.3 and `source-map-js` to
  1.2.2. Two of the findings are worth placing: mailwarden is an MCP *server* and never instantiates
  the SDK's OAuth client, so the high one had no path here; and `proxy-addr` is Express's
  trust-proxy resolver, which only acts once Express is told to trust a proxy, and `--http` never
  sets that. Build, the full test suite and `npm run smoke` pass on the new tree; at the time of this
  entry the runtime dependency tree carries no known advisory. As before: an audit result is a date,
  not a property.

## [0.22.0] - 2026-09-17

### Added
- **A missing OAuth scope is now reported before Google refuses the call, and the report names what
  the token actually has.** Two halves, because a server and an assistant read different channels:
  a one-line warning on stderr at startup, and — the half a tool result carries — an
  `insufficient_scope` failure rewritten to name the gap. Until now that message had to list every
  scope that *might* be the missing one, because `gmail.ts` is a neutral API wrapper that cannot
  read the token; the new path reads the granted scopes where auth.ts is already available, so it
  says "the saved authorization is missing gmail.modify … It currently grants gmail.readonly"
  instead. **The case this exists for is the encrypted token:** registration gates the filters tier
  on the stored scopes, but that read is synchronous and never decrypts, so every encrypted
  deployment advertises its full surface and finds out at the first 403 — as `--check` already
  warned in prose. Both new paths read asynchronously and can decrypt. Neither can break a working
  server: the startup check is not awaited (a diagnostic must not compete for the client's
  handshake window), both swallow their own failures, and when the grant *does* cover the enabled
  tiers the original error is passed through untouched rather than replaced with a confident wrong
  one — there the caller keeps the older, generic message that lists every scope that could be the
  missing one. The gap itself is computed by a pure function (`scopeGapMessage` in `tiers.ts`). Direction borrowed from `aaronsb/google-workspace-mcp`, which checks an
  account's level against the granted scopes at call time where this project checked only at
  registration.
- **`SECURITY.md` now names the limit that matters most in practice: the other tools in the same
  assistant.** Removing the send path closes the exfiltration route *through this server*. It does
  not close the assistant's other routes — a client that can fetch a URL, write into a synced
  folder, run code or call a second MCP server still carries everything an injected message needs,
  and this server, doing its job, is what puts that message in front of it. The non-goals section
  had "a compromised AI client"; this is the *uncompromised* one, which is the normal setup rather
  than an edge case. The README's no-send bullet carries the short form and links there, and
  `docs/SETUP.md`'s scope-troubleshooting section now lists all three places a gap is reported and
  says which of them an encrypted token does not get.
  Prompted by `c0webster/hardened-google-workspace-mcp`, whose security note opens by stating this
  about itself. **A narrow claim that holds beats a broad one that a reader can puncture** — and
  the narrow one is still the strongest sentence here: no tool can carry mail outward, and an
  injected message finds no endpoint to reach for.

### Changed
- **Comparison table: the `taylorwilsdon` column is current again** (`fb89c818`, 57 commits on),
  brought forward by diff. No cell moves. The Gmail changes are all on the sending path, and the
  record worth keeping is what the diff does *not* contain: `auth/permissions.py`, `auth/scopes.py`
  and `core/tool_registry.py` are not in the changed-file list at all, so the least-privilege cell
  rests on provably identical code. The footnote also explains the filter row for the first time,
  using a fork that exists for exactly this question:
  `c0webster/hardened-google-workspace-mcp` removes the filter tools outright because a filter can
  forward, where `create_filter` keeps the capability and removes the risk. **The same fork is the
  clearest evidence for where this project puts its own no-send promise:** it drops `gmail.send`
  but keeps `gmail.compose` — commented "for draft creation/editing only (NOT sending)" — and
  `gmail.modify`, which Google documents as "Manage drafts and send emails" and "Read, compose, and
  send emails" respectively. The promise there rests not on one scope too many but on two, and
  `gmail.modify` alone would be enough — the scope this project's own `manage` tier holds, which is
  precisely why its no-send row points at the tool surface. Its token can send; only its tool list
  cannot. That sentence is in `send-claims.mjs`'s allowlist with
  the citation attached, since without it it is the exact assertion the guard exists to stop.

### Fixed
- **The README promised `unverifiedPredicates` on a path that has never had the field.** It read
  "`bulk_modify` (and `create_filter`'s `applyToExisting` sweep) … so they now report
  `unverifiedPredicates`". Only `bulk_modify` does. The sweep's omission is deliberate and was
  already argued at the call site, but the comment there named only half the reason — parentheses
  around a `query` criterion — while `filterCriteriaToQuery` also double-quotes every
  `from`/`to`/`subject` value, and `deriveLabelFilters` bails on `["(){}]` as a whole. The wider
  half means the list would be empty for **every** filter that can be defined, not just for query
  criteria. README, the triage skill (which told an assistant to read an empty list as "proceed"),
  the call-site comment and the `unverifiedPredicates` doc comment now all say this, and
  `test/filter-sweep-predicates.test.ts` holds the relationship the argument rests on — with a
  control asserting the same predicates do derive from a hand-written query, so an always-empty
  derive could not make the file pass. Found by csitte.at while re-reading the paragraph our
  0.21.0 notice pointed them at. **A release notice asks "what did this version change?"; a
  promise that has been too wide for three releases answers "nothing" and stays.**
- **`SECURITY.md` credited the wrong release with clearing the four `uuid` advisories.** It said
  they stood "through 0.20.0" and that depending on `@googleapis/gmail` removed the chain. Neither
  holds: they came through `@google-cloud/local-auth` → `google-auth-library@^9` → `gaxios@6` →
  `uuid@9`, and **0.13.0 dropped that package on 19 August 2026** — which this changelog's own
  0.13.0 entry records. `gaxios` itself stopped depending on `uuid` with 7.0.0 in June 2025, so the
  barrel's chain was clean long before we left it. Measured rather than reasoned: `npm install
  mailwarden@0.20.0` into an empty project resolves 160 packages, reports `found 0 vulnerabilities`
  and contains no `uuid`; 0.21.0 resolves 119 with the same result. The 0.21.0 entry below is
  corrected in place. Reported by csitte.at, who checked the claim against a published tree instead
  of taking it from the changelog — **a dependency claim is about a tree, so it has to be measured
  in one; ours was inferred from the diff that happened to be in front of us.**

## [0.21.0] - 2026-09-14

### Added
- **`create_filter` can verify its backlog sweep** — `verify: true` alongside `applyToExisting`
  reads the labels back after the sweep and adds `applied.verified` `{applied, notApplied,
  unverifiable}`, the same check `bulk_modify` already offers. Until now the sweep could only
  report `submittedMessages`, and the README told the reader to re-run `bulk_modify` with the same
  query when the outcome had to be certain — doing by hand what the tool could do. Off by default
  (one `threads.get` per affected thread). A read-back that fails lands in `unverifiable` and does
  not fail the call: the filter is created before the sweep, and a verification problem must not
  read as a failed `create_filter`. (#7)

### Changed
- **The server now depends on `@googleapis/gmail` instead of the whole `googleapis` barrel, and
  starts in about a quarter of the time.** mailwarden used three things from that package —
  `google.gmail()`, `google.auth.fromJSON()` and the `gmail_v1` types — and paid for all of Google's
  APIs to be loaded to get them. Measured on one machine, warm cache, with a built tree: importing
  `googleapis` took 16s (33s cold), and the server answered its first `initialize` after 25s; with
  the dedicated package the same server answers after 4.4s, and `auth.ts` imports in 1.5s. The
  package is 1.2 MB unpacked where the barrel was 208 MB.
  **Why it matters beyond speed:** an MCP client gives a server a fixed window to complete its
  handshake, and a server that misses it is indistinguishable from a broken one — the failure the
  user sees is "cannot connect", with nothing in it about time. Behaviour is unchanged: the same
  client library (`googleapis-common`/`gaxios`) does the routing, so the egress guard sees exactly
  what it saw before, and the egress test still drives the real client through every method in
  Gmail's discovery document.
- **`google-auth-library` 10.5.0 → 11.0.2, still pinned to an exact version.** The pin is the same
  rule as before, applied to the new dependency: `@googleapis/gmail` depends on one exact version,
  and a caret range resolves to another, which leaves two copies of the library in the tree and
  surfaces as a type error about "separate declarations of a private property 'redirectUri'".
- `npm audit` reports zero for this release, with and without dev dependencies and without an
  `overrides` entry. **Corrected on 17 September 2026:** this entry originally credited the switch
  with removing the four `uuid` advisories. It did not — they went with
  `@google-cloud/local-auth` in 0.13.0, a month earlier. See the note under `[Unreleased]` and
  `SECURITY.md`.

## [0.20.0] - 2026-09-11

### Fixed
- **A Gmail quota overrun was reported as a permission denial, telling callers to give up on a
  failure that clears within the minute.** Gmail bills each call against a per-user budget of 6,000
  units per minute, and it reports an overrun as a **403** as readily as a 429 — but the
  classifier read only the status, so the field saw `forbidden_operation` with `retryable: false`
  on a call that succeeded untouched a few minutes later. Reported from a live mailbox after it
  happened twice in one week, in ordinary sweeps: once on a follow-up call after a ~130-message
  `bulk_modify`, once on a single `mark_read` that simply came last in a busy minute. The
  distinction now keys on Google's `reason` (`rateLimitExceeded`, `userRateLimitExceeded`,
  `quotaExceeded`, and in Google's newer error body `RATE_LIMIT_EXCEEDED` or the status
  `RESOURCE_EXHAUSTED`) or its sentence, never on the status alone, so a genuine permission denial —
  also a 403 — still fails fast, and a scope shortfall is still checked first because waiting
  never fixes that one. Failures of this kind now carry `retryAfterSeconds`.

- **The retry budget had the wrong unit for this failure.** The existing staffel (400ms doubling,
  three attempts) is built for a blip and is spent inside three seconds; a minute-based quota
  outlasts it, so all three attempts were guaranteed to fail and the caller waited three seconds to
  be told no. Quota retries now get their own budget — one attempt after ~20s, counted separately
  from the network retries, so a dropped socket earlier in the call cannot silently consume it. It
  stays at one attempt on purpose: someone is waiting on the tool call, and past that the honest
  answer is `rate_limited` with the wait attached rather than a call that hangs for minutes. The
  jitter now scales with the wait, because the reported trigger was parallel subagents sharing one
  server process and one user quota — a fixed 100ms jitter would send them all back at once.
  A 429 that carries a quota reason gets the same budget; a bare 429 keeps the short staffel.

- **A quota overrun while `search` fetched its hits returned a shorter list, not an error.**
  `search` fetches every candidate thread, eight at a time, and skips one that fails — right for a
  thread deleted between the list and the fetch, wrong for the quota, which fails every fetch
  alike. The result was a list cut short by the quota and indistinguishable from "nothing else
  matches". It now fails with `rate_limited` after the one wait. `bulk_modify` with `verify` and
  `list_subscriptions` had the same loop; they stop fetching instead and report what they did not
  reach as `unverifiable` and `unknown`, because failing there would hide a change already made or
  discard rows already read. The retry fix above first made this worse — every chunk of eight
  waited out the quota before being skipped, minutes for a filtered search — and the release
  checks caught it before it shipped.

### Added
- **README says what the quotas are and which failures fix themselves.** The unit costs per tool,
  the two consequences that are easy to miss — parallel agents share one budget, and `bulk_modify`
  beats a loop from six threads on unless it is asked to verify — and the sentence the
  field report said was missing: this failure is temporary, waiting genuinely fixes it, and a
  client keying on the HTTP status rather than the `code` will mistake it for a permission problem.
- **README says which install routes carry the skills.** `/mailwarden:setup` and
  `/mailwarden:triage` come with the Claude Code plugin only; the npm package ships the server alone,
  so a `claude mcp add` setup — the route the README itself recommends for a narrower tier or a
  second account — had the tools without the rules `triage` carries, and nothing said so. The README
  now says it, and how to copy the skill from a clone.

### Security
- **The `@vitest/mocker` advisory that 0.19.0 left open is closed.** The fixed 4.1.11 was inside
  the declared range all along; what blocked it was npm's own resolver, and the entry above named
  the wrong remedy. Deleting `node_modules` and reinstalling did nothing — `npm install` honours the
  lockfile, so it reinstalled 4.1.10 — and `npm update` reported "up to date" while sitting on the
  vulnerable version, which is the more dangerous of the two answers: it looks like a result. Asking
  for the version by name still aborted with `Cannot read properties of null (reading 'edgesOut')`.
  What resolved it was `--legacy-peer-deps` used **once**, to let npm recompute the tree past the
  circular peer link between `vitest` and `@vitest/coverage-v8` — not adopted as a project setting.
  The point of doing it that way is that the flag leaves no trace to depend on: the lockfile it
  produces differs from the old one only in version numbers, with no package dropped and no peer
  omitted, and a plain `npm ci` followed by a plain `npm install` both accept it without a flag.
  That last check is the one that mattered, because CI installs with `npm ci` and no flag. **A
  workaround belongs in the step that computes an artifact, not in the artifact.** The development
  tree now audits clean, as the runtime tree already did.

## [0.19.0] - 2026-09-08

### Security
- **Express 4 was holding the whole dependency tree on a vulnerable `qs`.** Three moderate
  advisories stood open against `qs` 6.15.2, fixed upstream in 6.16.0 since 29 August. The reason
  npm would not take the fix was a tilde: `express` 4 and its `body-parser` pin `qs: ~6.15.1`, which
  admits 6.15.x and nothing further. Everything else in the tree already allowed it — the MCP SDK's
  own Express 5 asks for `^6.14.0` and `googleapis-common` for a caret too — so the pin did not just
  affect the optional HTTP transport it came from. It pulled `googleapis-common`'s `qs` down with
  it, and that one runs on every call in every mode, stdio included. Moving to `express@^5` drops
  the tilde and `qs` resolves to 6.16.0 throughout, which closes all three. No source change was needed: `src/http.ts` uses `express()`, `.use`,
  `.post`, `.listen` and `express.json`, all unchanged in Express 5, and the security policy lives
  in pure helpers beside them. Since that transport has no vitest coverage, it was checked by
  running it: an unauthenticated request is still refused with 401, a foreign `Host` header with 403
  (the DNS-rebinding defence), a valid `initialize` returns the server info, and malformed JSON
  returns 400 without taking the process down.

- **`hono` lifted out of three advisories on the morning of the release.** It arrives through the
  MCP SDK, which is a runtime dependency, and the SDK's own `^4.11.4` range already allowed the
  fixed 4.13.7 — the same shape as the `qs` pin above, and the same one-line remedy. Caught because
  the pre-push check was run again rather than trusted: the tree audited clean the previous evening
  and did not the next morning, since these advisories were published overnight. **An audit result
  is a date, not a property** — the number belongs to the moment it was taken, and this entry says
  which moment. At the time of tagging the runtime dependency tree carries no known advisory. One
  finding remains on the development side (`@vitest/mocker`, reachable only by whoever already
  controls the test run): the fixed 4.1.11 is inside the declared range, but npm cannot resolve it
  here — the circular peer link between `vitest` and `@vitest/coverage-v8` aborts the install with
  `Cannot read properties of null (reading 'edgesOut')`. Left open deliberately rather than forced,
  because it ships to nobody and the workaround would touch the whole toolchain on release morning.

### Added
- **The comparison table has a fifth column: `aaronsb/google-workspace-mcp`.** It was found by a
  landscape scan, not by a cell moving, and what it exposed was our own selection rule: the columns
  had been picked by capability overlap, so a server an order of magnitude larger than the smallest
  column we carried sat outside the table while that column stayed in. It earns the place on the
  send row rather than on size — it is the only other server here that will refuse to send at all,
  through a `draft-only-email` safety policy that blocks send, reply, replyAll and forward, with a
  `no-delete` policy beside it. The row stays honest by naming where the promise lives: there,
  sending is the default and the refusal is an operator's environment variable; here, no tool to
  send was ever written. All twelve cells were read at `ccdf507` on 8 September 2026 and the
  evidence is in `docs/comparison-sources.json` — including the cells that are dashes for a reason
  worth stating, such as a search path that goes through `messages.list` rather than `threads.list`,
  where our own drift measurement was taken.
- **`SECURITY.md` now says why the egress checkpoint sits where it does.** Wrapping the auth
  client's `request` was described as an implementation detail; it is a property. A check in the
  tool or handler layer reads better and fails differently: a new code path simply gets no check,
  and nothing reports it. Both examples in the new paragraph are real — the other server's own
  comment records a hand-registered tool that shipped without a policy check, and this repository
  had the mirror image until the `--auth` probe was fixed in this same release.

- **The egress allowlist is now checked in both directions.** A test already proved that every call
  mailwarden makes has a rule admitting it. Nothing checked the opposite: a rule no call reaches any
  more. That is the one kind of allowlist drift that widens the guard instead of breaking it — an
  endpoint left standing open for a feature that has since been removed — and because nothing fails
  when it happens, only a test looking for it would ever find it. `checkEgress` and the new test now
  share one matching function, so the coverage check cannot rebuild the raw/normalised asymmetry
  differently and then confirm its own version of it. Verified by adding a rule nothing calls: the
  test fails and names it.

### Fixed
- **One code path built a Gmail client without the egress guard.** `getAuth` wrapped the client it
  returns, but `identifyStoredToken` — the `--auth` step that asks Gmail which mailbox the stored
  token belongs to — built its own from `loadSavedToken` and never wrapped it, even though the
  comment on the guarded client claims the probe steps of `--auth` run behind the checkpoint.
  Nothing escaped: that path only ever calls `users.getProfile`, which is on the allowlist, and it
  runs during interactive `--auth` with no attacker-controlled input. What was wrong was the shape,
  not the effect — a checkpoint each caller has to remember to attach is one a later caller will
  forget. `loadSavedToken` now guards every client it hands out, so there is nothing left to
  remember, and the redundant wrap in `getAuth` is gone rather than left to teach the old rule. Two
  tests hold it: the client `getAuth` returns refuses a send, and no call in `auth.ts` builds a
  client outside `guardEgress()`. The second exists because the first could not have caught this —
  the missed client behaved correctly, so only where it came from gave it away.

### Changed
- **The comparison table now dates itself by its stalest column, not its freshest.** The
  `comparison-table-verified` marker had to equal the newest check in
  `docs/comparison-sources.json`, so re-reading a single column re-dated the whole table — and
  because the 60-day age budget in `npm run smoke` is measured from that marker, it reset the
  budget for the columns nobody had looked at. Pulling one column forward could have kept the
  table permanently "fresh" while the other three aged untouched, which is the case the marker
  exists to catch. It is not hypothetical: the taylorwilsdon re-read above moved the marker from
  3 to 7 September and bought the other three columns four days they had not earned, so the
  marker goes back to 3 September and the sentence under the table says which column is newer
  and why. The new rule is strictly stronger — the oldest date can never exceed the newest, so a
  marker bumped without anyone re-reading a competitor still fails — and a failure now names the
  columns holding the marker back rather than just the mismatch.
- **The comparison table understated `taylorwilsdon`'s least-privilege story, and now says what his
  code does.** The cell read "`--read-only` narrows scopes; tiers narrow tools only", which was true
  about the switch we had read and silent about a second one that had been in his repository since
  February: `--permissions gmail:organize` builds the requested scope set from cumulative per-service
  levels, and his tool registry disables any tool whose declared scopes fall outside them — without
  scope-hierarchy expansion, so `organize` genuinely excludes `gmail.send`. The August round read
  only `auth/scopes.py` and `main.py` and never opened `auth/permissions.py`, so the error was ours
  and it ran in our favour, which is the direction an unchecked comparison cell always drifts. What
  survives as a caveat is the direction rather than the strength: his level is picked per service
  instead of derived from the enabled tools, and neither mode has a guard at the request itself.
  `docs/comparison-sources.json` moves to `54b1c56` with a note naming the files read, and the other
  ten cells in that column were brought forward across 43 commits by diff — no tool added or removed,
  still no `output_schema` anywhere, nothing touching snooze, unsubscribe, re-verification or
  `Authentication-Results`. A follow-up from csitte.at, checked here against `core/tool_registry.py` at
  the same revision rather than taken on trust, is recorded in that note: at the tool gate his
  tier filter and `--permissions` add up, and only `--read-only` is displaced by a permission
  level. No cell moves — ours names the two effects separately — and the column keeps its
  2026-09-07 date, because one file on one point is not a round over eleven cells.
- **`fast-uri` lifted out of four advisories, and `npm audit fix` refused as a remedy.** `ajv`,
  reached through the MCP SDK, resolved to `fast-uri` 3.1.5, which carries two SSRF and two
  host-confusion advisories; the lockfile now takes 3.1.7, which `ajv`'s own `^3.0.1` range allowed
  all along. Nothing in `package.json` moved, and no code path here parses a URI through `ajv` — it
  validates our own schemas — but an advisory of that class sitting next to a server that ships an
  SSRF guard of its own is worth closing while it is free. `nanoid` came along for the same reason,
  dev-only through vitest. The `qs` advisories were left standing in this round, and the automated
  remedy stays refused for the reason found here: `npm audit fix` downgrades `express` to 4.22.1 and
  `body-parser` to 1.20.4 and pins a nested `qs` 6.14.2, a version inside both advisory ranges. A
  fix that moves a vulnerable package rather than replacing it is not a fix. What this round got
  wrong was the conclusion drawn next to that: it read `body-parser`'s `~6.15.1` as a wall only
  upstream could take down. The pin was ours to remove — see the `qs` entry under Security above,
  which closed all three later in the same release cycle. Recorded rather than quietly rewritten,
  because the reasoning that held (an automated fix can be worse than the finding) and the
  reasoning that did not (therefore nothing here can fix it) came out of the same afternoon.
- **The Google report's severity was lowered, and the document says so.** `555806033` went from
  `S2` to `S3` on 2026-09-05 with no comment. Severity and priority are separate fields in that
  tracker: the priority is still `P2` and the status still `Assigned`, so this is not the
  deprioritisation "downgraded" can read like — a distinction the `gmail` session made when it
  forwarded the tracker mail, and worth keeping, because the drift document is the one place a
  reader learns what became of the report. Like the assignment before it, the change says nothing
  about a cause, a fix or a timeline.

## [0.18.0] - 2026-09-04

### Added
- **A `/mailwarden:triage` skill, so the operating rules reach the assistant before the plan.**
  The most important thing to know about this server — `search` re-verifies its hits, `bulk_modify`
  acts on the raw index, and a non-empty `unverifiedPredicates` means resolving the set with `search`
  first — has been in the tool descriptions all along, where it is read one call at a time and after
  the approach has been chosen. The skill states it up front, together with the rest of what only
  matters if it is known in advance: that `submittedMessages` is not a count of anything that
  happened, that `bodyCandidates` are sender-written links to show and never to fetch, that
  `what_changed` beats re-searching a slice, and that snoozed mail comes back only if the sweep runs.
  Its figures are covered by the same measurements test as the rest of the published prose.
- **`what_changed`: mailbox events since a point you already hold.** A recurring "what came in since
  I last looked" used to mean searching the whole slice again. This answers it from Gmail's own
  history feed in one call — arrivals, removals, and labels applied or taken off, grouped by label —
  and hands back the next id to keep. `get_profile` now returns the mailbox's current `historyId` so
  there is a first one to start from. It is **not** a cache: the only state involved is that single
  number, and it lives with the caller, so nothing about the mailbox is stored here and every call
  stays live. It reports events rather than state — a message marked unread and then read appears
  under both, and both happened — and an id older than the week Gmail keeps comes back as an error
  naming the fallback, never as an empty result, since "nothing changed" and "I can no longer tell
  you" call for opposite reactions. Read tier, `users.history.list` added to the egress allowlist.
- **`bulk_modify` can cross-check its match set against Gmail's label filter.** With
  `crossCheck: true`, each predicate derived from the query is re-run as `labelIds` instead of a
  query operator, and every message the two routes disagree about is left untouched and listed in
  `crossChecked.dropped`. It costs one list call per predicate — flat in the number of predicates,
  not per message — which is why the bulk path can afford it where `search`-style re-verification
  (one fetch per hit) never could. What it is worth is stated where it is implemented: a
  disagreement is evidence, agreement is not, since both routes read the same index. So
  `unverifiedPredicates` reports exactly what it reported before, and this does not become a
  second re-verification claim. A capped match set is refused rather than checked, because a
  message absent from an unfetched page is not a message absent from the label — that would drop
  mail on a pagination artefact. Off by default: the mechanism is cheap but its yield is
  unmeasured, and `scripts/probe-crosscheck.mjs` is the read-only way to find out whether the two
  routes ever diverge in a given mailbox.
- **`list_unsubscribe` finds the link a sender put only in the footer.** With no `List-Unsubscribe`
  header anywhere in the thread, the message body is searched and any unsubscribe links come back as
  `bodyCandidates`, each with the anchor text that identified it. They are reported and never fetched:
  a body link is a URL written by the sender, and requesting one would be the SSRF the no-URL-parameter
  rule exists to prevent, reached by a path that never passes the guard. They are not eligible for
  `unsubscribe`, which still reads the header alone, and `hasUnsubscribe` keeps describing the headers
  so no existing caller reads it differently. The vocabulary is narrow on purpose — "manage preferences"
  and its kin lead to account pages as often as to opt-out forms, and a wrong link offered as an
  unsubscribe link is worse than none. Costs one full thread fetch, and only in the headerless case.
- **`create_label` can colour a label, including one that already exists.** Gmail shows a label
  in colour only if it carries a `color` pair, and the label worth spotting at a glance — the
  snooze label, a triage bucket — was created long before anyone wanted it coloured. So passing
  `backgroundColor` and `textColor` to an existing name recolours it via `labels.patch` rather
  than doing nothing, which is the only way to reach a label already in the mailbox. The new
  endpoint is on the egress allowlist as its own entry, so the allowlist now holds fourteen rules
  over sixteen endpoints. What is validated here is the shape (`#rrggbb`) and the pairing, both
  documented and stable; membership in Gmail's palette is deliberately left to Gmail, because the
  two published versions of that palette disagree — Google's reference lists 102 values and
  `taylorwilsdon/google_workspace_mcp` carries 113 of which the documented set is a strict subset.
  A filter built on either would refuse colours Gmail takes or promise ones it refuses, so Gmail
  decides and its bare 400 is translated into a sentence that names the palette as the likely cause.

### Changed
- **Every comparison column re-checked, and the column choice now says what it selects for.** The
  three repositories were brought forward by diff against the revision on record — eleven commits
  at `taylorwilsdon` (an OAuth client-secret-file fallback and label colours on the existing
  `manage_gmail_label`), five at `a-bonus` (Docs, Drive and Sheets only), and none at all at
  `klodr`, whose recent `pushed_at` is Dependabot branches rather than its default branch. None of
  them touches a cell, and `docs/comparison-sources.json` records that this was a diff and not a
  second reading of the same lines. Google's column was re-read in full: the same ten tools.
  Separately, the footnote claimed the table shows the two largest community servers, which it does
  not — `GongRzhe/Gmail-MCP-Server` is larger than one of them and is archived, with 112,163 npm
  downloads in the month to 29 August 2026 against a last commit from August 2025. The footnote now
  says *still under maintenance* and names the server it leaves out, because the most installed
  Gmail MCP server being an unmaintained one is worth a reader knowing.
- **The Google report was assigned, and the document says so.** `555806033` moved from `New` to
  `Assigned` on the day it was filed. The contrast with the 2018 duplicate — closed Can't Repro
  without a comment — is now in the document, along with what an assignment does *not* mean: it
  says the report was accepted as worth looking at, nothing about a cause, a fix or a timeline.
  Learned from the `gmail` session, whose mailbox receives the tracker mail because the report was
  filed from there; this project has no mailbox of its own.
- **The comparison table has a row for sender authentication, and none of the four columns has
  it.** `taylorwilsdon` does not request the `Authentication-Results` header at all — his metadata
  header list ends at `List-Id`, right after `List-Unsubscribe` and `Precedence`, so the newsletter
  signals were taken and the authentication ones were not. `a-bonus` and `klodr` have no trace of
  SPF, DKIM or DMARC, and Google's tool reference documents no such field (it documents no return
  fields at all). Two of those repositories had moved on since the 2026-08-31 reading, so this row
  was checked against the HEAD of 2026-09-02 while the other cells still rest on the recorded
  revision — `docs/comparison-sources.json` now says that per column, rather than letting one fresh
  row make a whole column look re-read. What the row claims is evaluation, not access: a server
  that hands back raw headers gives a client the material, without telling it that only the first
  header counts.

## [0.17.0] - 2026-09-02

### Added
- **The read-state finding is now filed with Google, and it turns out not to be the first time.**
  `docs/gmail-thread-read-state-drift.md` records the tracker id, and a new section covers what the
  search before filing turned up: the same behaviour was reported in April 2018 and closed as
  "Can't Repro" without a single comment, along with a second report on an inconsistent unread
  counter closed the same way. The 2018 report named a suspected trigger that has since been
  retired, which may be why it stopped reproducing while the behaviour did not. Ours claims no
  cause; it adds counts from a named date, a control, a mailbox that does not exhibit the behaviour,
  and the endpoint comparison.
- **`get_thread` reports sender authentication.** Every message now carries an `authentication`
  field: the SPF, DKIM and DMARC results the receiving server recorded, the domains each check
  actually validated (`signedBy`, `mailedBy`, `headerFrom`), the `Return-Path`, and `authservId` —
  who is asserting all of it. The headers were already in every `format=full` fetch and were being
  discarded, so this costs no additional request and no additional scope.
  Asked in bridge thread `233` after a mail claiming to be from the Austrian federal computing
  centre could not be judged with mailwarden at all: the question "is this really from them?" had
  to be answered out of band, from DNS records and old mail, while the proof was sitting unused in
  the message. Three deliberate limits, because the source is attacker-supplied text: only the
  *first* `Authentication-Results` header is read (hops prepend theirs, so the first is the
  receiving server's; a message can carry forged ones below it, and `otherReports` counts what was
  skipped), every value is validated as a token or dropped rather than passed through, and a
  message with no report at all is marked `unchecked: true` — "nobody looked" must not read as
  "nothing wrong".
  A `full: false` fetch now names the headers it parses (`metadataHeaders`) instead of taking
  whatever `format=metadata` chooses to return. Otherwise `unchecked: true` — a claim about the
  *message* — could be produced by a *request* that never asked for the header, which is the same
  confusion `full: false` already avoids by omitting body and attachment fields rather than
  reporting them empty. A test parses one message with all headers and with only the requested
  ones and requires the same result, so a header added to the parse without being added to that
  list fails the suite.
- **Release round on the input space, and the one documentation error it turned up.** The parser
  was held against RFC 8601 systematically rather than by example — folded headers, comments before
  the authserv-id, quoted pvalues, versioned authserv-ids, null senders, IP literals, punycode,
  trailing and doubled separators, methods we do not model. All of it already answered correctly;
  the cases are now a regression net (`test/authentication.test.ts`). The documentation did not
  hold: it told a caller to compare `signedBy`/`mailedBy`/`headerFrom` with the `From` address
  "rather than assuming they match", which turns every forwarded message into a false alarm. A
  forwarded mail measured in a real mailbox has all three domains differing — rewritten envelope
  sender, the forwarder's own DKIM key, the original `From` — and is entirely genuine, which is
  what makes DMARC the result that carries meaning. Both the tool description and a new README
  section (*Judging a sender*) now say so, along with what a passing result does not mean.

- **The `threads.list` read-state finding is now a document of its own**
  (`docs/gmail-thread-read-state-drift.md`). It was only ever readable as a section inside the
  README's sales pitch, which is the wrong shape for the one piece of evidence this project has
  that nobody else has published: method, all three queries, both controls, the endpoint contrast
  and the three readings the measurements contradict, none of it requiring the reader to care
  about an MCP server. The README keeps the case and the headline figure and links to it, and the
  new file joins the corpus the measurement test scans, so a figure cannot appear there either
  without a recorded measurement behind it.

### Fixed
- **Comparison table: `taylorwilsdon`'s token encryption is not the same mechanism as ours.** The
  cell said a plain yes, in the same column as our `AES-256-GCM`, which reads as app-level token
  encryption. His `auth/credential_store.py` does something else: `LocalDirectoryCredentialStore`
  writes the credential with file mode `0600` and no encryption at all, and `GCSCredentialStore`
  delegates confidentiality to the bucket's own CMEK, explicitly with "no app-level key". Both are
  reasonable; neither is a token the application encrypted from a passphrase. The cell now names
  both mechanisms, and the footnote says what the row is actually asking — who holds the key.
  Found by re-reading the column in full rather than trusting the earlier entry.

### Changed
- **Every comparison column re-read in full, and every source revision now recorded rather than
  inferred.** The 2026-08-29 entry for `taylorwilsdon` was a delta check, and `a-bonus` and `klodr`
  carried SHAs reconstructed after the fact — three claims resting on something weaker than a
  reading. All four columns were checked against source at a named revision: 43 of 44 cells held,
  one did not (above). The notes in `docs/comparison-sources.json` now say what was read in each
  repository, so the next round starts from evidence instead of from a date.


## [0.16.0] - 2026-08-29

### Added
- **`--http` now warns when `download_attachment` has no download fence.** `destPath` comes from
  the client, so without `MAILWARDEN_DOWNLOAD_DIR` an authorized remote client can write to any
  path the server process can reach — an exposure `src/gmail.ts` already named in a comment while
  nothing acted on it. The warning names the risk and both ways out (set the directory, or run the
  `read` tier). Deliberately a warning and not a refusal, unlike the missing-bearer case: that one
  needs no credential at all, this one needs an authorized client, and refusing would break
  deployments that rely on today's behaviour. Silent when the fence is set, and silent for a
  `read`-tier deployment, which never registers the tool — warning about a tool that is not there
  is how operators learn to ignore warnings.
- **The consent flow's loopback server is now tested against a real socket.** `runConsentFlow`
  was the one function in `consent.ts` that opens a port and the only one with no test — its pure
  helpers were covered thoroughly, which made the module look well tested while its central
  security promise had nothing behind it. That promise ("binds to 127.0.0.1, not to every
  interface") is why `@google-cloud/local-auth` was replaced, and a server coming up on `0.0.0.0`
  would have answered every existing test identically. Now asserted: the bind address, the
  ephemeral port, a fresh high-entropy CSRF state per run that reaches Google, refusal of a
  foreign state *without* exchanging the code, survival of stray traffic mid-flow, the declined
  and failed-exchange paths, and that the port is free again afterwards.
- **A test keeps the sanitizer's assumption honest.** `sanitizeStructured` sanitizes values and
  leaves keys alone, justified by "there is no `z.record` in the tool layer" — a claim about the
  schemas that nothing checked. A `z.record`, `.passthrough()` or `.catchall()` in `tools.ts` now
  fails the suite, since it would make that comment false and let unsanitized (and with
  `__proto__`, structurally dangerous) keys through.
- **Every published measurement figure now names the measurement it came from.**
  `docs/measurements.json` records each one — mailbox, date, endpoint, query, and the bridge
  thread it is written down in — and a test refuses any figure in the prose that no measurement
  accounts for. The figures appear in eight places, including tool descriptions that ship inside
  `dist/`, and none of them said which run produced them. That cost real time on 2026-08-26: asked
  which figure held, the first source found gave the wrong answer ("ours is a typo"), and acting on
  it would have replaced one correct figure with another correct figure measured elsewhere.
- **Fixed while recording them: two measurements had merged into one date.** The README table said
  131 threads for `category:updates is:unread`, six other places said 132 for the same query, and
  both were dated 15.08. Both figures are right — 131 was measured that evening, 132 the night
  after when the query was re-run across both endpoints, and a message had arrived in between. Only
  the labelling was wrong. Each figure now carries its own date, and a test keeps 132 from being
  dated to the 15th again.
- **The comparison table now records which revision each claim was read at.**
  `docs/comparison-sources.json` names, per column, what was read and at which foreign commit;
  `npm run table-sources` compares those against the projects' current HEADs and says which
  columns are worth re-reading. The existing age check answers *when we last looked*, which is
  the weaker question — a table can be a week old and right because nothing changed, or a day
  old and wrong because the other project shipped that morning. That is exactly how
  `taylorwilsdon`'s least-privilege cell came to say "not offered" after he had added tool
  tiers. Deliberately not a gate: an active project moves daily, and a check that always fails
  is one nobody reads. What *is* gated (in the test suite, no network needed) is that every
  column in the README has a source entry and every entry says what was read — including
  `shaBasis`, which distinguishes a revision that was written down at the time from one
  reconstructed afterwards. Adopted from csitte.at's rule "no matrix cell without our own
  evidence"; their recorded SHA for `taylorwilsdon` and ours matched on 2026-08-26.
- **A test now guards the no-send promise against being overstated.** Every sentence in the
  repository that ties "mailwarden does not send" to an OAuth *scope* must appear in an allow list
  with a reason — the same shape as the egress guard, where a new endpoint fails the call until
  someone enters it. Google enforces no-send only for `gmail.readonly`; it accepts `gmail.modify`
  on `messages.send`, so a claim anchored on the scope is false for every tier but one. That exact
  sentence had been written and shipped twice (six files in 2026-08-13, the Workspace-neighbour
  section in 0.15.0) while a rule in `CLAUDE.md` forbade it both times — a rule you have to
  remember is not a control. The net matches the *shape* of the claim in both languages rather
  than particular wordings, which is what the 2026-08-13 grep got wrong.

### Fixed
- **`src/unsubscribe.ts` explained a refusal with the scope instead of the tool.** The comment said
  `mailto:` opt-outs are impossible because there is "no send scope" — but the `manage` tier holds
  `gmail.modify`, which Google does accept for sending. The reason is that no send tool exists and
  the egress guard refuses the endpoint. Found by the new guard on its first run.

### Changed
- **Line endings are pinned to LF** (`.gitattributes`, `* text=auto eol=lf`). Without it the
  repository had drifted: two files were stored CRLF while 79 were LF, and a diff touching them
  showed the whole file rather than the lines that changed — 2567 lines for a 9-line edit, with
  `git blame` equally useless. Five further files were renormalised in the same commit; verified
  with `git diff --ignore-cr-at-eol` that nothing but line endings changed. No effect on the
  published package.

## [0.15.1] - 2026-08-26

### Fixed
- **The new "next to a Workspace server" section overstated the no-send promise.** It said the mail
  half "authorizes with `gmail.readonly` or `gmail.modify` and has no compose path at all" — which
  attaches the guarantee to the scope. Gmail *does* accept `gmail.modify` on `messages.send`; only
  the `read` tier's `gmail.readonly` is enforced by Google. The section now says where the promise
  rests per tier (token on `read`, tool surface on `manage`) and names the egress guard as the
  floor under both. The rest of the README and `SECURITY.md` already drew this line correctly —
  the new paragraph was the one place that did not. Caught by csitte.at while mirroring the
  section, before they published the loose wording.

## [0.15.0] - 2026-08-26

### Added
- **`bulk_modify` can verify what actually landed** — `verify: true` reads the labels back after the
  batch and returns `verified` `{applied, notApplied, unverifiable}`. `unverifiable` is deliberately
  not `notApplied`: an end state that could not be read is a reason to look again, not to retry.
  The read-back goes through `threads.get` (format `minimal`), which answers for every message of a
  thread in one request — so a query-driven sweep costs one read per *thread*, not per message, and
  it needs no new entry in the egress allow list. Off by default, because a routine sweep should not
  pay for it silently.

### Changed
- **BREAKING (tool output): `bulk_modify` reports `submitted*`, not `modified*`.**
  `modifiedMessages`/`modifiedThreadCount`/`modifiedThreads` are now
  `submittedMessages`/`submittedThreadCount`/`submittedThreads`; `create_filter`'s `applied` block
  follows. The old names claimed an outcome nobody had measured: `users.messages.batchModify` answers
  `204 No Content` and silently ignores ids it does not recognise, so the count was the length of the
  input list, not a count of anything Gmail did. For an agent caller a false success is worse than an
  error, because it suppresses the retry that would have fixed it. Prompted by the same bug being
  fixed in `taylorwilsdon/google_workspace_mcp` (#1047, 2026-08-21), found there and checked here.
- **`CONTRIBUTING.md`** — build/test loop, the design rules that are not up for grabs (no send, no
  hard delete, no cache, tiers gate scopes), what to do when a change needs a new egress endpoint,
  and why the allow and deny lists in `src/egress.ts` are asymmetric on purpose.
- **README: how to run mailwarden next to a broad Workspace server.** The two are not mutually
  exclusive, and the argument for splitting mail off is the token rather than the tool count.

### Fixed
- **`get_thread` with `full: false` no longer reports an empty attachment list it never checked.**
  Gmail's `metadata` format carries no payload parts, so bodies and attachment metadata were
  returned as `""`/`[]` for every message — including one with a 203 KB PDF attached. The metadata
  answer now **omits** `plaintextBody`, `htmlBody` and `attachments` and sets `metadataOnly: true`;
  the tool description documents the `full` option for the first time and says when not to use it.
  Reported 2026-08-26 by two sessions using mailwarden daily, after an invoice came back as
  `attachments: []` from a `full: false` fetch and was nearly archived as attachment-less. Same
  class of defect as the `bulk_modify` counts below: a value nobody measured, presented as a
  measurement.
- **Comparison table: `taylorwilsdon` does narrow OAuth scopes — but not by tier.** The cell said
  "not offered", which was wrong: his `--read-only` switches the OAuth flow from `TOOL_SCOPES_MAP`
  to `TOOL_READONLY_SCOPES_MAP`, so the token really is asked for less. The coupling stops short of
  ours, though. Both maps are keyed by *service* (`gmail`, `drive`, `calendar`, …) and `main.py`
  passes the service list, so a tool tier changes which tools register without changing what the
  token may do — `--tool-tier core --tools gmail` still requests the full Gmail scopes. The row now
  says `⚠️ --read-only narrows scopes; tiers narrow tools only`. Read in his source on 2026-08-26;
  the service-vs-tool distinction was caught by csitte.at, who checked the claim against their own
  clone of his repository before mirroring it — the second time their verification corrected ours.
- **Comparison table: `klodr` does declare an `outputSchema` — for one tool.** Its
  `src/tools/output-schemas.ts` covers `download_email` and calls that the "first wave", with the
  remaining JSON-output tools tracked for a later release. The cell said "not offered"; it now says
  so per tool. Found by csitte.at checking every cell of the row against the other project's source
  before mirroring it, rather than copying our table.

## [0.14.1] - 2026-08-25

### Fixed
- **The egress guard's deny list now recognises the upload route.** `/gmail/v1/...` is not the only
  path Gmail serves a send on: hand `users.messages.send` (or `users.drafts.create`) a `media`
  argument and `googleapis` targets `/upload/gmail/v1/...` instead, which is how a large message is
  actually uploaded — both spellings are in Gmail's own discovery document. The deny rules were
  anchored at `/gmail/v1` and never saw that route. Nothing was reachable: those URLs are not on the
  allowlist either, so they were refused anyway. But they were refused by the fallback, and the deny
  list exists precisely so a later allowlist entry cannot re-open a send, and a broadly written one
  would have: allow uploads for attachments without anchoring the path tightly, and the send route
  comes with it. The deny list now matches a normalized path with upload prefixes
  stripped and repeated slashes collapsed; the allowlist deliberately keeps matching the raw path, so
  an upload URL can only ever be refused, never allowed.
- **A request redirected to another host is refused, and now says what redirected it.**
  `googleapis` rewrites the hostname from `GOOGLE_CLOUD_UNIVERSE_DOMAIN` in the environment, and a
  `rootUrl` client option does the same — either can aim an authenticated Gmail call at another host
  without a line of mailwarden changing. The environment is not mailwarden's to control: an MCP
  client config carries an `env` block per server entry, and those get copied between setups. The guard already refused these;
  what was missing was the diagnosis, because "request to a non-Gmail host" reads like a bug in
  mailwarden rather than as an environment that redirected it.

### Added
- **Every endpoint Gmail documents is now tested against the egress guard.** The previous tests were
  hand-written, which defends only against the spellings someone thought of — the same lesson the
  SSRF guards taught, where re-reading the code adversarially produced one finding and a generated
  corpus produced 13. `test/egress-corpus.test.ts` takes all 79 methods from Gmail's discovery document
  (rev 20260810). Each is checked in its canonical form — an endpoint mailwarden does not call must be
  refused — and the dangerous classes are checked again in every spelling Google actually serves
  (media upload, resumable upload, doubled slashes, trailing slash, query string, an address as
  `userId`), where the deny list itself has to be the one refusing them rather than the allowlist.
  Two more tests drive the real `googleapis` client, so the upload URLs and the redirected host are
  the library's, not hand-built.

### Changed
- **The multi-account isolation claim is narrowed to what it covers.** Threat 8 said a compromised
  model was "confined to the account whose server entry invoked it". True of a single *call* — the
  account is fixed before any tool is registered, so a call acts on its own entry's mailbox and no
  other. Not true of the *model*: with several accounts registered in one client, every one of those
  tool surfaces stands in front of the same model, so injected text read from one mailbox can emit a
  call against another. The threat's own example survives only because the second mailbox runs
  `MAILWARDEN_TOOLS=read` and has no `archive` tool to reach for — that is the tier doing the work,
  not the account boundary. The claim now reads per-call, and names the configuration rule that
  actually holds the line: at most one mailbox per client configuration carries write tools.
- **The multi-account section covers more than two mailboxes.** It was written for a pair and read
  as if a fourth entry were just a fourth line of JSON. Two things scale with the count: every full
  instance advertises 25 tools (8 `read` + 14 `manage` + 3 `filters`), and every registered account
  adds its tool surface to the same model context. Both are answered by the same configuration —
  one mailbox with write tools, the rest on `read` — which also leaves those entries on a
  `gmail.readonly` token, the one scope where no-send is enforced by Google rather than by
  mailwarden's tool surface. Also stated outright, because it is easy to assume otherwise: no tool
  reads across mailboxes, so a question about all four is four calls the caller combines.

## [0.14.0] - 2026-08-21

### Added
- **Tool failures are machine-readable.** A failing tool answered with `isError` and a sentence,
  which a human can act on and an agent can only pattern-match — against wording that changes with
  any commit. Every failure now carries a `code` (`not_authorized`, `needs_reauth`,
  `insufficient_scope`, `forbidden_operation`, `not_found`, `rate_limited`, `upstream_unavailable`,
  `network_error`, `invalid_input`, `internal_error`) and a `retryable` flag next to the message, so
  "wait and retry" and "re-run `mailwarden --auth`" are distinguishable without guessing. The
  classification is a pure function over the thrown error, and the envelope is wrapped around every
  handler at registration, so no tool can forget it. Errors carry no `structuredContent` on purpose:
  the SDK validates that against the tool's outputSchema, which describes a success.
- **One outbound request per sender is now a rule about the sender, not about one call.**
  `bulk_unsubscribe` never contacted a sender twice within a call, but nothing spanned calls — so a
  client that timed out and retried, or an assistant that ran the same request twice, told the sender
  a second time that the address is live. That is the one action mailwarden takes which reaches a
  stranger and cannot be taken back. The record now outlives the call (in memory, for the life of the
  server process) and `unsubscribe` shares it: repeated calls report `duplicateOf` and contact nobody.
  A sender is still recorded only once a request has actually gone out, so a refusal leaves the next
  thread its own try, and `unsubscribe` gained `force: true` for the deliberate retry after a failed
  endpoint. Both tools now declare `idempotentHint: true`. Deliberately not persisted: a file would
  be a second kind of local state beside the token, and mailwarden keeps none.
- **Egress guard: the no-send promise is now enforced in code, not just by the absence of a tool.**
  Every authenticated Gmail request goes through one checkpoint that refuses anything outside the
  endpoints `mailwarden` actually calls — and `messages.send`, `drafts.send`, all draft endpoints,
  `messages.import`/`insert`, permanent deletion and every `settings` branch except filters are named
  in a separate deny list checked *first*, so a careless future edit to the allowlist cannot quietly
  re-open one. Until now the promise rested entirely on the tool surface, which is only as good as
  every future change to this codebase; `gmail.modify` is a scope Google itself accepts for sending,
  so outside the `read` tier nothing below the tool layer said no. Tests drive the real `googleapis`
  client through the guard, so the checkpoint is verified against the library rather than against an
  assumption about which URLs it builds.

### Fixed
- **The injection sanitizer covered only half of every result.** Each tool answer ships twice — as
  fenced text and as `structuredContent` for clients that read the `outputSchema` — but only the text
  copy was stripped of invisible characters. A client that prefers the structured half (the half this
  project advertises) received mail subjects and bodies untouched. Both copies are now built from one
  sanitized object.
- **Invisible ASCII payloads survived the strip.** The character set knew zero-width, BiDi and C1
  characters but not the Unicode tag block (`U+E0000`–`U+E007F`), the best-documented way to hide a
  whole instruction inside a subject line, nor the variation selectors supplement. Both are stripped
  now, along with soft hyphen, Arabic letter mark, Mongolian vowel separator, Hangul fillers and
  interlinear annotation anchors. The rule is deliberately narrow — only characters that render as
  *nothing* are removed, so VS15/VS16 stay and a legitimate emoji still renders as one.

## [0.13.0] - 2026-08-19

### Added
- **`search` now says that spam and trash are outside its reach — and the docs say when to look
  there anyway.** Gmail excludes both folders from every query that does not name them, so a plain
  `from:someone` answers "nothing" about a mail that is sitting in spam, and nothing in the response
  marks the omission. Measured against a live mailbox: the same `from:` query returned 0 hits by
  default and 1 with spam included. The tool description now states the exclusion and tells a client
  to retry with `in:spam` before reporting that mail does not exist — because the reason mail gets
  misfiled is usually something the caller knows and the filter cannot: a signup, a password reset,
  an order confirmation from a minute ago. A new README section, *Looking in spam*, shows the
  queries and the two ways back (`modify_labels`, or a never-spam `create_filter`).
- **`scripts/probe-spam.mjs`** (repo-only, read-only, aggregate output — no address, subject or
  domain is ever printed) measures the two questions behind that change in a real mailbox: whether
  spam is reachable at all, and whether a folder review would have anything to work with. It is what
  produced the numbers above, and one number argues *against* building more: over one real spam
  folder, 89% of threads carry no mailing-list machinery, so "looks unlike bulk mail" flags nearly
  everything and filters nothing. The sharp signal — a sender the user has themselves written to —
  fired zero times there, on full addresses; at domain granularity it produced exactly one hit, and
  exactly one candidate domain was a freemail provider. Judging the folder stays out of the server;
  listing it, so the conversation can judge it, is now documented.

### Removed
- **The CodeGuilds badge, and with it our recommendation of that listing.** The page it linked
  to had been serving the `0.1.7` README since late July while its metadata kept tracking npm —
  so it showed "Version 0.12.0" above a body claiming 116 tests (there are 789), an `--http`
  bearer token that is "optional" (required since 0.2.0), a read-only mode of four tools (there
  are eight), and the search-index explanation this project measured and withdrew in 0.11.0.
  That last one is why this is a correction and not housekeeping: a claim we retracted stayed
  readable for weeks behind a badge we put in our own README. Metadata that updates while the
  text does not is the worst shape a stale mirror can take — the version is right, so nothing
  invites a second look. 0.12.0 argued that a signpost must not lead somewhere out of date; this
  badge led exactly there. The listing itself is untouched and may well be refreshed later — only
  our pointer to it is withdrawn.

### Security
- **`@google-cloud/local-auth` is gone; the consent flow is now in this repo** (`src/consent.ts`).
  That package is a sample helper frozen at 3.0.1 which pins `google-auth-library@^9` → `gaxios@6`,
  where four moderate `uuid` advisories live. It could not be updated, only removed. `npm audit` now
  reports none of them; the one remaining finding is `nanoid`, reached through `vitest → vite →
  postcss`, which is a devDependency and ships in nothing.
- **The callback server binds to 127.0.0.1.** local-auth called `server.listen(port)` with no host,
  so while the consent screen was open the callback endpoint was reachable from the whole LAN.
- **The authorization request carries a `state` parameter** and a callback is refused unless it
  comes back unchanged (compared in constant time). Without it, anything able to reach the callback
  could complete the flow with an authorization code of its choosing.
- **`prompt: "consent"` is now set.** Google returns a refresh token only on a user's first
  authorization unless asked again, which is why re-running `--auth` on a stale token could
  previously succeed and hand back credentials that could not be refreshed. That dead end is closed
  at the source rather than reported after the fact.
- A consent that is never completed now **times out after five minutes** instead of leaving the
  process waiting forever, and a request to the callback port that carries no OAuth parameters at
  all is ignored rather than aborting a consent still in flight.

### Changed
- **`googleapis` 144 → 176, `google-auth-library` pinned to exactly `10.5.0`.** The exact pin is
  deliberate: `googleapis` itself depends on that exact version, and a caret range resolves to a
  newer one, leaving two copies of the library in the tree — which surfaces as a type error about
  "separate declarations of a private property 'redirectUri'", not as anything that mentions
  duplication. Existing tokens keep working: a live `--check` against a token stored under the old
  stack authorized without a re-auth.
- **`checkCredentials` now validates the redirect URI** and returns it. It has to: this used to be
  local-auth's one genuinely clear error message, and dropping the package would otherwise have
  dropped the diagnosis with it. A credentials file without a loopback redirect now names the
  client type to create instead of failing somewhere inside the flow.

## [0.12.0] - 2026-08-17

### Added
- **`--auth` and `--check` now say where the docs and the issue tracker are.** mailwarden is
  installed far more often than it is visited — `npx` puts it to work without anyone seeing the
  repository — and until now no run named a place to look when something was unclear or broken. One
  line, at the end of the two modes a human sits and watches; **never in server mode**, where stderr
  is the host's log and a link is noise in a machine's transcript. The issue tracker is named only
  when something actually went wrong (a failing `--check`, or a consent that stored a token but
  could not call Gmail): the person whose setup just broke is the one who both needs it and has
  something worth reporting. It points at the repository rather than the product page because the
  README ships with the package and is corrected in the same commit as the code, while a mirrored
  page can lag a fix by days — and a signpost must not lead somewhere out of date. The URL is held
  against `package.json`'s `bugs.url` and `repository.url` by a test, since a rotted link sends a
  user who already has a problem to a 404.
- **The release smoke test now checks how old the comparison table's claims are.** That table is the
  only thing shipped here that asserts something about *other people's* software, and it fails in a
  way nothing else does: silently. Code breaks when its assumption stops holding; a stale cell just
  sits there — two of them did, both in `mailwarden`'s favour, which is the direction an unverified
  comparison always drifts. What a script can decide is not whether a cell is right (that means
  reading five foreign codebases) but whether anyone has looked lately, so `npm run smoke` now fails
  when the table's snapshot is more than 60 days old. A green run means *recently verified*, never
  *correct*. The date is one the README declares about itself in a marker rather than one scraped out
  of its prose, and the human-readable sentence under the table has to agree with it — a bumped
  marker over an old sentence would satisfy the tool while telling every reader something false.

### Changed
- **Comparison table rebuilt against the servers people actually reach for** (README, „Compared to
  other Gmail MCP servers"). Columns are now Google's first-party server, `taylorwilsdon`,
  `a-bonus/google-docs-mcp` and `klodr/gmail-mcp`; the hosted mcpemails.com moves into the prose.
  Two cells were stale and are corrected: `taylorwilsdon` and `klodr` do have batch label changes
  (by explicit message id, not over a query), and `taylorwilsdon` surfaces the `List-Unsubscribe`
  header without offering an opt-out action. Two rows added (inbox triage overview, server-side
  filters), both showing parity where it exists. Snooze and search re-verification re-verified as
  still unique; Google's server re-checked as Developer Preview and draft-only.
- **"Runs fully local" became "No vendor cloud — you operate the server", because the old row was
  flattering us and two competitors at once.** `a-bonus` documents a Cloud Run deployment
  (`TOKEN_STORE=firestore`, "no npx, no tokens, no local setup") and `taylorwilsdon` advertises
  central hosting over streamable HTTP with OAuth 2.1 as a headline feature — neither is "fully
  local", so a plain ✅ was wrong for both. But the same standard convicts `mailwarden`: `--http`
  is a remote deployment path too, and the row had us at ✅ while implying the others lacked one.
  The honest axis is not where the process runs but **who operates it**, which splits the table
  cleanly between the one vendor-hosted server and the four you run yourself — a distinction that
  matters, and on which `mailwarden` is deliberately *not* claiming an advantage over the other
  self-hosted servers. The footnote now names each one's remote path. Found by the session that
  maintains the product page, which checked the cell against `a-bonus`'s README instead of copying
  ours.

## [0.11.0] - 2026-08-16

A measurement that corrected our own central claim, a token-loss bug in `--auth`, and the two tools
that act on Gmail's index saying so themselves. No new OAuth scope, no re-authorization needed; one
additive output field on `bulk_modify`.

### Added
- **`bulk_modify` now names what it could not verify — `unverifiedPredicates`.** The bulk path acts on
  the index as given: re-verification costs one fetch per hit and a bulk op is sized in thousands, so
  `search` can afford it and this cannot. The result now lists the conditions the query carried that
  `search` would have re-verified and this did not (`+CATEGORY_UPDATES`, `+UNREAD`, `-INBOX`, …);
  empty means there was nothing to distrust. **A `dryRun` reports the same list**, because a rehearsal
  that re-reads the same index confirms how big the set is and nothing about whether it is right —
  reporting only the count would have made the dry run read as verification, which is the more
  dangerous half of the problem. `create_filter`'s `applyToExisting` sweep carries the same caveat in
  its description (but deliberately not the field: it builds its query from criteria and parenthesises
  them, so the list would report `[]` — "nothing to distrust" — for criteria that do carry `is:unread`).
  **Scope, measured rather than assumed:** the staleness documented under *Fixed* was measured on
  `threads.list`. The same query through `messages.list`, which is what this tool uses, returned 19
  hits with none stale — same mailbox, same minute, against 132 threads of which 114 were stale. So
  the known drift does **not** reach this path; the field says what was not checked, it does not claim
  the check would have found something. Additive: one new output field, no behaviour change, no extra
  API call (it is a pure function over the query string).
- **`scripts/probe-reverify.mjs` — hold the re-verification *premise* against a real mailbox.**
  `demo-reverify.mjs` proves what `search()` does when an index is stale, against a fake API we made
  stale on purpose; it cannot prove the premise underneath it — that Gmail's real index does this at
  all. Nothing in this repository ever measured that: the claim entered in `cec77aa` (23.06.2026) as
  an observation in a commit message and was repeated in README, SECURITY.md and on the website for
  eight weeks. The probe asks `threads.list` for a query, fetches each hit's live labels and re-checks
  them with the shipped `deriveLabelFilters` / `threadMatchesFilters` — every failing hit is a thread
  the index returned and the query excludes. It runs a small matrix by default (the query the docs
  used to single out, then the same one minus an operator each), which is how the *operator
  combination* explanation fell: the drift showed up in all of them, the plainest included.
  Read-only and metadata-only (`format: minimal` — no subject, sender or body is ever fetched); it
  prints counts and label names, no thread ids and no mail content. Repo-only, like the other probes.
  Its measurements are what corrected the documentation (see *Fixed*); note that the mailbox reachable
  from a given checkout may hold no unread mail at all (the first run here: `is:unread` returned 0 for
  the entire account, alongside 69 `category:updates` threads), in which case the run is **inconclusive
  rather than a clean bill** — zero true matches and a stale index produce the same zero.
- **`npm run site-notice` — the release ritual's last step, as a command instead of a memory.** The
  product page at [csitte.at/mailwarden](https://www.csitte.at/mailwarden/) is maintained by a
  different session in a repository this one deliberately never commits to, so a release reaches the
  page only if someone posts a message on the session bridge. Three releases in a row did not, and the
  page still described 0.7.0 while 0.10.0 was live. The check answers exactly one question — is there a
  message from us to that session **declaring** `announces: <this version>` in its frontmatter — and
  exits non-zero when there is not; npm's `postversion` runs it in warn-only mode so the reminder
  appears while tagging. It reads and never writes: the message itself is a judgement call (what on the
  page is now *wrong*, not what is in this changelog) and stays hand-written. Where no bridge directory
  is mounted (CI, a fresh clone) it reports SKIPPED rather than success — it never claims to have seen
  what it could not.
  **The declaration replaced a body scan, and it did so because the body scan failed on its first
  release.** Matching the version anywhere in the text reported a false OK for 0.11.0 within hours: an
  earlier message of ours contained that version only as an *example*, in a sentence explaining this
  check's own rules. Any text rule shares that failure mode — a version turns up in a plan, a quote, a
  caveat — and its cost is asymmetric: a false MISSING costs a second look, a false OK costs the step
  itself. The rules are pure functions with their own tests (the false-OK message is one of them),
  because the directory they normally read is absent exactly where the suite runs; ids still match
  token-exact (`gmail-csitte` is not `csitte`) and a broadcast is still not a notice. Repo-only, like
  the probes and the demo — not part of the npm package.

### Changed
- **Listed on Smithery as [`csitte/mailwarden`](https://smithery.ai/servers/csitte/mailwarden)** — it serves
  the 0.10.0 MCPB bundle. README says which of Smithery's two paths keeps the no-third-party property
  (`smithery install …` writes a local stdio entry; the toolbox/uplink path relays tool traffic through
  Smithery's gateway).

### Fixed
- **The explanation of *why* re-verification is needed was wrong — measured and corrected.** README,
  SECURITY.md, the code comments and the website all said Gmail's index "silently drops `is:unread` in
  some operator combinations". That entered in `cec77aa` (23.06.2026) as an unmeasured reading of a
  real symptom and was repeated everywhere since. A read-only measurement in a real mailbox (~70,000
  messages, 15.08.2026) reproduces the symptom and refutes the explanation. It is **`threads.list`**
  specifically — the call `search` goes through: `category:updates
  is:unread` returned **131** threads of which **17** held an unread message (87% stale),
  `is:unread -in:inbox` **235** for **99** (58%) — but the same query *without* `is:unread` returns
  800+, so the predicate is plainly being applied. It is applied against a **read-state the index has
  not caught up with**, and the drift is not tied to exotic operator combinations — the plainest of the
  three queries shows it too, with the lowest share (58%) but the most wrong threads in absolute terms
  (136). One hit carried a single label: `SENT`. A **second** mailbox measured the same way
  the same day showed **no drift at all** (zero raw-index hits for `is:unread`,
  though it is read-marked through the API many times a day), which is why the docs say a mailbox *can*
  drift rather than that Gmail does. What separates the two is open: volume (roughly three orders of
  magnitude), age, and the fact that no thread in the second was ever archived while still unread — the
  only shape a stale read-state shows up on, so it is a mailbox without the candidate rather than a
  counter-example to a cause. A server cannot tell in advance which kind of mailbox it is in, which is
  the argument for re-verifying at all. Narrowed once more before release: the same query through
  **`messages.list`** in the same mailbox in the same minute returned 19 hits, **none** stale. So this
  is not "Gmail search is unreliable" — the *thread-level* read state lags while the per-message one
  does not, which is why `search` (threads) re-verifies and why the message-level bulk path is a
  separate case. The behaviour mailwarden ships is unchanged
  and now better supported than before — in the same run, everything `search` dropped was genuinely
  read, and it discarded no genuinely unread mail. What changed is that the documentation now states
  what was measured, with the numbers, instead of a mechanism nobody had checked.
- **`--auth` could silently replace another mailbox's token.** Which file it writes is decided by
  `--account` / `MAILWARDEN_ACCOUNT` **alone**, never by the account picked in the consent screen — so
  authorizing a second mailbox from a checkout (a bare `npm run auth`, which passes neither) aimed
  straight at the first mailbox's `token.json` and overwrote it. Nothing failed: the success line
  ("authorized as <address>") was formally true, and the loss surfaced only at the next server
  restart, when a session found itself in the wrong mailbox. Reported 15.08.2026 by the two mailbox
  sessions that ran into it, and proven from both sides by Google's own grant mails — to the minute of
  the file write. Now `--auth` establishes both identities before writing: which account the existing
  file belongs to, and which one was just authorized. They must match, or nothing is written and the
  message names both addresses, the file, and the two ways forward (`--account <name>` for a second
  mailbox, `--force` to replace deliberately). Tokens written from now on record their account, so the
  check costs no call; an older one is asked live, once, so an existing install is covered on its very
  first run rather than one auth too late. **"Cannot tell" counts as a mismatch** — an unidentifiable
  token must not authorize its own replacement — with exactly one exception: a token Google itself
  rejects with `invalid_grant` protects nothing and is replaced with a note. A timeout is not that
  exception; it proves nothing about the token, and treating the two alike would let a flaky network do
  the damage this prevents. The target path is now also printed **before** the browser opens (the last
  moment `Ctrl-C` still helps) and named in the success line. `--auth` was never a no-op on an existing
  token and still isn't: the consent flow runs, the guard decides afterwards whether the result may be
  stored. Both reporting sessions reviewed the design before it was built, and two of the rules above
  exist because they found holes in the first sketch.
- **`npm run mcpb` release detection counted untracked files as a dirty tree.** In the publish
  workflow the downloaded `mcp-publisher` binary sat untracked in the checkout, so the CI-built 0.10.0
  bundle was named `-dev.<sha>.dirty` (the release asset was built locally on the clean tag instead).
  Only tracked changes count now, and the workflow builds the bundle before the publish steps.

## [0.10.0] - 2026-08-15

Triage signals on every search hit, dry runs for the three bulk tools, server `instructions` for
tool-search clients, and two new ways to install (Claude Code plugin, MCPB bundle) — plus one fix
to a 0.9.0 behaviour (a crafted `From` display name could take another sender's key). All additive:
no tool removed, no field changes meaning, no new OAuth scope, no re-authorization needed.

### Added
- **MCPB bundle as a release artifact.** `npm run mcpb` (`scripts/build-mcpb.mjs`) builds two bundles in
  `dist-mcpb/` — the format Smithery (`smithery mcp publish <file>.mcpb`) and the Claude Desktop extension
  directory accept for a local stdio server. `mailwarden-<version>.mcpb` is strict MCPB (`mcpb validate`
  + `mcpb pack`; the GitHub release asset / Desktop extension); `mailwarden-<version>-smithery.mcpb` is
  the same file set with the manifest's `tools` as the REAL MCP Tool objects (name, description,
  `inputSchema`, annotations) — Smithery's registry requires `inputSchema` per tool and rejects the strict
  MCPB tool shape with a 400 (smithery-ai/cli#787); its CLI passes manifest tools through unvalidated, so
  this variant matches the registry's `ServerCard.Tool` type exactly. Both are built from the PACKED npm
  package (`npm pack` → unpack → `npm ci --omit=dev` against this repo's lockfile), so they ship exactly the
  published files with a pinned dependency tree; the manifest (`mcpb/manifest.json`, one `user_config`
  knob: the tool tiers → `MAILWARDEN_TOOLS`) gets its `tools` from a real `tools/list` handshake against
  the staged tree, never by hand. Version discipline: the bundle version is `package.json`'s only when HEAD
  is a clean checkout of tag `v<version>` (or that tag's CI run); otherwise it is `<version>-dev.<sha>[.dirty]` in
  manifest AND file name, so a bundle from an unreleased `main` cannot be mistaken for the release. Checks
  before an artifact is written and again on the unpacked artifacts: handshake, version, every
  `${user_config.*}` placeholder has a default (Smithery leaves unresolved placeholders literal), strict /
  loose schema validation, size under Smithery's 25 MiB limit (6 MiB today), boot + read-tier gate from
  the UNPACKED bundle — the pack step drops files by pattern and this is the proof nothing dropped was
  needed. Runs in CI on every push and in the publish workflow (kept as a run artifact); the strict bundle
  is the GitHub release asset, the Smithery one is what `smithery mcp publish` takes. No server change:
  the bundle starts `dist/index.js` the way `npx mailwarden` would.
- **Claude Code plugin packaging.** The repository root now carries `.claude-plugin/plugin.json` (server
  entry `npx -y mailwarden`, i.e. the published package — the plugin ships no code of its own) plus one
  skill, `/mailwarden:setup`, which walks a user through the OAuth setup by reading the plugin's own
  `docs/SETUP.md` (no second copy of the instructions to drift) and starts from `mailwarden --check`.
  Loads with `claude --plugin-dir <clone>`; verified with `claude mcp list` (`plugin:mailwarden:mailwarden`
  connected). Neither the manifest nor the skill is part of the npm package. No `version` field on
  purpose: marketplaces then pin the commit SHA and follow pushes, and there is no second version
  number to keep in step with `package.json`.
- **Header-derived triage `signals` on every search hit, aggregated in `triage_digest`.** Four flags an
  agent can act on without opening the mail, each a documented header convention or MIME fact and never
  a guess from wording: `newsletter` (a non-blank `List-Id` or `List-Unsubscribe`, or
  `Precedence: bulk|list`), `automated` (`Auto-Submitted` other than `no` — RFC 3834 comments and
  `;` parameters understood —, `Precedence: auto_reply`, `X-Auto-Response-Suppress` with any value but
  `None`, or a machine local-part: no-reply / do-not-reply / mailer-daemon / postmaster / notification(s)
  / alert(s) / bounce(s), hyphen or underscore, quoted or bare — exact spellings only, so a person named
  "Noreen Reply" is not flagged), `calendar` (a `text/calendar` part or an `.ics` attachment, however
  deep in the MIME tree), `replyToMismatch` (any `Reply-To` mailbox on a domain that is neither `From`'s
  nor a subdomain of it in either direction — `news@e.brand.example` → `help@brand.example` is how
  marketing mail is built and stays silent; `a@brand.example` → `b@brand.example.evil` fires; domains
  compared case-folded, IDN and Punycode unified, trailing dot ignored). Addresses are read with a
  scanner that knows RFC 5322 quoting, comments, groups, several mailboxes and the obsolete source
  route — a display name containing a literal `<other@x>` cannot pose as the address, so the header
  corpus that locks the logic (RFC 3834 / 2919 / 2369 / 5322 shapes, IDN, real Apple / LinkedIn /
  Exchange forms, and the edges that must NOT fire — 22 wrong verdicts of the first cut, all found by
  the corpus) is what the release ships. Read off the thread's FIRST message — its origin, so a
  newsletter stays one after the user replies — from the `format=full` fetch `search` already makes,
  i.e. no extra API call and available in the `read` tier. `triage_digest` reports how many sampled
  threads carry each signal and, per sender, the union of its threads' signals. Empty means "nothing
  declared", not "personal". The same scanner now derives the *sender key* that groups
  `triage_digest` / `list_subscriptions` and dedupes `bulk_unsubscribe` per sender (`parseSender`), so
  a crafted display name cannot claim another sender's key there either.
- **`dryRun` on the three tools that act on many things at once** — `bulk_modify`, `bulk_unsubscribe`,
  `sweep_snoozed`. A dry run walks the *same* path as the real call up to the first write or outbound
  request and stops there: `bulk_modify` resolves the query and reports `matchedThreads` plus
  `labelsToCreate` (names in `add` that don't exist yet — reported, not created); `bulk_unsubscribe`
  reads every thread's headers, runs the same per-sender dedupe (as the real run would with every
  request succeeding) and reports the endpoint each thread that would be contacted `wouldCall` (its selection is now a pure function, `planUnsubscribe`, shared with the real
  run, so the two cannot disagree — a test holds them thread for thread); `sweep_snoozed` reports
  `dueLabels`/`dueThreads` and deletes no label, not even an empty one. Every dry-run result says
  `dryRun: true` and claims no outcome (`modified*`/`woken*`/`unsubscribed` are zero). The real
  runs gain the same descriptive fields (`matchedThreads`, `dueThreads`, `requests`) so a
  rehearsal and its execution read alike. Additive; every existing field keeps its meaning.
- **Server `instructions`.** The MCP `initialize` response now carries a short, tier-aware
  description of what the enabled tools can do and the two invariants an agent must know (no
  send, no permanent delete). Clients that defer tool definitions — Claude Code's tool search
  loads only tool *names* plus these instructions at session start — use exactly this text to
  decide whether to look for mailwarden's tools at all; before, mailwarden sent none. Under 2 KB
  for every tier combination (Claude Code truncates there), and a read-only deployment does not
  advertise snooze or filters. Scope-gated like the registration: a `filters` tier whose stored token
  is known to lack `gmail.settings.basic` registers no filter tools and advertises none.

### Changed
- **`from` in search hits, `get_thread` messages and subscription rows is normalised** to
  `Name <address>` (address lowercased, RFC 5322 comments dropped, a name with address syntax in it
  quoted) — a by-product of reading the structure off the raw header (see *Fixed*). A bare address stays
  bare; a header with no recognisable mailbox stays plain decoded text.
- **README: the snooze claim is now "mailbox-side snooze", not "the feature nobody else ships".** Another
  Gmail MCP server carries a local reminder list under the name snooze; what is unique here is that the
  snooze lives in the mailbox (label + sweep, visible in Gmail, survives a restart). Unsubscribe added to
  the comparison matrix.
- **`SECURITY.md`: mapped against published guidance.** New section citing the MCP Security Best
  Practices (spec 2026-07-28) and the OWASP MCP Security Cheat Sheet, and stating which control here
  answers which recommendation (stdio/loopback+token, scope minimization = tiers, SSRF guard, output
  fencing, URL never a tool parameter, `destructiveHint` on the tools a client should gate). Also
  names what only a client can deliver.
- **MCP SDK 1.29 → 1.30.0** (floor now `^1.30.0`): upstream stdio buffer limits, SSE keep-alive frames and
  stricter Content-Type validation. No behavioural change for mailwarden; the v2 SDK (spec 2026-07-28)
  is tracked in [`docs/ROADMAP.md`](docs/ROADMAP.md), not pulled by this range.

### Fixed
- **A crafted `From` display name could take another sender's key.** The sender key (the addr-spec) that
  groups `triage_digest` and `list_subscriptions` and dedupes `bulk_unsubscribe` per sender was read off
  the *RFC 2047-decoded* header. RFC 2047 says decoded text is text, never syntax — but a display name
  that decodes to `<legit@news.example>,` read as a second mailbox, so a mail Gmail shows as
  `evil@x.example` was filed under the newsletter's key: `list_subscriptions` merged it into that sender's
  row (and inspected the attacker's thread for the row's opt-out options), `bulk_unsubscribe` skipped
  the real newsletter as a duplicate if the attacker's thread came first. Since 0.9.0. Now the mailbox
  structure is read off the RAW header (`decodeAddressHeader`), only the display name is decoded, and it
  is re-emitted quoted whenever it contains address syntax; `parseSender` itself uses the same
  quote-/comment-aware scanner as the signals, so neither the raw form (`"<legit@x>" <evil@y>`) nor the
  encoded one can pose as another address. No send, no data leaves the mailbox either way — this was
  mis-grouping and a skipped opt-out, found in the release checks (round 4, fix-commit review), not
  reported.

## [0.9.0] - 2026-08-13

Sender-level subscription triage and bulk unsubscribe, plus a correction to the scope claim in
the threat model. All additive — nothing existing changes behaviour, and no re-authorization is
needed: `list_subscriptions` is a read-tier tool and `bulk_unsubscribe` needs only `gmail.modify`.

### Added
- **`list_subscriptions` (read tier) — who keeps writing, and can you get off the list.** Groups a
  mailbox slice by sender and reports each one's opt-out options in the same row: thread and unread
  counts, and the date span that sender was seen over. **No precomputed frequency**, deliberately:
  `oldestDate`/`newestDate` bound what the *sample* saw, not the sender's history, so `threads` across
  that span is the honest form of the question and the caller judges it with the sampling caveat in
  view (the field probe below is why). Opt-out options cost **one** metadata fetch per *sender* — on
  that sender's newest dated thread, or its first thread in the sample if none carry a parseable date
  — not one per thread. `optOut` is `one-click` / `link` / `mailto` / `none`, or `unknown` when that
  sender's fetch failed, which is deliberately distinct from `none`. `sendersFound` reports how many
  distinct senders the sample held *before* `topN` truncated the list, so a top-ten slice of forty
  cannot be mistaken for the whole answer. Contacts nobody. The grouping itself is a pure function
  over rows `search` already fetched.
- **`bulk_unsubscribe` (manage tier).** Unsubscribes from several threads in one call, taking thread
  ids — never a query, which would fire a request per matched sender before anyone had looked.
  Sequential, never parallel, and **at most one request per sender**: a second thread from a sender
  whose request already went out comes back with `duplicateOf` and no request, since two threads from
  one list share an opt-out and calling it twice only confirms the address twice. A sender counts as
  handled only once a request actually reached an endpoint — a refusal, or a connection that died on
  the way, leaves the next thread its own try, because nothing was confirmed to that sender either
  way. Where the skipped thread advertises a *different* endpoint (one sender, several lists) the
  reason says so, rather than letting a list the caller asked to leave stay quietly subscribed; the
  comparison is advertised-endpoint to advertised-endpoint, so a redirecting sender is not mistaken
  for a second list. Bounded on three axes because none of it can be undone: 25 threads per call, one
  request per sender, and a single **60-second budget** for the whole call — 25 × the single-request
  timeout would stall long past any client's patience, the same reasoning that gives a redirect chain
  one budget instead of one per hop. Threads left over are returned as `skippedOutOfTime` with a
  reason, not dropped. Partial success is reported per thread, matching `bulk_modify`. Every existing
  unsubscribe guard applies unchanged — the URL still comes only from the message's own header, only
  RFC 8058 one-click is performed, and `mailto:` never is.
- **`scripts/probe-subscriptions.mjs` — hold `list_subscriptions` against real mail.** Companion to
  the parser probe, aimed at this tool's one shortcut: options are read from a single thread per
  sender, which assumes any thread of a sender advertises what that sender offers. The script does
  the expensive thing instead — it inspects *every* thread of each sender and reports where the
  shortcut would have missed a better opt-out, alongside how the grouping fared on real `From`/`Date`
  headers and how far back the sample actually reaches. Strictly read-only: metadata only, no sender
  contacted, no printed URL visited. Repo-only, like the parser probe and the re-verification demo.
  **Its first run against a real mailbox settled three things and killed a fourth.** Held: the
  one-fetch-per-sender shortcut (26 extra threads across 8 senders, 0 missed opt-outs), the grouping
  (60 real `From`/`Date` headers, none unparsed), and `sendersFound` (8 of 31 senders shown — the cap
  was visibly needed). Killed: a `perMonth` rate this tool briefly carried. Every value it produced
  was extrapolated from a window of 0.1 to 6.5 days, the worst turning two messages a day apart into
  "59.8/month". Raising the threshold to half the reported unit stopped the overstatement but exposed
  the real problem — the span is bounded by `max` (≤100 threads), and a busy mailbox produces 100
  threads in days, so an honest rate was `null` for all 35 senders sampled. A field that is either
  absent or extrapolated is worse than no field, so it is gone: `threads` with both dates says
  strictly more, minus the false precision a model would have acted on.

### Fixed
- **`SECURITY.md`: corrected an overstated scope claim.** Threat 1 asserted that neither requested
  OAuth scope "can send mail" and that the no-send property was "enforced by Google". That is wrong
  for `gmail.modify`: Google lists it as an accepted scope for `users.messages.send` and
  `users.drafts.send`, and a probe against a `gmail.modify`-only token confirms it — both endpoints
  answer with a payload error (400/404) rather than 403 `ACCESS_TOKEN_SCOPE_INSUFFICIENT`, i.e. the
  request passes the authorization gate. The Google-enforced guarantee therefore holds only for a
  `read` deployment (`gmail.readonly`); in `manage`/`filters` deployments no-send rests on the tool
  surface — there is no send/compose/reply/forward tool and none can be registered at runtime. No
  send-free write scope exists for an installed app (`users.messages.modify` accepts only
  `mail.google.com`, `gmail.modify`, and the domain-wide-delegation-only `gmail.modify.restricted`).
  **No behaviour or scope change** — documentation only; the non-goals section now also states that a
  compromised *machine* can use the token directly, bypassing the tool surface.
- **`README.md` / `docs/SETUP.md`: same correction, plus the positive framing.** The setup guide
  claimed the requested scopes grant no send capability; it no longer does. Both documents now name
  `read` as the one tier whose no-send property Google enforces (`gmail.readonly` is rejected by
  Gmail's send endpoints), which is the honest — and stronger — way to state it.
- **`SECURITY.md`: the `uuid` advisory status was out of date.** It said no upstream fix existed. One
  does — later `googleapis` releases drop `uuid` rather than patch it — but raising our range alone
  would not clear the four advisories, because `@google-cloud/local-auth` (the one-time browser
  consent behind `--auth`) is at its own latest and pins `google-auth-library` to `^9`, whose
  `gaxios` 6 still pulls `uuid` 9. The section now says that, and names replacing that dependency as
  what would actually resolve it. The advisory count and the reachability analysis are unchanged and
  re-verified: `uuid`'s bug is in `v3`/`v5`/`v6` with a `buf` argument, and this tree calls only `v4`.

## [0.8.0] - 2026-08-11

Unsubscribe from mailing lists, and a release pipeline that verifies the artifact rather than the
source tree. All additive — nothing existing changes behaviour, and no re-authorization is needed.

### Added
- **Unsubscribe from mailing lists — two new tools.** `list_unsubscribe` (read tier) reports what
  opt-out options a thread advertises via its `List-Unsubscribe` header, contacting nobody — reading
  the newest message that actually carries the header, so a reply threaded onto a newsletter does not
  hide it. `unsubscribe` (manage tier) performs the RFC 8058 one-click opt-out. This is the only code
  path in mailwarden that reaches a host other than Google, so it is fenced accordingly (new threat
  class 9 in `SECURITY.md`): **the URL is never a tool parameter** — it comes from the addressed
  message's own header, so an injected mail cannot smuggle mailbox content into a query string; the
  request body is fixed and the response body is discarded unread, so the endpoint cannot answer with
  instructions; only senders who opted in via `List-Unsubscribe-Post` are automated, a bare link is
  handed back for a human, and a `mailto:` opt-out is never performed because mailwarden cannot send.
  SSRF guards on every hop: https and default port only, no credentials in the URL, at most three
  redirects, and each host must resolve exclusively to globally reachable addresses. Addresses are
  matched as **bytes** against the IANA special-purpose registries rather than as text, so every
  spelling of one address gets one verdict (`::1` and `0:0:0:0:0:0:0:1` alike) and an IPv4 embedded in
  an IPv6 — mapped, translated, NAT64 or 6to4 — is judged on its own account too; anything that does
  not parse as an address is refused. DNS resolution shares the request's 10-second budget. A sender
  offering nothing automatable yields `unsubscribed:false` plus the alternatives — not an error.
- **`scripts/probe-unsubscribe.mjs` — hold the List-Unsubscribe parser against real mail.** Prints
  each real header from your own mailbox next to what the parser made of it; `--vet` additionally
  runs the endpoint through the URL vetting and the address guard, so you also see whether the
  guards would let a genuine opt-out through rather than only that they block a hostile one.
  Strictly read-only — no sender is ever contacted and nothing in the mailbox changes. Repo-only,
  like the re-verification demo.
- **Every release is now verified as an installed package, not just as a source tree.** `npm run
  smoke` packs the tarball, installs it into a clean project with no credentials, and drives the
  real MCP handshake against it: all runtime imports must resolve, `initialize` must report the
  version in `package.json`, `tools/list` must contain no send-shaped tool, `MAILWARDEN_TOOLS=read`
  must still gate out the write tools, and `--check` must diagnose the missing setup rather than
  crash on it. It runs in CI and — crucially — as the last gate before the irreversible `npm
  publish`. The `uuid` override below is exactly the class of defect it exists to catch: invisible
  to a test suite that runs against this repo's own `node_modules`.
- **`SECURITY.md` documents why the account is not a tool parameter** (new threat class 8: acting on
  the wrong mailbox). A process serves exactly one account, fixed by `MAILWARDEN_ACCOUNT` in the
  server configuration and therefore outside the model's reach — so a prompt-injected call cannot
  switch mailbox, and tool tiers and scopes stay resolved per instance (a read-only work account
  next to a full-access private one). The cost — one server entry per account — is stated too.
- **CI on every push and pull request to `main`** (Node 20 and 22). The only workflow before this
  fired on a version tag, so a broken commit stayed invisible until release — when the tag was
  already pushed.

### Changed
- **The dependency tree used in development now matches what users get.** A `uuid` override was
  forcing a patched version locally; npm `overrides` apply only to the root project, so it cleared
  our `npm audit` while every user still resolved the original version — and we were testing a tree
  nobody runs. Removed. `SECURITY.md` now documents the resulting googleapis-chain advisories and
  why they are not reachable (`uuid.v4()` is called without the affected `buf` argument).

## [0.7.0] - 2026-08-10

Multiple Gmail accounts, a setup doctor, and a published threat model. All additive — an existing
single-account setup keeps working untouched, with no re-authorization.

### Added
- **Multiple accounts.** `MAILWARDEN_ACCOUNT=<name>` selects a named account whose refresh token
  lives in `token.<name>.json`; `mailwarden --auth --account <name>` provisions it. One shared
  `credentials.json` authorizes several Gmail accounts — run them side by side by registering the
  server once per account, each instance fully isolated (own token, own granted scopes, own tool
  surface). Account names are case-insensitive and stored lower-cased, so a name always maps to
  exactly one mailbox on every filesystem. Unset means the default `token.json`, exactly as before.
- **`mailwarden --check` (setup doctor).** Diagnoses the OAuth setup end to end and prints a
  concrete fix for anything wrong, instead of failing cryptically on the first Gmail call: the
  `credentials.json` shape (telling an unreadable file apart from a missing one), whether a token
  exists and whether it is encrypted, whether the granted scopes cover the enabled tiers (by
  capability — `gmail.modify` satisfies a read-only deployment), and one live Gmail call. Reports
  the active account and any others it finds, and names the matching `--account` in every
  remediation. Exits non-zero on failure, so it works as a CI/health check. `--doctor` is an alias.
- **[`SECURITY.md`](SECURITY.md) — a published threat model.** Trust boundary, data flow, the
  mitigations for seven threat classes (prompt-injection exfiltration, destructive actions, stale
  state, token theft, the HTTP listener, path traversal), explicit non-goals, and a private
  vulnerability-reporting path.
- **Runnable re-verification demo** (`scripts/demo-reverify.mjs`). Credential-free proof that
  `search()` drops the Gmail index's `is:unread` false positives — it drives the real `search()`
  against a deliberately loose fake index, asserts the outcome, and runs as part of the test suite.
- **README: a named comparison against other Gmail MCP servers**, plus a worked example of why
  live re-verification matters.

### Changed
- **CLI errors print one actionable line instead of a stack trace.** Unexpected faults still say
  how to get the full error; `MAILWARDEN_DEBUG=1` forces it for everything.

### Fixed
- The "could not be read" message for an unreadable `credentials.json` no longer prints
  `(undefined)` when the underlying error carries no errno.

## [0.6.1] - 2026-08-09

Non-breaking robustness and edge-case hardening from a full-codebase review. No API or tool changes.

### Fixed
- **Search survives a concurrently-deleted thread.** A single `threads.get` that fails because a hit
  vanished between the list snapshot and the fetch (deleted or moved — e.g. by another client or an
  auto-trashing filter) no longer aborts the whole search; that one candidate is skipped instead. The
  underlying `threads.list` stays unguarded, so a systemic auth/network failure still surfaces.
- **Transient network failures are retried.** `withBackoff` now retries network-level errors that carry
  no HTTP status (`ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`, `"socket hang up"`), not only
  `429`/`5xx` — a dropped socket mid-sweep rides out the blip instead of failing immediately.
- **Snooze accepts hyphen-separated presets.** The negative-offset guard treats `-` as a sign only at a
  token boundary, so `in-3-days` and `monday-9am` are parsed as intended rather than rejected as
  negative offsets (a genuine `in -3 days` is still refused).
- **`--http` rejects a malformed `PORT`.** A non-numeric `PORT` now fails fast with an actionable
  message instead of passing `NaN` to `listen()` and silently binding a random port.
- **`unsnooze` preserves manual sub-labels.** It strips only the parent and real dated snooze labels,
  leaving a hand-made bucket like `MCP/Snoozed/Archiv` intact — the same validity rule `sweep_snoozed`
  already uses.

### Changed
- **`list_snoozed` fetches subjects concurrently** (bounded pool) instead of one thread at a time,
  speeding up large snooze backlogs.

## [0.6.0] - 2026-08-07

### Added
- **Scope-derived, scope-gated tiers.** The OAuth scopes requested at `--auth` are now derived from the
  enabled tool tiers: `read` asks for `gmail.readonly`, `manage` for `gmail.modify`, and
  `gmail.settings.basic` is requested only when the `filters` tier is on (default, all tiers, is
  unchanged: `gmail.modify` + `gmail.settings.basic`). The granted scopes are recorded in `token.json`,
  and the filter tools are hidden at startup when the stored token lacks `gmail.settings.basic` (with a
  hint to re-run `--auth`) instead of being advertised and failing at call time. Tokens written before
  this (no recorded scope) and encrypted tokens are advertised as before, with the runtime
  insufficient-scope message as the fallback.
- **Tool tiers (`MAILWARDEN_TOOLS`).** Advertise only the tool tiers a deployment needs —
  `read` (read tools), `manage` (mailbox mutations, snooze, downloads), `filters` (filter CRUD).
  Comma-separated, default all three. Keeps the surface focused (progressive disclosure) — e.g.
  `read,manage` skips filter management, the only tier whose tools need `gmail.settings.basic`.
  `MAILWARDEN_READONLY=1` is now shorthand for `MAILWARDEN_TOOLS=read` (unchanged behavior);
  `MAILWARDEN_TOOLS` is authoritative when defined (a blank value is a startup error, not "all").
- **`triage_digest` tool.** A read-only, structured overview of a mailbox slice (default `in:inbox`)
  for triage *decisions* rather than reading: top senders (with per-sender unread), label buckets,
  age buckets (`last24h`/`last7d`/`last30d`/`older`/`undated`), and unread + attachment counts. Samples
  up to `max` (≤100) of the most recent matches and flags `hasMore` when more matched. Adds no new scope
  (runs under `gmail.readonly`) and is available in `MAILWARDEN_READONLY` mode. Aggregation is a pure,
  fully-tested function over the summaries `search` already returns — no extra API calls beyond that search.
- **Snooze presets.** The `snooze` tool's `until` argument now accepts natural presets in addition to
  an explicit `YYYY-MM-DD` — `today`, `tomorrow`, `weekend` (next Saturday), `next week` (next Monday),
  a weekday name (`monday`–`sunday`, resolved to the next occurrence), or `in N days`. Resolution happens
  server-side, so the caller no longer has to compute the date (a common source of off-by-one and
  wrong-timezone snoozes). Explicit dates behave exactly as before.
- **Time-of-day snooze.** `until` now also accepts a clock time — a date+time (`2026-06-20 9am`,
  `2026-06-20T17:00`), a preset with a trailing time (`tomorrow 9am`, `monday 8:30`), or `in N hours`.
  A timed snooze is stored as a `MCP/Snoozed/YYYY-MM-DDTHHMM` label (minute precision, local time) and
  resurfaces at the first sweep on/after that minute, so wake latency equals the sweep interval
  (run `sweep_snoozed` on demand, or set `MAILWARDEN_AUTO_SWEEP=1` for an hourly sweep). Bare-date
  snoozes are unchanged — still due for the whole day.

## [0.5.0] - 2026-08-06

### Added
- **Optional token encryption at rest.** Set `MAILWARDEN_TOKEN_PASSPHRASE` to a passphrase and
  `token.json` is stored AES-256-GCM-encrypted with a scrypt-derived key, so a copy of the file
  (backup, synced folder, another machine) is useless without the passphrase — closing the gap
  that `mode 0o600` leaves on Windows. Opt-in, mirroring the `--http` / `MAILWARDEN_TOKEN` pattern;
  unset keeps today's plaintext behavior. Re-run `mailwarden --auth` once after setting the key to
  encrypt an existing token. An encrypted token with a missing or wrong key yields an actionable
  error instead of a misleading "not authorized" prompt. This defends against file theft, **not**
  against malware running as the same user (which can read the passphrase from the environment).

### Changed
- **`homepage`** now points to the canonical project page (`https://www.csitte.at/mailwarden/`)
  instead of a GitHub README anchor, so npm and downstream scrapers (Glama, CodeGuilds) link there;
  added a website badge to the README. Metadata only — no behavior change.

## [0.4.0] - 2026-08-04

### Added
- **`get_profile` tool.** Returns the connected account's email address plus total
  message/thread counts — so an agent can confirm *which* mailbox is wired up before a
  bulk or filter action, or use it as a cheap liveness check. Read-only, no additional
  OAuth scope (works under `gmail.readonly`), and available in `MAILWARDEN_READONLY` mode.
  Gmail's incremental-sync `historyId` is deliberately not surfaced (syncing is a non-goal).
- **Filter management.** New `list_filters`, `create_filter`, and `delete_filter` tools for
  Gmail's server-side auto-triage rules. `create_filter` supports label actions only (criteria →
  add/remove labels, by name or id — unknown names auto-created); it deliberately **cannot create a
  forwarding filter**, which would be an exfiltration path, keeping the no-send guarantee intact.
  `list_filters` still surfaces any `forward` address on existing filters so it can be audited.
  `create_filter` also accepts `applyToExisting: true`, which — after creating the rule — builds a Gmail
  search from the criteria and runs a one-off bulk modify over mail already in the mailbox (up to
  `maxMessages`, default 1000), returning the outcome under `applied`. Guardrails: it requires a positive
  criterion (an exclusion-only rule would sweep almost the whole mailbox and is refused), plain values
  are quoted so they can't break out of the query, a backlog failure is reported in `applied.error`
  rather than raised (the filter still stands), and `create_filter`/`bulk_modify` are now marked
  `destructiveHint` since they can bulk-trash. Empty `bulk_modify` queries are rejected.
  This adds the `gmail.settings.basic` OAuth scope — **existing users must re-run `mailwarden --auth`
  once**; until then filter calls return an actionable insufficient-scope message. Not registered in
  `MAILWARDEN_READONLY` mode.
- **Label management.** New `create_label` tool creates a user label (idempotent —
  returns the existing id if the name is already taken) and supports nested labels via
  `/` (each missing parent level is created too). `modify_labels` and `bulk_modify` now
  advertise that `add`/`remove` accept a plain label **name** as well as an id — an
  unknown name in `add` is created automatically, an unknown name in `remove` is ignored.
  (The name-resolution itself already shipped; this exposes it and adds the explicit tool.)

### Security
- **Closed 4 transitive `npm audit` advisories** via `overrides` (none on mailwarden's own
  code path): `fast-uri`, `hono`, `ip-address`, `postcss`. Each pinned to an in-range fix,
  no major bumps; `npm audit` is back to 0 vulnerabilities.

## [0.3.0] - 2026-08-03

### Added
- **Guided `--auth`.** Before opening the browser, `mailwarden --auth` now validates
  `credentials.json` and, on any problem, prints an actionable message (missing file,
  unreadable file, invalid JSON, not an OAuth *client* file, missing `client_id`/`client_secret`)
  with a pointer to `docs/SETUP.md` — instead of local-auth's cryptic `Cannot find module` /
  `Cannot read properties of undefined`. After consent it makes one live Gmail call and
  confirms the authorized account (`✓ mailwarden authorized as you@example.com`), so a
  credential that stored but can't actually call Gmail is caught immediately.

### Fixed
- **Build from source now produces `dist/`.** Added a `prepare` script so an
  install from the git source (`npm install github:csitte/mailwarden`, or a
  source-based build) compiles TypeScript instead of leaving `bin` pointing at a
  non-existent `dist/index.js`. Consumers installing the published npm package are
  unaffected — the tarball already ships `dist/`, and `prepare` doesn't run for
  registry installs.

## [0.2.0] - 2026-08-02

### Security
- **`--http` is secure-by-default.** The HTTP listener now binds to `127.0.0.1`
  instead of every interface, and **refuses to start without a `MAILWARDEN_TOKEN`**
  (set `MAILWARDEN_ALLOW_NO_TOKEN=1` to opt into an unauthenticated endpoint on a
  trusted network). On a loopback bind it validates the `Host` header as a
  DNS-rebinding defense. New env vars: `MAILWARDEN_HOST`, `MAILWARDEN_ALLOW_NO_TOKEN`,
  `MAILWARDEN_ALLOWED_HOSTS`. The request body is now capped at 1 MB.
  **Breaking for `--http` users who ran without a token** — set one, or opt out explicitly.

### Fixed
- **Dead/revoked refresh token now yields an actionable error.** An expired
  `invalid_grant` (e.g. a "Testing" consent screen's 7-day expiry) surfaces as
  "Run `mailwarden --auth` to re-authorize" instead of a cryptic OAuth failure.

### Changed
- **One OAuth token refresh per process, not per tool call.** The authenticated
  client is cached for the process lifetime; previously every tool call rebuilt it
  and forced a fresh token-endpoint round-trip before the actual Gmail request.
- **`bulk_modify` reports truncation.** The result carries a `capped` flag, set
  when more messages matched than `maxMessages` (only the first `maxMessages` are
  processed) so callers can raise the cap or re-run instead of silently missing mail.

## [0.1.10] - 2026-07-25

### Fixed
- **`download_attachment` annotation corrected:** `idempotentHint` was `true` but
  the tool never overwrites (a second call with the same args writes `file-1.pdf`),
  which is non-idempotent. Now `idempotentHint: false`, matching the described
  behavior. (Caught by Glama's tool-definition-quality evaluation.)

## [0.1.9] - 2026-07-24

### Security
- **Cleared all `npm audit` advisories in the dependency tree** (`npm audit` now
  reports 0 vulnerabilities). None were on mailwarden's runtime path — all were
  transitive (chiefly via `@modelcontextprotocol/sdk`'s `hono` stack, which the
  server does not use; its HTTP mode runs on `express`) — but the tree is now
  clean so security scanners and Dependabot stop flagging it:
  - `@hono/node-server` forced to `^2.0.5` via `overrides` (fixes GHSA-frvp-7c67-39w9,
    path traversal in `serve-static` on Windows; the SDK still pins `^1.19.x`, so
    an override is the only way to lift it).
  - `hono`, `fast-uri`, and `body-parser` bumped to patched versions within range.

## [0.1.8] - 2026-07-23

### Added
- **`bulk_modify` tool:** batch label changes for every message matching a Gmail
  query via `messages.batchModify` — 1000 messages per API request instead of
  one modify per thread, with per-chunk partial-success reporting
  (`matchedMessages` / `modifiedMessages` / `modifiedThreadCount` /
  `modifiedThreads`, capped at 500 ids / `failed`). Rejects a call with neither
  `add` nor `remove` before spending any API quota; the description states that
  the query hits Gmail's index without search's live re-verification.
- **Structured outputs:** every tool declares an `outputSchema` and returns
  validated `structuredContent` alongside the fenced JSON text. Array results
  are now wrapped in objects: `list_labels` → `{ labels }`, `list_snoozed` →
  `{ snoozed }`.
- **Read-only mode:** `MAILWARDEN_READONLY=1` registers only the read tools
  (`search`, `get_thread`, `list_labels`, `list_snoozed`).

### Changed
- **`sweep_snoozed` is batched:** wakes due messages via `messages.batchModify`
  (listed per label with `messages.list`) instead of one `threads.modify` per
  thread — a 250-thread sweep is now a handful of API calls. The result gains
  `failedCount`/`errors`; a label whose batch fails is kept for the next sweep
  (snoozes are never lost), and `--sweep` logs failures.

## [0.1.7] - 2026-07-23

### Added
- **`search` is paginated:** pass `pageToken`, get `nextPageToken` back when more
  results exist. The result shape changed from a bare array to
  `{ threads, nextPageToken? }`.
- **MCP tool annotations** (`title`, `readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`) and structured `USE WHEN / DO NOT USE /
  SIDE EFFECTS` descriptions on all 14 tools.
- **Prompt-injection fencing:** every tool result is wrapped in
  `<untrusted-tool-output>` markers (breakout-neutralized) and stripped of
  invisible/BiDi-override characters (`src/sanitize.ts`).
- **RFC 2047 header decoding** — non-ASCII Subject/From/To
  (`=?UTF-8?B?...?=`) now arrive as readable text.
- **429/5xx retry with exponential backoff** on every Gmail API call.
- `docs/ROADMAP.md` — planned work and non-goals.

### Changed
- **`download_attachment` never overwrites:** an existing file gets a numeric
  suffix (`file-1.pdf`); the response reports the path actually used. The
  `MAILWARDEN_DOWNLOAD_DIR` fence is realpath-canonicalized and re-checked
  after directory creation, so a symlinked subdirectory can no longer escape it.

### Fixed
- `google-auth-library` is now a declared dependency (it is imported directly;
  strict installers like pnpm failed the build on the phantom dependency).

## [0.1.6] - 2026-07-20

### Fixed
- **`mailwarden --auth` now always runs the browser consent flow.** Previously
  `getAuth` short-circuited on any stored `token.json` *before* checking whether
  it was an interactive re-auth, so once a refresh token had expired (Google
  expires them every 7 days while the OAuth consent screen is in "Testing",
  surfacing as `invalid_grant`) running `--auth` returned the dead token, never
  opened a browser, and still printed a success message. Re-auth is no longer a
  silent no-op. If Google completes consent without returning a refresh token,
  `--auth` now fails with a clear message instead of reporting false success.

## [0.1.5] - 2026-07-19

### Added
- **Published to npm** — install via `npx -y mailwarden`, no clone/build needed.
- `mcpName` field + `server.json` for listing in the official MCP registry.
- `repository`, `homepage`, and `bugs` metadata so the npm and registry pages
  link back to the source.
- `prepublishOnly` script (`build && test`) so a stale `dist/` can never ship.
- README now leads with an `npx` quick-start; Claude Desktop JSON snippet and a
  "from source" section added.

### Added (test suite)
- **Test suite expanded from 46 to 82 tests** — now covering `parseMessage`,
  `getThread`, `getThreadSubject`, `listThreadIdsByLabel`, `ensureLabel`,
  `trash`/`untrash`/`deleteLabel`, `search` pagination + chunked early-break,
  the `downloadAttachment` directory fence, `snooze`/`unsnooze`/`listSnoozed`,
  sweep label arguments, and the full `auth` module (token load, consent flow,
  persistence, error paths) via a mocked `@google-cloud/local-auth`.
- `npm run coverage` (new `@vitest/coverage-v8` dev-dependency): 100 % line and
  function coverage, ~99 % statements on `auth`/`gmail`/`snooze`; `index.ts`
  (CLI/transport wiring) and `tools.ts` (declarative MCP registration) are
  excluded from the report.

## [0.1.4] - 2026-07-19

### Fixed
- **HTTP transport: fresh `McpServer` per request.** A single shared server was
  `connect()`ed to a new transport on every POST; each connect replaces the
  previous transport, cross-wiring concurrent requests. Stateless mode now
  builds a per-request server (`makeServer()`), as the SDK intends.
- **Snooze sweep uses the local calendar date, not UTC.** East of Greenwich a
  sweep shortly after local midnight still saw yesterday's date and woke
  today's snoozes hours late.
- **Sweep can no longer lose snoozes.** A dated label is only deleted after a
  listing proves it empty; previously the label was deleted even when the
  drain loop hit its iteration cap, leaving archived threads without their
  snooze label — never to resurface.
- **Sweep and `list_snoozed` filter by exact `labelIds`** (new
  `listThreadIdsByLabel`, fully paginated) instead of a `label:"…"` search
  query — the search index can lag behind just-applied label changes, and the
  old path fetched full thread bodies it never needed. `list_snoozed` is no
  longer capped at 100 threads per date.
- **Non-UTF-8 bodies decode correctly.** `collectBodies` now honors the
  part's `Content-Type` charset (ISO-8859-1 / windows-1252 mail was mojibake);
  unknown charset labels fall back to UTF-8.
- **`snooze` rejects impossible dates.** `2026-99-99` passed the format regex
  and produced a label that would not become due for months; dates are now
  validated as real calendar dates and must not lie in the past.
- **Sweep never deletes non-dated sub-labels.** A manual label like
  `MCP/Snoozed/Archiv` was matchable by the dueness check; only strict
  `YYYY-MM-DD` suffixes are swept.
- **Label names resolve case-insensitively** in `modify_labels`/`ensureLabel`,
  matching Gmail's case-insensitive uniqueness — `todo` no longer triggers a
  doomed create when `ToDo` exists.
- **Quoted queries disable the search post-filter.** A literal `is:unread`
  inside a quoted phrase was parsed as a predicate and wrongly dropped hits.
- **`search` follows `pageToken`s** when collecting candidates — a single list
  page may return fewer threads than requested even when more exist.
- The MCP handshake reports the real package version (was hardcoded `0.1.1`).
- `--auth` fails with a clear message when `credentials.json` is missing or
  malformed (was a bare `TypeError`).

### Changed
- `search` fetches thread details in parallel chunks of 8 (was strictly
  sequential — a filtered search could take many seconds).
- `download_attachment` creates the destination directory, and honors a new
  `MAILWARDEN_DOWNLOAD_DIR` env var that confines writes to that directory —
  strongly recommended for HTTP-hosted deployments, where an unconfined
  `destPath` amounts to an arbitrary file write on the server.
- HTTP bearer-token check uses a constant-time comparison.
- `MAILWARDEN_AUTO_SWEEP=1` sweeps once at startup (first tick used to be an
  hour away); the timer no longer keeps a closing process alive (`unref`).
- `token.json` is written with mode `0600` (contains a refresh token).
- Tool registration migrated from the deprecated `server.tool()` to
  `server.registerTool()` (SDK ≥ 1.12 API); test suite grown to 46 tests.

## [0.1.3] - 2026-07-19

### Fixed
- **Attachments with a `Content-ID` but no `Content-Disposition` are no longer
  dropped.** Some mailers (e.g. maut1 invoice PDFs) tag a real attachment with a
  `Content-ID` and omit the disposition header; the old heuristic treated any
  `Content-ID` part as inline, so `get_thread` returned `attachments: []` and
  `search` reported `hasAttachments: false` — making the file impossible to
  download. A part without an explicit disposition now counts as inline only when
  its `Content-ID` is actually referenced via `cid:<id>` in the message body
  (new `referencedCids()` helper); an unreferenced `Content-ID` is a real
  attachment, and `Content-Disposition: attachment` always wins.

## [0.1.2] - 2026-06-23

### Fixed
- **`search` now re-verifies read-state/category predicates against each hit's live labels.**
  Gmail's `threads.list` index silently drops `is:unread` in some operator
  combinations (e.g. `category:updates is:unread -in:inbox` returned read mail
  too). Since every hit is already fetched live, the query's unambiguous
  predicates — `is:unread`/`is:read`, `is:starred`/`is:unstarred`,
  `is:important`, `in:inbox`/`in:trash`/`in:spam`, `category:…`, each with
  negation — are now checked against the thread's true labels and index false
  positives are dropped. `OR` / parenthesised / braced queries disable the
  post-filter so the user's boolean logic is left untouched; `label:NAME` is not
  resolved here.

### Changed
- When a label post-filter is active, `search` scans a full candidate page
  (≤100) and stops once `maxResults` threads genuinely match, so `maxResults`
  stays meaningful instead of silently short.

### Added
- Pure, unit-tested helpers `deriveLabelFilters` / `threadMatchesFilters`, plus
  12 vitest cases (suite now 30 tests).

## [0.1.1] - 2026-06-20

### Fixed
- **Attachment detection in `search`:** fetch threads with `full` format instead
  of `metadata` so MIME parts are present — `metadata` omits `payload.parts`, so
  attachment detection always returned false.
- **Inline images no longer counted as attachments:** `collectAttachments`
  filters on `Content-Disposition` (and `Content-ID` / `X-Attachment-Id`), so
  logos and tracking pixels are excluded while real files (and headerless
  attachments) are kept.
- **`sweep_snoozed` could miss threads** when more than 100 shared a due date —
  pagination loss fixed.
- **`modify_labels` resolves human-readable names → label ids** (e.g. `STARRED`,
  `ToDo`, `MCP/Snoozed`); unknown names in `add` are created, unknown names in
  `remove` are skipped. Pure label ids still pass through without a lookup.
- **Body decoding uses `base64url`** (Gmail's alphabet) — content containing `-`
  or `_` is no longer corrupted.
- Security: override `uuid` to `^11.1.1` (GHSA-w5hq-g745-h8pq); dependency bump
  for esbuild + vitest 4.1.9.

### Added
- vitest test suite (`test/gmail.test.ts`, `test/snooze.test.ts`).

### Changed
- Refactor toward testability: pure `collectBodies` / `collectAttachments` /
  `parseMessage` and an injectable Gmail API client.
- Author / copyright set to C.Sitte Softwaretechnik.

## [0.1.0] - 2026-06-18

### Added
- Initial release: a native Gmail [MCP](https://modelcontextprotocol.io) server
  talking straight to the live Gmail API (no synced snapshot).
- Read/find tools: `search`, `get_thread`, `list_labels`.
- Mailbox actions: `modify_labels`, `archive`, `mark_read`, `mark_unread`,
  `trash`, `untrash`.
- `download_attachment` — save an attachment to a local path.
- **Snooze** (no native Gmail API equivalent): `snooze`, `unsnooze`,
  `list_snoozed`, `sweep_snoozed`, built on dated `MCP/Snoozed/<YYYY-MM-DD>`
  labels; sweep on demand, via `mailwarden --sweep`, or hourly with
  `MAILWARDEN_AUTO_SWEEP=1`.
- Transports: stdio (local) and Streamable HTTP (VPS / claude.ai custom
  connector). OAuth scope `gmail.modify`.
- `package-lock.json` for reproducible installs.

[Unreleased]: https://github.com/csitte/mailwarden/compare/v0.39.1...HEAD
[0.39.1]: https://github.com/csitte/mailwarden/compare/v0.39.0...v0.39.1
[0.39.0]: https://github.com/csitte/mailwarden/compare/v0.38.0...v0.39.0
[0.38.0]: https://github.com/csitte/mailwarden/compare/v0.37.0...v0.38.0
[0.37.0]: https://github.com/csitte/mailwarden/compare/v0.36.0...v0.37.0
[0.36.0]: https://github.com/csitte/mailwarden/compare/v0.35.0...v0.36.0
[0.35.0]: https://github.com/csitte/mailwarden/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/csitte/mailwarden/compare/v0.33.0...v0.34.0
[0.33.0]: https://github.com/csitte/mailwarden/compare/v0.32.1...v0.33.0
[0.32.1]: https://github.com/csitte/mailwarden/compare/v0.32.0...v0.32.1
[0.32.0]: https://github.com/csitte/mailwarden/compare/v0.31.2...v0.32.0
[0.31.2]: https://github.com/csitte/mailwarden/compare/v0.31.1...v0.31.2
[0.31.1]: https://github.com/csitte/mailwarden/compare/v0.31.0...v0.31.1
[0.31.0]: https://github.com/csitte/mailwarden/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/csitte/mailwarden/compare/v0.29.0...v0.30.0
[0.29.0]: https://github.com/csitte/mailwarden/compare/v0.28.1...v0.29.0
[0.28.1]: https://github.com/csitte/mailwarden/compare/v0.28.0...v0.28.1
[0.28.0]: https://github.com/csitte/mailwarden/compare/v0.27.2...v0.28.0
[0.27.2]: https://github.com/csitte/mailwarden/compare/v0.27.1...v0.27.2
[0.27.1]: https://github.com/csitte/mailwarden/compare/v0.27.0...v0.27.1
[0.27.0]: https://github.com/csitte/mailwarden/compare/v0.26.1...v0.27.0
[0.26.1]: https://github.com/csitte/mailwarden/compare/v0.26.0...v0.26.1
[0.26.0]: https://github.com/csitte/mailwarden/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/csitte/mailwarden/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/csitte/mailwarden/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/csitte/mailwarden/compare/v0.22.1...v0.23.0
[0.22.1]: https://github.com/csitte/mailwarden/compare/v0.22.0...v0.22.1
[0.22.0]: https://github.com/csitte/mailwarden/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/csitte/mailwarden/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/csitte/mailwarden/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/csitte/mailwarden/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/csitte/mailwarden/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/csitte/mailwarden/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/csitte/mailwarden/compare/v0.15.1...v0.16.0
[0.15.1]: https://github.com/csitte/mailwarden/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/csitte/mailwarden/compare/v0.14.1...v0.15.0
[0.14.1]: https://github.com/csitte/mailwarden/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/csitte/mailwarden/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/csitte/mailwarden/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/csitte/mailwarden/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/csitte/mailwarden/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/csitte/mailwarden/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/csitte/mailwarden/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/csitte/mailwarden/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/csitte/mailwarden/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/csitte/mailwarden/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/csitte/mailwarden/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/csitte/mailwarden/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/csitte/mailwarden/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/csitte/mailwarden/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/csitte/mailwarden/compare/v0.1.10...v0.2.0
[0.1.10]: https://github.com/csitte/mailwarden/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/csitte/mailwarden/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/csitte/mailwarden/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/csitte/mailwarden/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/csitte/mailwarden/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/csitte/mailwarden/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/csitte/mailwarden/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/csitte/mailwarden/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/csitte/mailwarden/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/csitte/mailwarden/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/csitte/mailwarden/releases/tag/v0.1.0

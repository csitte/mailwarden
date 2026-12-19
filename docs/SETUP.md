# Setup guide — from zero to a working mailwarden

This is the long-form walkthrough. If you have set up a Google OAuth desktop app before,
the [README's five-line setup](../README.md#setup) is all you need — this page exists for
everyone doing it the first time, and for the two traps that cost real hours
(the [7-day token expiry](#help-it-worked-for-a-week-then-died-with-invalid_grant) and the
["unverified app" screen](#the-unverified-app-warning-is-normal)).

**What you'll end up with:**

- a Google Cloud project of your own (free, no billing account needed),
- an OAuth *Desktop app* client (`credentials.json`),
- a stored refresh token (`~/.mailwarden/token.json`) created by a one-time browser consent,
- mailwarden connected to your MCP client.

**Prerequisites:** Node.js ≥ 20.19 and a Google account. Nothing else — no server, no domain,
no billing.

**The short way:** run `npx -y mailwarden --auth` in a terminal. Without a `credentials.json` it
walks you through Google Cloud, with a direct link to each console page: by default through
[personal mode](#personal-mode-or-a-classic-project) (two pages), on request through steps 1 to 4
below. It finds the file your browser downloaded, checks it and saves that checked content into place; then it goes on with
step 5. This page is the same path with the reasons, for when something on the way looks different.

Want to see what it does before any of this? `npx -y mailwarden --demo` runs the server against
an invented mailbox in memory, with no Google account and no setup — see
[Try it without a Google account](../README.md#try-it-without-a-google-account).

---

## Personal mode or a classic project?

Google offers two ways to a client of your own, and `--auth` asks which one you want:

- **Personal mode** (the default) makes the project and the client in one step, for the one Google
  account that creates them. There is no consent screen to configure, no publishing status, no
  7-day token expiry and no "unverified app" warning
  ([Get started with the Google Auth Platform](https://support.google.com/cloud/answer/15544987)).
  The price: **only that account can authorize the client.** Google refuses any other with
  `client_user_mismatch`, and a personal-mode app cannot be changed into a shared one later.
  `--auth --account work` with such a client and another Google account ends at that error, and no
  token is stored; give that account a client of its own, made while signed in as it, and point
  `MAILWARDEN_CREDENTIALS` at its file, for `--auth` and in that account's server entry alike.
- **A classic project** (steps 1 to 4 below) takes five console pages and one setting that matters
  a lot (Production, step 3). One client can then authorize several Google accounts
  (`--auth --account`, see the README's "Multiple accounts").

mailwarden was tried with personal mode on 10 December 2026: a Desktop client, the consent through
the loopback address, the `gmail.messages.modify` scope of the default tools, `--check` green; and
the token still refreshed nine days later. In a Google Workspace organization, Google notes that an
administrator may still have to allow the restricted Gmail scopes.

### Personal mode, step by step

1. Sign in to <https://console.cloud.google.com/> with the Google account whose mailbox
   mailwarden is for, and open <https://console.cloud.google.com/auth/overview/personal>.
2. **Application type: Desktop app.** Tick **"Use this client for an AI-powered agent"** if the
   page shows it ([why](#the-ai-powered-agent-checkbox)) → **Create**. Google creates a project
   (named `personal-mode-app` unless you change it) and the client together.
3. **Download JSON** in the dialog that follows. Google shows the client secret **only in this
   dialog**: once it is closed, the secret cannot be fetched again, and the way out is a new
   client. If the browser asks where to save the file, choose your Downloads folder rather than a
   folder that syncs to the cloud.
4. **Enable the Gmail API** on that project: personal mode leaves it off. Open
   <https://console.cloud.google.com/apis/library/gmail.googleapis.com>, check that the top bar
   shows the new project (`--auth` opens this link on the project named in the downloaded file)
   → **Enable**.
5. Put the file in place as in [step 4.5](#4-create-the-oauth-client-and-download-credentialsjson)
   (`--auth` does this for you), then continue with [step 5](#5-authorize-once).

## The classic project

Steps 1 to 4. Skip them if you took personal mode above.

## 1. Create a Google Cloud project

1. Open <https://console.cloud.google.com/> and sign in with the Google account whose
   mailbox you want to manage.
2. Click the **project picker** in the top bar → **New project**.
3. Name it anything (e.g. `mailwarden`) → **Create**, then make sure the new project is
   selected in the picker.

> Why a whole "cloud project" for a local tool? Google requires every OAuth app — even a
> single-user desktop tool — to live inside a project. Nothing will run in the cloud and
> nothing on this path costs money.

## 2. Enable the Gmail API

1. In the console, go to **APIs & Services → Library** (or open
   <https://console.cloud.google.com/apis/library/gmail.googleapis.com> directly).
2. Search for **Gmail API** → open it → **Enable**.

## 3. Configure the OAuth consent screen — and set it to **Production**

This is the screen users see when they authorize the app. You are the only user, but Google
still requires it — and one setting here matters more than all the others.

1. Go to **APIs & Services → OAuth consent screen**. (Newer consoles show this under
   **Google Auth Platform**; if you land on a "Get started" branding wizard, that's the
   same thing.)
2. **User type: External.** ("Internal" is only available for Google Workspace
   organizations; with a plain Gmail account, External is your only option — and it's fine.)
3. Fill in the minimum: app name (e.g. `mailwarden`), your email as user support email and
   developer contact. Everything else can stay empty.
4. **Scopes:** you can skip this page. mailwarden requests its scopes at authorization time; they
   do not need to be pre-declared here. The exact scopes follow your enabled tool tiers
   (`MAILWARDEN_TOOLS`, see the README) — the default requests `gmail.readonly`,
   `gmail.messages.modify` (label/archive/trash), `gmail.labels` and `gmail.settings.basic` (filter
   management), a set Gmail refuses to send with; a `read`-only setup asks only for
   `gmail.readonly`. `gmail.messages.modify` is not in the console's scope picker, which is one more
   reason to skip this page. The opt-in `drafts` tier needs `gmail.modify`, which *is* a scope
   Gmail accepts for sending; mailwarden never does, because it registers no tool that could, but
   with that tier the promise rests on mailwarden, not on Google.
5. If the console asks for **test users**, add your own Gmail address.
6. **Now the important part — publish the app:** on the consent-screen overview, under
   **Publishing status**, click **Publish app** and confirm. The status must read
   **In production**, not "Testing".

### Why Production, seriously

While the consent screen is in **Testing** status, Google expires every refresh token after
**7 days** ([documented here](https://developers.google.com/identity/protocols/oauth2#expiration)).
The failure mode is nasty: mailwarden works perfectly for a week, then every call fails with
`invalid_grant`, and re-authorizing only buys you another week. Publishing to Production
makes the refresh token long-lived. There is no review, no cost, and no downside for a
personal app — "Production" does **not** mean Google verifies or lists your app; it only
changes token lifetime and shows a one-time warning screen (next section).

## 4. Create the OAuth client and download `credentials.json`

1. Go to **APIs & Services → Credentials** → **Create credentials → OAuth client ID**.
2. **Application type: Desktop app.** (Not "Web application" — the desktop type is what
   allows the localhost redirect that `mailwarden --auth` uses.)
3. Name it anything. **Tick "Use this client for an AI-powered agent"** if your console shows it
   (see below) → **Create**.
4. In the confirmation dialog (or via the download icon in the client list), **download the
   JSON** file.
5. Save it as `~/.mailwarden/credentials.json`:

   ```bash
   # macOS / Linux
   mkdir -p ~/.mailwarden
   mv ~/Downloads/client_secret_*.json ~/.mailwarden/credentials.json
   ```

   ```powershell
   # Windows (PowerShell)
   New-Item -ItemType Directory -Force "$HOME\.mailwarden" | Out-Null
   Move-Item "$HOME\Downloads\client_secret_*.json" "$HOME\.mailwarden\credentials.json"
   ```

   Alternatively, keep the file wherever you like and point
   `MAILWARDEN_CREDENTIALS=/path/to/credentials.json` at it.

> Treat this file like a password. It identifies *your* OAuth client; combined with a
> refresh token it grants mailbox access. Don't commit it anywhere.

### The "AI-powered agent" checkbox

Since October 2026 the Cloud Console lets you mark an OAuth client as one that an AI agent uses.
Google's help page calls the setting **"Use this client for an AI-powered agent"** and describes it
as a self-declaration: it grants no extra scopes or privileges, and consent and app verification
stay exactly as they were
([Manage OAuth Clients](https://support.google.com/cloud/answer/15549257)).

**mailwarden works either way.** Google's own hosted Workspace MCP servers accept agentic clients
only, and mailwarden never calls those: it talks to the Gmail REST API, and its egress guard allows
nothing else. Google has announced one effect on REST as well: from February 1, 2027, an agentic
client that calls the Workspace REST APIs directly is held to the Standard tier quotas
([Usage tiers and quotas](https://developers.google.com/workspace/guides/quota-usage-tiers)). Those are the
published quotas mailwarden has always run on. The same page says that from that date "External AI
agents or similar access tools ... must use Google Workspace MCP servers or the Google Workspace
command-line interface" and that internal agentic use is not required to switch; what that means
for mailwarden, and why the internal-use exception is out of reach for a plain Gmail account, is in
the README section "Google's AI Tools Addendum".

**Tick it anyway, it is the accurate answer.** mailwarden is driven by an AI assistant, and Google
asks for clients like that to be marked even when they use only the REST APIs. Two things worth
knowing before you decide:

- Google's notice to Cloud customers says the setting becomes **fixed** for existing clients after
  a cut-over date; changing it later then means a new OAuth client, a new `credentials.json` and a
  new `--auth`. For an existing client, open it under **APIs & Services → Credentials → your
  client**: the edit page shows the same checkbox (the label stays in English even when the console
  is set to another language) → **Save**. The console notes that
  the change can take from five minutes to several hours to take effect.
- In a Google Workspace organisation, an administrator can apply separate policies to agentic
  clients. On a personal Gmail account there is no such administrator.

## 5. Authorize once

```bash
npx -y mailwarden --auth
```

What happens: on a terminal it first asks which tools to authorize:

```
Which tools should this authorization cover? It asks Google only for the access these need.
  1  read
     search and read mail; nothing in the mailbox changes
  2  read, manage, filters  (default)
     also label, archive, mark read, trash (recoverable), snooze, unsubscribe and Gmail filters
  3  read, manage, filters, drafts
     also save drafts in Gmail's Drafts for you to send.
     Google accepts the scope this needs (gmail.modify) for sending too; mailwarden registers no tool that sends
  Or type your own list, e.g. `read,drafts`.
Choice [2]:
```

It asks Google only for the access that choice needs. It does not ask when `MAILWARDEN_TOOLS` (or
`MAILWARDEN_READONLY=1`) is set, nor unless both its input and its output are a terminal (so not
under `2>&1 | tee log`); `--tools read,manage` gives the answer on the command line. The server must run with the same choice: when it differs from
the default, the success line is followed by the `MAILWARDEN_TOOLS=…` to put in the server's
environment, as a ready `claude mcp add` command.

Then a browser window opens on Google's consent page, you pick your account,
approve the scopes, and the terminal prints a success line. mailwarden stores
the refresh token in `~/.mailwarden/token.json` (mode `0600`) — that's the only local state
it keeps, and you never have to do this again on this machine.

> **The token is encrypted at rest.** `--auth` stores it AES-256-GCM-encrypted under a key it
> keeps in your OS keystore (Windows Credential Manager, macOS Keychain, the Secret Service on
> Linux); the success line says `key in the OS keystore`. Nothing to set up. Where no keystore is
> reachable — typically a Linux server without a desktop session — `--auth` says so and stores the
> token in plaintext; set a passphrase before authorizing there,
> `MAILWARDEN_TOKEN_PASSPHRASE=<your-passphrase>`, and the server needs the same variable at runtime.
> This guards against a stolen *file*, not against malware running as your own user. See
> *Security & privacy* in the README.

> **Optional — a second Gmail account.** Authorize it under a name of its own:
> `npx -y mailwarden --auth --account work`. That stores `~/.mailwarden/token.work.json` instead of
> the default `token.json` (the same `credentials.json` is reused). Names are **case-insensitive**
> and stored lower-cased (`--account Work` → `token.work.json`), because on Windows/macOS two
> casings would otherwise be one file. **The server only picks that
> account up when you also set `MAILWARDEN_ACCOUNT=work` in its environment** — the `--account` flag
> alone affects the `--auth` run, not the running server. See *Multiple accounts* in the README.

### On a machine without a browser

A server, a session over SSH, an agent host such as OpenClaw: `--auth` cannot open a browser there,
and a browser elsewhere cannot reach the machine's `127.0.0.1`. Use `--manual`:

```bash
npx -y mailwarden --auth --manual
```

1. It prints an address. Open it in a browser on any machine, sign in and approve.
2. Google then sends that browser to `http://localhost:<port>/?state=…&code=…` (or `127.0.0.1`,
   whichever your `credentials.json` registers). On another machine the page does not load — that
   is expected.
3. Copy the **whole address** from the address bar, paste it into the terminal and press Enter.

mailwarden checks the pasted address exactly as a callback that reached it directly: the path, the
`state` it sent (so an address from someone else's consent is refused), and then exchanges the code
with the PKCE verifier only this run holds. A bare code is not accepted; it carries no state. The
address is valid for one use and the run waits up to ten minutes. The local callback still works
alongside, so a port forwarded with `ssh -L <port>:127.0.0.1:<port>` to the port in the printed
address completes the run too, if you set it up in time. `--manual` needs an interactive terminal:
with its input closed (`< /dev/null`, a command run by an agent) it stops at once and says so.

A plain `--auth` on a terminal accepts a pasted address as well, for the case where the browser is
local but the page after approving does not load.

On a machine without an OS keystore (most servers), set `MAILWARDEN_TOKEN_PASSPHRASE` before
authorizing, or the token is stored in plaintext; see the note above.

### Verify it worked

```bash
npx -y mailwarden --check
```

The built-in doctor checks `credentials.json`, whether a token exists (and whether it's encrypted),
whether the granted scopes cover your enabled tiers, and makes one live Gmail call — printing a
concrete fix for anything wrong and exiting non-zero if so. Add `--account <name>` to check a named
account. **Run this first whenever something doesn't work** — it usually names the exact problem.

### The "unverified app" warning is normal

(Not with [personal mode](#personal-mode-or-a-classic-project), which shows no such screen.)

Because mailwarden asks for restricted Gmail scopes and your app hasn't gone through Google's
(paid, CASA-audit) verification, Google shows a **"Google hasn't verified this app"**
interstitial. For a self-created, self-used app this is expected and safe — *you* are the
developer it warns you about:

1. Click **Advanced** (bottom left of the warning).
2. Click **Go to mailwarden (unsafe)**.
3. Approve the requested access.

You'll see this only when (re-)authorizing, never during normal operation.

## 6. Connect your client

**Claude Code:**

```bash
claude mcp add mailwarden -- npx -y mailwarden
```

**Claude Desktop** — add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mailwarden": { "command": "npx", "args": ["-y", "mailwarden"] }
  }
}
```

**OpenClaw** — see [OpenClaw](#openclaw) below.

**Remote (Streamable HTTP)** — see the [README](../README.md#connect); for shared or
remote deployments also read [Security & privacy](../README.md#security--privacy) and
consider `MAILWARDEN_READONLY=1` and `MAILWARDEN_DOWNLOAD_DIR`.

**Drafts with attachments:** with the `drafts` tier on, `create_draft` and `update_draft` can attach
files from one folder only. Name it in the same `env` block as `MAILWARDEN_TOOLS`:

```json
"env": { "MAILWARDEN_TOOLS": "read,manage,drafts", "MAILWARDEN_ATTACH_DIR": "/home/you/mail-out" }
```

Use a folder of its own and put into it only what may be sent; the root of a drive and the home
directory itself are refused at startup, as are a folder containing home and, on Windows, any path
without a drive letter; so is a `MAILWARDEN_DOWNLOAD_DIR` inside it: mailwarden
never writes into the attachment folder. Without the setting, no file can be attached; attachments of
a mail in the reply's thread work either way. Every file from the folder is confirmed in the client's
dialog, so a client without one cannot attach files — except to your own address alone with
`MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG=1`, or to anyone with `MAILWARDEN_DRAFT_CONFIRM=off`, which drops
every draft dialog and leaves the check to your review in Gmail (see the README, *Drafts*).

**Smoke test:** ask your assistant something like *"search my inbox for unread mail from
the last 2 days"* — you should get real thread summaries back.

### OpenClaw

Written from OpenClaw's documentation and source, read on 9 December 2026. Steps 4 to 6 were then
run on 10 December 2026 on OpenClaw 2026.12.4, with `mailwarden --demo` (an invented mailbox, so
no Google account and no token), by an agent with no chat channel. Not yet run there:
- a real mailbox;
- `--auth --manual` on the host;
- a dialog answered in a chat;
- a long bulk call.

OpenClaw starts MCP servers on the host (outside its sandbox), as the user
the gateway runs as. Do the steps below as that user.

1. **Install globally** rather than through `npx`: `npm install -g mailwarden`. `openclaw mcp add`
   starts the server once to list its tools and waits only a few seconds; a first `npx` download
   takes longer and the server is then not saved.
2. **Put `credentials.json` in `~/.mailwarden/`** of that user (steps 1–4 above), then authorize
   without a browser on the host: `MAILWARDEN_TOKEN_PASSPHRASE=<passphrase> mailwarden --auth --manual`
   (see [On a machine without a browser](#on-a-machine-without-a-browser)). A server usually has no
   OS keystore; without the passphrase the token would be stored in plaintext.
3. **Choose the tier.** OpenClaw's own security guide recommends a read-only reader agent for
   untrusted content such as mail; `MAILWARDEN_TOOLS=read` is that. Add `manage` only for an agent
   that is meant to archive, label or trash.
4. **Register it**, with the gateway stopped (`add` and `probe` refuse while it runs, saying
   "Probing a server needs the Gateway stopped"; `--no-probe` saves without the check):
   ```bash
   openclaw mcp add mailwarden --command mailwarden --env MAILWARDEN_TOOLS=read
   openclaw mcp probe
   ```
   The server needs `MAILWARDEN_TOKEN_PASSPHRASE` at runtime as well. OpenClaw's `mcp doctor` warns
   about a secret written literally into its configuration. Write a reference instead,
   `--env 'MAILWARDEN_TOKEN_PASSPHRASE=${MAILWARDEN_TOKEN_PASSPHRASE}'`, and put the value in
   `~/.openclaw/.env`. The gateway fills in `${...}` when it loads its configuration. The check of
   `openclaw mcp add` does not: it starts the server with the text unchanged. With `${...}` in
   `MAILWARDEN_TOOLS` mailwarden then refuses to start and the entry is not saved; save such an
   entry with `--no-probe`.
5. **Let a sandboxed agent see the tools.** OpenClaw offers a sandboxed agent only the MCP tools
   listed in `tools.sandbox.tools.alsoAllow`. Without `mailwarden__*` there, the server runs and the
   probe lists its tools, but the agent sees none of them. Add it next to the entries already in the
   list; the change applies without restarting the gateway. The tools then carry the prefix
   `mailwarden__`, and mailwarden's prompts come as `prompts_list` and `prompts_get`.
6. **Confirmation dialogs.** Without its MCP Apps host, which is off by default, OpenClaw offers no
   dialog at all. mailwarden then treats it like any client without one:
   - under `MAILWARDEN_CONFIRM=require`, an action that asks for a yes is refused ("this client
     cannot show a confirmation dialog"), and nothing is done;
   - under `ask`, it goes ahead without asking;
   - in the `drafts` tier, a draft that needs a dialog (a new recipient, a file) is refused, unless
     `MAILWARDEN_DRAFT_CONFIRM=off` is set (or, for a draft to your own address,
     `MAILWARDEN_DRAFT_SELF_WITHOUT_DIALOG=1`).

   The refusal names the switch. The MCP Apps host brings the dialog:
   ```bash
   openclaw config set mcp.apps.enabled true --strict-json
   ```
   then restart the gateway. With it, mailwarden's dialog was offered.

   An unanswered dialog ends after mailwarden's ten minutes with "Nobody answered", and nothing is
   done; OpenClaw kept that call open the whole time.

   OpenClaw shows such a question as a card answered in the same chat. Whether that card reaches a
   messaging channel such as Telegram, its documentation does not say, and the run above had no
   channel.
7. **Long calls.** OpenClaw's documentation and source end a tool call after 60 seconds unless the
   server's `requestTimeoutMs` says otherwise, and the answer of a call it ended is lost. A call
   waiting on mailwarden's dialog was not ended (step 6); a long call without a dialog is not
   measured. mailwarden's long calls stop by
   themselves before that: `bulk_modify`, `undo_bulk_modify`, `bulk_unsubscribe` and the sweep of
   `create_filter` start no new step once `MAILWARDEN_CALL_BUDGET` seconds (45 by default) are spent,
   and report what they left — label writes as not attempted, `verify` reads in `notReadInTime`.
   A step already under way can carry a call past the budget: one wait for Gmail's quota takes about
   20 seconds. Writes left over are finished by running the call again; messages not read back were
   written but not checked, and a `verify:true` over thousands of threads fits a call only in
   smaller parts. With a confirmation dialog, `bulk_unsubscribe` gives the budget once to the dry
   run that builds the question and once to the run after it. To let one call do more, raise both together: `requestTimeoutMs` for
   `mailwarden` (in milliseconds, e.g. `300000`) and `MAILWARDEN_CALL_BUDGET` some seconds below it
   (e.g. `280`).
8. **Files.** `download_attachment` and `export_thread` write on the host, where the server runs; a
   sandboxed agent sees its workspace under a different path and may not find the file there. Set
   `MAILWARDEN_DOWNLOAD_DIR` to keep the writes in one folder you chose.

### A second machine

Four deployments were asked in October 2026 what had gone wrong for them; every one that used a
second machine had hit the same thing, and each time it failed *silently* — no mailwarden tools,
or a connection that closed at once, and nothing that said why. Four facts cover all of them:

- **The authorization does not travel.** `credentials.json` and `token.json` live in
  `~/.mailwarden/` on the machine that ran `--auth`; a clone, a synced project folder or a
  dotfiles repo does not carry them. Run `npx -y mailwarden --auth` on the new machine. A token
  encrypted with a keystore key does not work on another machine at all — the key stays behind,
  which is the point — and `--check` there says so; replace it there with `--auth --force` (the
  old file cannot be read on that machine to confirm its account). If you copy the directory instead (USB stick,
  file share), set `MAILWARDEN_TOKEN_PASSPHRASE` and re-run `--auth` on the *source* first, so what
  leaves the machine is encrypted with something you can bring along: a plaintext `token.json` is
  the mailbox, for whoever holds the copy.
- **A project-level `.mcp.json` in a synced folder must not name an absolute path.** A folder on
  Google Drive or OneDrive is the same folder on both machines, but `D:/gitwork/mailwarden/dist/
  index.js` exists on one of them; on the other, the server is registered and dies on start
  (`CONNECTION_CLOSED`), which looks like a missing tool rather than a wrong path. There is no
  one correct path to write. Use `npx -y mailwarden` in that file, or keep the registration out
  of the synced folder and register per machine with `claude mcp add` (user scope).
- **Running from a clone, `dist/` is yours to build** — it is not in git. `npm install && npm run
  build` on each machine, and again after every `git pull`: a stale `dist/` runs the old version
  without complaint, and a missing one makes the server fail to start with no mailwarden message
  at all, because there is no mailwarden yet to print one.
- **Ask the running server what it is.** `get_profile` returns `serverVersion`, `serverPath` (the
  directory the code was loaded from) and `account`. A release reports its bare version; a clone's
  `dist/` reports the commit it was built from (`0.23.0+a5ff4a7`, `.dirty` if sources were
  uncommitted), so the two can no longer be mistaken for each other. When a tool documented for a version seems
  missing, this is the call that says whether the build you think is running actually is. Before
  that, `npx -y mailwarden --check` on the new machine tells credentials, token, scopes and a live
  call apart.

---

## Troubleshooting

> **Start here:** `npx -y mailwarden --check` (add `--account <name>` for a named account). The
> doctor diagnoses most of the cases below in one command and prints the fix.

### "Not authorized yet for … (no token at …). Run `mailwarden --auth` once…"

The server found no token file. Run step 5. If you *did* run it, the `--auth` run and the
server are looking at **different files** — check both of these agree:

- **Config dir:** a custom `MAILWARDEN_DIR` must be set for **both**, or one looks in
  `~/.mailwarden` while the other wrote elsewhere.
- **Account:** if the server has `MAILWARDEN_ACCOUNT=work` it needs `token.work.json`, which is
  only written by `mailwarden --auth --account work`. A plain `mailwarden --auth` writes the
  *default* `token.json` — running it here does **not** fix the error and overwrites your default
  account's token. `mailwarden --check` prints which account and file are actually in use.

### Help, it worked for a week, then died with `invalid_grant`

Your consent screen is (or was) in **Testing** status — the 7-day refresh-token expiry
from step 3. (A client made in personal mode has no Testing status and is not subject to this
expiry; there, `invalid_grant` means a revoked token, see the end of this section.) Fix it for good:

1. Publish the app to **Production** (step 3.6).
2. Re-authorize once: `npx -y mailwarden --auth` (the consent flow always runs and always
   replaces the stored token — a dead token can't turn re-auth into a silent no-op).

`invalid_grant` outside the 7-day pattern means the token was revoked (e.g. via your
Google account's security page, or a Google-side password/security event) — the same
re-auth fixes that too.

### "Consent completed but Google returned no refresh token"

Google only issues a refresh token when the user *grants* access, not when an existing
grant is silently reused. mailwarden refuses to overwrite your stored token with nothing —
do what the error says: revoke mailwarden's access at
<https://myaccount.google.com/permissions> (or delete `~/.mailwarden/token.json`), then run
`--auth` again and you'll get a fresh consent prompt including a refresh token.

### "token.json is encrypted, but MAILWARDEN_TOKEN_PASSPHRASE is not set"

You (or a previous `--auth` run) turned on at-rest encryption by setting
`MAILWARDEN_TOKEN_PASSPHRASE`, but the server process doesn't have it. The **same** passphrase
must be present both when you run `--auth` *and* whenever the server runs — set it in the same
environment your MCP client launches mailwarden from (or your shell/service definition). If you
never meant to use a passphrase, run `--auth --force` *without* the variable set: the token is then
stored under a key in the OS keystore, or in plaintext where there is none. `--force`, because
`--auth` cannot read the passphrase-encrypted file to confirm its account without the passphrase.

### "token.json is encrypted with a key that is not in this machine's OS keystore"

The token was stored under a key in the OS keystore, and that key is not here: the file was copied
from another machine or user account, or the entry (`mailwarden` / `token-key-…`) was removed from
the keystore. The key cannot be recovered from the file. Run `--auth --force` again on this
machine (with the matching `--account <name>` for a named account): `--force` because `--auth`
cannot read the old file to confirm which mailbox it belongs to, and refuses to replace a token it
cannot identify. If the folder is synced with another machine, the new file replaces that
machine's token as well, so authorize there again too, or give each machine its own
`MAILWARDEN_DIR`. Two variants name the keystore instead of the key. *No OS keystore reachable*: on Linux the
Secret Service is not running in this session (the reason in parentheses is the binding's own,
e.g. a D-Bus error) — start it, or authorize again with `MAILWARDEN_TOKEN_PASSPHRASE` set (again
with `--force`). *No native keystore binding for <platform>*: the installed package has no prebuilt
binary for this platform — use the passphrase the same way. A keystore that is reachable but
refuses the read says *Could not read the key … from the OS keystore* instead; if it is locked,
unlock it and retry, and nothing needs re-authorizing.

### "Could not decrypt token.json — MAILWARDEN_TOKEN_PASSPHRASE is wrong or the file is corrupted"

The passphrase in the environment doesn't match the one the token was encrypted with (or the file
was truncated/edited). There is **no recovery** of the refresh token without the exact passphrase —
that's the point of the encryption. Options: fix `MAILWARDEN_TOKEN_PASSPHRASE` to the value you used
at `--auth` time, or if it's lost, delete the affected token file and run `--auth` again
(optionally revoke the old grant at <https://myaccount.google.com/permissions> first).

**Delete the right file.** With named accounts the file is `~/.mailwarden/token.<account>.json`, not
`token.json` — deleting the latter destroys a healthy *default* grant and leaves the broken one in
place. `mailwarden --check` names the exact file in use; re-authorize with the matching
`--account <name>`.

### "Cannot read OAuth credentials at …"

`credentials.json` isn't where mailwarden looks. Default: `~/.mailwarden/credentials.json`;
overrides: `MAILWARDEN_CREDENTIALS` (file path) or `MAILWARDEN_DIR` (directory). Also check
the file is the *OAuth client* JSON (top-level key `"installed"`) — an API key or a service
account JSON won't work.

### The filter tools are missing, or a call fails with "missing a Gmail scope this operation needs"

Scopes are tied to tool tiers. Filter management (`list_filters`/`preview_filter`/`create_filter`/`delete_filter`)
needs `gmail.settings.basic`; write actions (label/archive/trash/snooze, and the snooze sweep) need
`gmail.messages.modify`, creating a label `gmail.labels`, and saving drafts `gmail.modify`. A token
authorized before 0.36.0 holds `gmail.modify`, which covers all three. If your stored token was granted before you needed a scope — or you authorized with a
narrower `MAILWARDEN_TOOLS` (e.g. `read` or `read,manage`) than you now run with — mailwarden tells
you in up to three places, and which ones you get depends on what it can read about your token:

- **At startup, a one-line stderr warning** naming the missing scope, what it covers and what the
  token grants instead. This reads the token asynchronously and decrypts it when
  `MAILWARDEN_TOKEN_PASSPHRASE` is set, so it works for an encrypted token too.
- **The filter tools are hidden** (also with a stderr hint) when the token is *known* to lack
  `gmail.settings.basic`. That check runs while the tool surface is being built, which is
  synchronous and cannot decrypt — so **a passphrase-encrypted token keeps its filter tools on
  display**, and the startup warning above is what tells you they will not work. A token encrypted
  with a keystore key carries its scopes readably, so this check works for it.
- **At call time**, a failure with code `insufficient_scope` whose message names the same gap. This
  is the only one an assistant sees, since stderr does not reach it.

A read-only grant likewise can't run the snooze sweep (`--sweep` / `MAILWARDEN_AUTO_SWEEP`), and
warns at startup. Fix in all cases: run
`npx -y mailwarden --auth` with the tiers you need enabled — the default (`MAILWARDEN_TOOLS` unset)
grants `gmail.readonly`, `gmail.messages.modify`, `gmail.labels` and `gmail.settings.basic` and
covers `read`, `manage` and `filters`; the opt-in `drafts` tier needs `gmail.modify`, so name it in
`MAILWARDEN_TOOLS` before you run `--auth`, as well as where the server runs. See the README "Tool tiers" section for how tiers map to tools and scopes.

### Authorized the wrong Google account

Revoke the token at <https://myaccount.google.com/permissions> for the wrong account (or
just delete the token file — `~/.mailwarden/token.json`, or `token.<account>.json` if you used
`--account`), then run `--auth` again (with the same `--account <name>`, if any) and pick the right
account in the browser.

Want **both** mailboxes instead of replacing one? Keep the first and authorize the second under its
own name: `npx -y mailwarden --auth --account work`, then register a second server entry with
`MAILWARDEN_ACCOUNT=work` in its env. See *Multiple accounts* in the README.

### "Refusing to overwrite …/token.json"

You ran `--auth` and picked a Google account that is **not** the one the target token file belongs
to. mailwarden stopped before writing, because that write would have left the first mailbox without
a token — silently, which is exactly how it goes unnoticed.

Which file is written depends **only** on `--account` / `MAILWARDEN_ACCOUNT`, never on the account
you click in the browser. So authorizing a second mailbox without `--account` aims straight at the
first one's file. Two ways on:

```bash
npx -y mailwarden --auth --account work   # a SECOND mailbox, in its own token.work.json
npx -y mailwarden --auth --force          # really replace what is in the default token.json
```

The refusal stops the **write**, not the **grant** — the browser consent already went through, and
Google has already mailed you about it. If it was a mistake, revoke that access at
<https://myaccount.google.com/permissions>.

You may also see it when the existing token cannot be identified — one written by mailwarden before
0.11.0 records no account, and an encrypted or unreachable one cannot be asked. That is treated as a
mismatch on purpose: "I don't know whose token this is" must not authorize replacing it. `--force`
is the way through. (A token Google itself rejects with `invalid_grant` is replaced without asking:
it protects nothing.)

### After re-authorizing, the server still uses the old account

Expected, and the reason a repair can look like it failed: a running server holds its OAuth client
in memory for the life of the process, so `--auth` in another terminal cannot reach it. **Restart
the MCP server** (in Claude Code: `/mcp` reconnect) and check with `get_profile` that the address is
the one you expect.

Worth making a habit in a multi-account setup: **call `get_profile` before the first action that
changes anything.** But compare it against the address you *expect*, written down somewhere — a
wrong mailbox answers just as plausibly as the right one ("112 messages" looks fine either way).
A deviation means stop, not think.

### Where's my data? How do I uninstall?

Local state is one directory: `~/.mailwarden/` — `credentials.json`, `token.json`, and one
`token.<account>.json` per named account; with `MAILWARDEN_JOURNAL=1` also `journal.jsonl` (and
`journal.<account>.jsonl`), the ids and labels `undo_since` needs. A complete uninstall is: revoke each account, then delete
the directory.

```bash
npx -y mailwarden --revoke                    # the default token.json
npx -y mailwarden --revoke --account work     # each named account
```

`--revoke` asks Google to revoke the token and only then deletes the file and its key in the OS
keystore. If Google cannot be reached or does not confirm, it deletes nothing and says so: retry,
or revoke access at <https://myaccount.google.com/permissions> instead (that page is also the way
for an account whose token file is already gone). mailwarden keeps no mailbox copy, index, or cache
anywhere.

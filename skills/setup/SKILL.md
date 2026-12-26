---
description: Connect Gmail to Claude via mailwarden — guide the user through the one-time OAuth setup that `npx mailwarden@0.39.1 --auth` leads (Google's personal mode by default), and verify with `npx mailwarden@0.39.1 --check`. Use when the user wants to set up or repair mailwarden, when a mailwarden tool fails with "Not authorized yet", "Cannot read OAuth credentials", "invalid_grant" or "missing a Gmail scope", or when they ask how to connect a second Gmail account.
---

# Set up mailwarden

mailwarden runs locally and talks to Gmail with the user's OWN Google OAuth client — there is no
hosted service and no shared credential. Setup is a few Google Cloud console pages and one terminal
command, and that command leads the way itself. The authoritative guide ships with this plugin:

    ${CLAUDE_PLUGIN_ROOT}/docs/SETUP.md

Read it before you start (it is short) and follow it rather than improvising.

## How to run this

1. **Diagnose first.** Run `npx -y mailwarden@0.39.1 --check` and read its report. It tells you exactly
   which step is missing (no `credentials.json`, no token, wrong scopes, encrypted token without
   passphrase, …) and what to do. If it passes, setup is already done — say so and stop.
2. **Let the guided setup lead.** The user runs `npx -y mailwarden@0.39.1 --auth` in their own
   terminal. Without a `credentials.json` it first asks which way to make an OAuth client, links
   each console page, finds the downloaded client file and installs it, asks which tools to allow,
   then opens the browser for Google consent. Do not run it from a tool call yourself: it is
   interactive and needs the user's browser. Your part is to explain a step when the user asks.
   - **Personal mode** (the default, `docs/SETUP.md` → "Personal mode, step by step"): two console
     pages. No consent screen to configure, no publishing, no 7-day token expiry, no "unverified
     app" screen. Its client authorizes only the Google account that created it.
   - **Classic project** (`docs/SETUP.md` §1–§4): five pages, including setting the consent screen
     to *Production*, which is what keeps the token from expiring after seven days. Choose it when
     one client should serve several Google accounts. Its "unverified app" warning is expected for
     a personal OAuth client (§5).
3. **Verify** with `npx -y mailwarden@0.39.1 --check` again, then call the `get_profile` tool to confirm
   which mailbox is connected.

## Options worth mentioning

- **Least privilege:** `MAILWARDEN_TOOLS=read` (or `MAILWARDEN_READONLY=1`) registers only the read
  tools and requests only `gmail.readonly` at `--auth`. The plugin's default server entry runs
  the default tiers (read, manage, filters; the opt-in drafts tier stays off); a user who wants a narrower tier should add the server themselves with
  `claude mcp add mailwarden -e MAILWARDEN_TOOLS=read -- npx -y mailwarden@0.39.1` and disable this
  plugin's server. Widening the tiers needs a fresh `--auth`; narrowing does not.
- **Second account:** `npx -y mailwarden@0.39.1 --auth --account work`, then a second server entry with
  `MAILWARDEN_ACCOUNT=work` (README → "Multiple accounts"). One server = one mailbox, by design.
  A personal-mode client refuses any account but its creator (`client_user_mismatch`): give the
  second account its own client file through `MAILWARDEN_CREDENTIALS`, for `--auth` and in its
  server entry alike, or use a classic project.
- **Troubleshooting:** every known error message has an entry in `docs/SETUP.md` → Troubleshooting.
  Quote the matching entry instead of guessing.

What mailwarden will never do, so don't look for it: send, reply, forward, or permanently delete.

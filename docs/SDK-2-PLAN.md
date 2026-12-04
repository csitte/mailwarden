# Plan: moving to MCP SDK 2.x (issue #8)

Surveyed on 17 Nov 2026 against `@modelcontextprotocol/sdk` 1.32.2 and
`@modelcontextprotocol/server` 2.4.0 (latest; its type definitions and runtime were read from the
published package). The v2 docs at `ts.sdk.modelcontextprotocol.io/v2/` were read in part, and every
point below that rests on them alone is marked **(docs)**.

## Status

- **Step 1 shipped in 0.32.0** (built 17 Nov 2026): the v2 packages are in, the protocol is held at
  the 2025 revisions, and the confirmation guard is in place.
- **Step 2 is built** on `main` (1 Dec 2026), not released. See "Step 2 as built" at the end.

The four measurements this plan asked for came before any code. The third one changed step 1:

1. **A confirmation timeout** raises `SdkError` with `SdkErrorCode.RequestTimeout` in 2.4.0 (not a
   `ProtocolError`). `confirmWithUser` matches on that, and the ten-minute test passes.
2. **Elicitation over our HTTP mode on 1.32.2 does not work today.** The per-request server never
   saw the client's `initialize`, so `getClientCapabilities()` is `undefined` and `elicitInput`
   throws "Client does not support form elicitation". Step 1 takes nothing away there.
3. **Claude Code 2.1.318 opens with `server/discover`** for 2026-07-28 and sends the 2025
   `initialize` only when that fails (measured with a logging stub server). A v2 server wired with
   `serveStdio` accepts the probe. The connection then runs on 2026-07-28, `elicitInput` throws
   there, and `getClientCapabilities()` reads `undefined`. The step 1 planned first ("refuse
   confirmable actions on 2026-era connections") would therefore have switched off every dialog for
   Claude Code users on the day of release. **What step 1 does instead:** it keeps both transports
   wired by hand (`McpServer.connect` on `StdioServerTransport`, and `NodeStreamableHTTPServerTransport`
   per request). That wiring answers `server/discover` with -32601 "method not found", which is
   what a 1.x server answers too. Checked live: Claude Code 2.1.318 against the step 1 build gets
   -32601, falls back to `initialize` with 2025-11-25, and receives the server `instructions`.
   Claude Desktop could not be measured here (no MCP logs found for the Store install).
4. **The raw-shape `registerTool` overloads** are `@deprecated` in 2.4.0 without a removal date.
   Wrapping the 30 shapes in `z.object(...)` is left for step 2.

## Summary

The API move itself is small. mailwarden reaches the SDK in four source files and three test files,
mostly through imports that only changed their names. **The one change that matters is
elicitation:** under the 2026-07-28 protocol, a handler can no longer ask the client a question
mid-call. It returns an `input_required` result instead, and the client calls the tool again with
the answer. Four actions (`unsubscribe`, `bulk_unsubscribe`, `create_filter` and both draft tools)
get their human yes this way, so their confirmation flow has to be rebuilt, not renamed. Doing
that naively would open a gap that does not exist today (see "Risks").

**Two steps, no home-made compatibility layer:**

1. **Step 1, the SDK swap, held at the 2025 protocol (built).** The v2 packages and their new
   imports go in. Stdio and HTTP stay wired by hand, so every client negotiates a 2025 revision.
   Confirmations keep the push-style `elicitInput`, which v2 serves on those connections. As a
   guard for the next change, `ask` and `require` refuse if a connection ever runs on 2026-07-28
   anyway; tests pin the wiring and the guard. Releasable on its own.
2. **Step 2, multi-round confirmation (est. 5 calendar days, ~1.5 of them review and live testing
   on both eras).** The four dialog sites move to `inputRequired()`, with each answer bound to the
   dialog that was shown. Then switch to `serveStdio`/`createMcpHandler`, so that 2026-era
   clients get the dialogs too.

The big-bang alternative merges both steps into one release. It saves a release cycle but puts a
mechanical change, which is easy to review, together with a security-relevant redesign, which is
not, and a regression would then be hard to place. Under `docs/RELEASE-CHECKS.md` the second needs
its own review round anyway.

**Not urgent.** Holding the 2025 revisions costs no current client anything: Claude Code falls back
without a word. The pages read name no end-of-life date for 1.x or for the 2025 revisions.

## Where mailwarden touches the SDK

| Place | 1.32.2 | 2.4.0 (step 1 as built) |
|---|---|---|
| `src/index.ts` | `McpServer` from `sdk/server/mcp.js`; `StdioServerTransport` + `connect()` | `McpServer` from `@modelcontextprotocol/server`, `StdioServerTransport` from `@modelcontextprotocol/server/stdio`, still `connect()`. **Not** `serveStdio`, which would serve 2026-07-28 (measurement 3). `instructions` is still a server option. |
| `src/http.ts` | a fresh `McpServer` + `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableDnsRebindingProtection, allowedHosts })` per request, in our Express app with host and bearer checks | Same shape with `NodeStreamableHTTPServerTransport` from `@modelcontextprotocol/node`, which takes the same options and serves the 2025 revisions only. `createMcpHandler` (step 2) would serve 2026-07-28 as well. |
| `src/tools.ts`: 33 `registerTool` calls | Zod **raw shapes** for `inputSchema`/`outputSchema` | Unchanged; accepted through the `@deprecated` overloads. |
| `src/tools.ts`: `guarded()` | casts around `McpServer["registerTool"]` | Unchanged; type-checks against 2.4.0 as it is. |
| `src/tools.ts`: `confirmWithUser` | `server.server.getClientCapabilities()`, `server.server.elicitInput(..., { timeout })`, `McpError` + `ErrorCode.RequestTimeout` | Same calls (deprecated in 2.4.0, working on 2025 connections); `SdkError` + `SdkErrorCode.RequestTimeout`. New: `dialogPlan()` also reads `getNegotiatedProtocolVersion()`, see Risk 1. |
| `src/tools.ts` `bulk_unsubscribe` | its own `getClientCapabilities()` read | goes through `dialogPlan()` too |
| Tests: `confirm.test.ts`, `draft-tools.test.ts`, `tools.test.ts` | `Client` + `InMemoryTransport` from the 1.x package, `ElicitRequestSchema` handler | `Client` from `@modelcontextprotocol/client` (devDependency), `InMemoryTransport` from `@modelcontextprotocol/server` on both ends, `setRequestHandler("elicitation/create", ...)`, `callTool(params, options)` (the result-schema argument is gone). New: `test/protocol-era.test.ts`. |
| `scripts/smoke-package.mjs`, `scripts/build-mcpb.mjs` | no SDK import | Unchanged; both pass on the step 1 build. |

Behaviour confirmed **unchanged** (2.4.0 runtime against 1.32.2): a handler that throws still comes
back as `isError: true`. Structured content is still validated against the output schema, a
mismatch is still an `InvalidParams` protocol error, and `isError` results are still exempt. The
sanitizer path in `src/sanitize.ts` does not touch the SDK.

## What changes on the wire

- **`tools/list`, measured over all 33 tools** (0.31.2 against the step 1 build, sorted keys):
  identical except that every schema names JSON Schema 2020-12 instead of draft-07, and the
  `execution.taskSupport: "forbidden"` field is gone. The docs' warning that
  `additionalProperties: false` would be dropped did not apply to these schemas.
- An unknown or disabled tool rejects with `-32602` instead of an `isError` result **(docs)**,
  for example a tool whose tier is off. No test depends on the old answer. Before step 2, check
  whether any doc describes it.
- `ctx.mcpReq.signal` fires when the transport closes **(docs)**, so long bulk runs get aborted
  instead of finishing silently. Worth a test in step 2.

## Dependencies

The direct runtime dependencies of the MCP layer shrink. `@modelcontextprotocol/server` 2.4.0
depends only on `@modelcontextprotocol/core` and `zod`, where the 1.x package had 17 direct
dependencies (ajv, express, hono, cors, jose, eventsource, express-rate-limit, ...). The HTTP
adapter `@modelcontextprotocol/node` brings `hono` and `@hono/node-server`. Both were in the tree
before through the 1.x package, and the `overrides` floors from 0.31.2 still apply to them, so the
exposure stays as it was. Converting Express `req`/`res` to web `Request`s ourselves would keep hono
out of the tree, at the cost of our own code on the request path. That option stays open. Zod
`^4.6.7` already meets v2's `^4.2.0`. `npm audit --omit=dev` reports 0.

## Risks

1. **Silent loss of the dialog on 2026-era connections.** `confirmPlan` goes ahead *unasked* under
   `ask` when the client cannot show a form. On a 2026-07-28 connection `getClientCapabilities()`
   reads `undefined` (measured), so a plain switch to `serveStdio` would let every `ask` dialog
   vanish without a word. **Held in step 1 twice.** The hand-wired transports keep 2026-07-28 off,
   and `test/protocol-era.test.ts` fails if `serveStdio`/`createMcpHandler` appear or if the probe
   is accepted. The second guard is `confirmPlan(..., noDialogInThisEra)`: `ask` and `require` both
   refuse when the negotiated revision is 2026-07-28 or later. The tests are red without the guard
   (5 of them, checked). Two limits, from the review on 17 Nov 2026:
   - The guard first read only the *negotiated* revision. An instance that negotiated nothing
     (stateless HTTP, or stdio with no `initialize`) read `undefined` even when a request carried a
     2026-07-28 `_meta` envelope, and `ask` went ahead unasked on such a request. Grok measured it
     on all three transports (review of 21 Nov 2026, M1). Since then the guard also reads the
     request's own envelope (`ctx.mcpReq.envelope`, `requestEraWithoutDialog` in `src/confirm.ts`),
     tested on the real wiring in `test/request-era.test.ts`. Step 2 keeps that per-request view.
   - "Capabilities read as absent" holds for `serveStdio`. `createMcpHandler` backfills
     `getClientCapabilities()` per request from the envelope, so there the dialog would be attempted
     and fail at `elicitInput` (as a refusal), not skipped.
   - Over HTTP, a `server/discover` that already carries `MCP-Protocol-Version: 2026-07-28` gets
     HTTP 400 "Unsupported protocol version", not -32601. No 2026 session comes of it either way;
     whether a client then falls back to 2025 over HTTP is not measured.
2. **An answer bound to the wrong question (step 2).** With `inputRequired`, the handler runs
   twice, once to ask and once with the answer. On the 2026 era the client sends the second call,
   **with the arguments again**. A yes given for one set of recipients could therefore come back
   attached to a different set, or the thread could gain a message between the rounds and change
   the computed recipients. The SDK says explicitly that `requestState` comes back as
   attacker-controlled input and must be integrity-protected (HMAC/AEAD) if it influences anything.
   The plan is to recompute the dialog text on re-entry from the arguments and the live thread,
   and to accept the answer only if a keyed digest of that text matches the one minted in round
   one; otherwise the dialog is shown again. This part needs a corpus of re-entry cases, not just
   a code read.
3. **Double reads (step 2).** The legacy shim runs the handler twice on 2025-era connections as
   well (seen in the 2.4.0 runtime), so the Gmail reads before a dialog happen twice. That costs
   quota, not correctness, but `draft-flow.ts` should be split into "prepare" and "commit" so round
   two repeats no more than it must.
4. **Stateless HTTP and dialogs.** Settled by measurement 2: no dialog over HTTP today, none lost.
   With `inputRequired` (step 2) HTTP could get dialogs for the first time, because the answer
   comes back in a new request.
5. **`bulk_unsubscribe` confirms a rehearsal, not the run (found in the same review, older than
   this change).** The dialog lists the hosts from a dry run; the real run reads the threads again
   and asks no question of its own. A thread whose read fails in the rehearsal is missing from the
   dialog and still contacted in the run; if every read fails, no dialog is shown at all, even under
   `require`. A sender whose first request threw was not remembered, so its second thread was
   contacted, possibly at another host, though the dialog listed it as a duplicate. **Fixed
   17 November 2026, on this branch:** the real run is held to the dialog's thread-to-endpoint list
   (`approved` in `bulkUnsubscribe`), and everything outside it is reported, not contacted. Step 2
   must keep that binding when the dialog moves to `inputRequired`: the rehearsal then runs in round
   one and the list has to travel in the protected `requestState`. Each listed thread gets one
   attempt, so a thread id given twice cannot buy a second request after the first threw. The older
   half, a request that went out and then failed (a redirect the vetting refuses, a timeout, a
   dropped connection) leaving the sender unrecorded so that a LATER call contacted it again, is
   **fixed too (17 November 2026, same branch):** `oneClickUnsubscribe` throws
   `UnsubscribeRequestError` for any failure after the first request started, unless no hop had
   answered and every error code in the chain proves nothing left (`provablyNotSent`: refused,
   unresolvable, unreachable, certificate errors; anything it cannot vouch for counts as sent).
   Both paths record the sender for that error, marked as unconfirmed, and say so in the next
   duplicate's reason. A timeout counts as sent, also one during connection setup: our deadline
   fires as a `TimeoutError` without a code, before undici's own connect timeout could. The review
   of that fix found a third, concurrent case: the record was written only when a call ended, so a
   retry during an open dialog or an unanswered request sent as well. A call now holds the sender
   from its decision to its outcome (`holdSender`), and the bulk run reads the record per thread.
   Step 2 must keep the hold across both `inputRequired` rounds, or release it between them and
   recheck on re-entry.

## Estimate for step 2

Calendar days, no weekend buffer.

| Work | Review / waiting | Total |
|---|---|---|
| 3.5 (draft-flow split 1; `inputRequired` at four sites with state binding 1.5; re-entry corpus and both-era tests, switch to `serveStdio`/`createMcpHandler` 1) | 1.5 (two review rounds, live dialog test on both eras) | **5** |

Step 1 took one day of work. The review rounds and the release are still to come. Waiting time on
Chris (decisions, `npm version`) is not included.

## Step 2 as built (1 Dec 2026)

**Measured first.** Claude Code 2.1.332 against a logging stub served by `serveStdio`: the factory
was asked for a `modern` instance, the connection negotiated 2026-07-28, every request carried
`clientCapabilities: { roots: { listChanged }, elicitation: { form, url } }` in its envelope, and an
`input_required` result came back as a second `tools/call` with `inputResponses` and the
`requestState` echoed byte for byte. In `-p` mode, with no screen to show a form on, the answer was
`cancel`. The same run against the step 2 build in `--demo` with `MAILWARDEN_CONFIRM=ask`:
`create_filter` came back `declined_by_user`, and no filter was added. Whether the form shows in an
interactive session is not measured here (it needs a person at the keyboard).

**What changed.**

| Place | Step 2 |
|---|---|
| `src/index.ts` | `serveStdio(() => makeServer())`. The opening picks the era: `server/discover` gives 2026-07-28, `initialize` gives 2025. |
| `src/http.ts` | `toNodeHandler(createMcpHandler(makeServer, { legacy: "stateless" }))` behind the same Express host and bearer checks. A 2026-07-28 request needs the `Mcp-Method` and `MCP-Protocol-Version` headers (the SDK answers 400 otherwise). |
| `src/dialog.ts` (new) | `DialogRound`: one tool call's view of its dialogs. `confirm()` returns on a yes, throws `declined_by_user` on a no, and throws `NeedsConfirmation` when the question has to be put; `guarded()` turns that into `inputRequired(...)` with a fresh signed state. |
| `src/confirm.ts` | pure parts: `DialogState`, `dialogMaterial`, `roundVerdict`, `isDialogState`, `canonicalJson`; `eraWithoutDialog` is now `multiRoundEra`. |
| `src/tools.ts` | `confirmWithUser` branches on the instance's era: 2026-07-28 goes through `DialogRound`, 2025 keeps `elicitInput` unchanged. `dialogPlan` reads the request's envelope capabilities on 2026-07-28. `unsubscribe` binds its dialog to the exact endpoint, `bulk_unsubscribe` to the thread-to-endpoint list. |

**Why the 2025 path keeps `elicitInput`.** The SDK's legacy shim would serve an `input_required`
return on 2025 too, by sending the elicitation itself and re-entering the handler. It was not used:
it would run every handler twice on today's clients as well (Risk 3), and a timeout or a cancel
would come back as the shim's own `isError` text instead of mailwarden's `declined_by_user` with its
retry hint. `elicitInput` is `@deprecated` in 2.4.0 but documented to work on the legacy path.

**How Risk 2 is held.** The state (`DialogState`) is signed with `createRequestStateCodec`
(HMAC-SHA256, a random 32-byte key per process, bound to the method, ten minutes), verified in the
handler rather than in a server-wide `requestState.verify` hook, so a state that fails is a reason to
ask again, not a protocol error, and the check does not depend on how a server instance was built.
It carries the tool, a single-use nonce (spent the first time a round reads it), the digests already
answered yes in this call, and the digest the state was minted for. The digest is SHA-256 over
`dialogMaterial(tool, args, message, binding)`, canonical JSON. `roundVerdict` decides: an earlier
yes of this call holds; no state of ours means ask; a no, a cancel or an unticked form means no,
whichever question it answered; a ticked yes counts only for the exact pending digest. An expired
state with an answer is a retryable `declined_by_user`, as a 2025 timeout is.

**Risk 5 under step 2.** `bulk_unsubscribe` rehearses in every round, and the rehearsal's list is
part of the digest: a list that came out different (a thread that now reads, an endpoint that moved)
is asked about again, with the new list on screen. The sender hold is released when a round ends
with a question (`settle("nothing")` on the thrown `NeedsConfirmation`) and taken again in the round
that has the answer; a second call in between is asked too, not told "right now".

**Risk 3 is not done.** `draft-flow.ts` was not split into prepare and commit. On 2026-07-28 a draft
that needs a dialog reads the thread (and the send-as list, the sent-to lookups) once per round, so
twice for one yes. That costs quota, not correctness: every second-round read feeds the digest, and a
different result asks again.

**Tests.** `test/dialog.test.ts` is the re-entry corpus: the verdict table, the digest's parts,
and raw 2026-07-28 requests for each way a second call can differ (no state, a forged one, a
replayed one, another tool's, changed arguments the dialog does not show, an endpoint that moved
within its host, a no, an expired yes). Each protection was taken out once and its test went red,
except the state's tool name, which every digest already carries. `test/confirm.test.ts` runs its
dialog tests on both eras; `test/draft-tools.test.ts` runs whole a second time on 2026-07-28 as its
own vitest project, with a test that fails if that project ever quietly runs on 2025 again (its first
setup did: `test/setup.ts` clears every `MAILWARDEN_*` variable, the switch included).
`test/protocol-era.test.ts` and `test/request-era.test.ts` hold the new wiring.

**Not measured.** Claude Desktop on 2026-07-28; a 2026-07-28 client over HTTP other than the SDK's
own; the form in an interactive Claude Code session.

**Review of b9c4a2e (fresh subagent, 1 Dec 2026).** No path to an action without a matching yes
on either era (it probed concurrent retries with one state, missing envelope keys, HTTP round trips
and replays). Fixed after it: a request without a Host header on a loopback `--http` bind passed,
where the replaced transport had refused it; a client that declares only URL-mode elicitation got
the SDK's -32021 protocol error on 2026-07-28 instead of a clean `declined_by_user`; the README row
for `MAILWARDEN_CONFIRM` still said no dialog works over HTTP; the 2025 dialog suites connected by
hand instead of through `serveStdio`; no test took a dialog through a full HTTP round trip; one
test's name claimed more than it can show; SECURITY.md's "a no is a no whatever it answered" was
too broad (a no without a valid state answers nothing and the question is put again).

**Review 949 (grok-mailwarden, 4 Dec 2026), approve-with-nits.** No path to an action without a
matching yes; 24 mutations, 23 caught. Fixed after it: the `--http` Express wiring had no test
(switching the bearer or Host check off left everything green), so `createHttpApp` is now built
without a port and `test/http-app.test.ts` drives it; Host and bearer now run before the JSON
parser, whose error page leaked a stack trace (since 0.2.0); all of 127.0.0.0/8 counts as loopback
(a 127.0.0.2 bind had no Host check, since 0.2.0); the race test for one state's parallel retries
(25 filters with an `await` inside `spend`); a state's age and the spent nonces now run on the
monotonic clock (`at` in `DialogState`), so a wall clock set forward and back cannot revive a spent
state; under `ask` a request that answers a dialog without declaring the capability is refused; a
draft's dialog is bound to its attachments' bytes. Left as they are: a state is spent when the call
reaches its dialog, not when it starts (the digest binds it either way); `approved` with more than
one entry is unreachable today (no tool asks twice); the Gmail reads per round (Risk 3).

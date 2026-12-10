/**
 * Finds every sentence in this repository that ties "mailwarden does not send" to an OAuth
 * SCOPE, and requires each one to be a known, checked site.
 *
 * Why this exists. The project's central promise is that there is no way to send mail. The
 * precise version of it, since 0.36.0: Google enforces it at the token in every tier but
 * `drafts` — `read` holds `gmail.readonly`, `manage` holds `gmail.readonly` +
 * `gmail.messages.modify` + `gmail.labels`, `filters` adds `gmail.settings.basic`, and the send
 * endpoints reject each set with 403 (measured 5 December 2026, scripts/probe-scopes.mjs). The
 * `drafts` tier holds `gmail.modify`, and Google *does* accept that scope on `messages.send` —
 * there the promise rests on the tool surface and on the egress guard, and so it does for a
 * token authorized before 0.36.0. `gmail.messages.modify` is not on Google's published scope
 * list, so the claim is as old as the measurement. Until 0.36.0 `manage` held `gmail.modify`
 * and "the scopes cannot send" was false for every tier but one; it is still false for
 * `drafts`, and a sentence that does not say which tier it means is still the failure.
 *
 * That exact sentence has now been written twice and shipped twice: in six files at once
 * (found 2026-08-13, see docs/RELEASE-CHECKS.md) and again in the "next to a Workspace
 * server" section of 0.15.0 (found 2026-08-26 by csitte.at while mirroring it). Both times a
 * rule already existed in CLAUDE.md saying not to. A rule you have to remember is not a
 * control; this file is the control.
 *
 * How it works — deliberately the same shape as `src/egress.ts`: a wide net plus an explicit
 * list of known-good entries. A NEW sentence that mentions a scope and denies sending fails
 * the test until someone adds it to `ALLOWED` with a reason. Adding it is the moment they
 * read this comment. The point is not that the regexes judge the sentence correctly — they
 * cannot — but that no such sentence can appear without a human having looked at it once.
 *
 * The 2026-08-13 attempt failed because it grepped for particular wordings ("cannot send",
 * "scope.*send") and so missed `docs/SETUP.md`'s "neither grants a send capability" and
 * everything in German. Hence: match the *shape* of the claim (a scope word near a negated
 * send word), in both languages, and accept the false positives — they cost one allow-list
 * line each, once.
 *
 * What it does NOT claim to catch. The net wants a scope word and a negated send word close
 * together; an elliptical sentence slips past it, e.g. docs/SETUP.md's (correct) "gmail.modify
 * *is* a scope Gmail accepts for sending; mailwarden never does, because it registers no tool
 * that could" — "never does" carries no send word of its own. Widening the net far enough to
 * read that would drown the allow list in false positives. This is a net for the shapes that
 * have actually gone wrong here, not a proof that no overstatement exists.
 */

/** Something that names or implies an OAuth scope. */
export const SCOPE_ANCHOR =
  /gmail\.(readonly|modify|messages\.modify|labels|send|compose|settings\.basic)\b|mail\.google\.com|\bscopes?\b|\bgrants?\b|\bauthoriz\w+\b|\bberechtigt\b|\bScope-\w+/i;

/** A denial of sending, in either language, in either order. */
export const NO_SEND = new RegExp(
  // "cannot send", "no compose path", "never grants a send capability", …
  "\\b(no|not|never|cannot|can't|could not|couldn't|neither|nor|without|none|kein\\w*|nicht|nie|ohne)\\b" +
    "[^.]{0,80}?\\b(send\\w*|compose\\w*|senden|sendet|Versand)\\b" +
    "|" +
    // "sending is impossible", "senden ist ausgeschlossen"
    "\\b(send\\w*|compose\\w*|senden|sendet)\\b[^.]{0,40}?\\b(impossible|unmöglich|ausgeschlossen)\\b",
  "i",
);

/**
 * Does the sentence make the distinction that keeps the claim true — naming the tier, the
 * endpoint, the tool surface, or saying outright that `modify` does accept sending?
 *
 * This is a hint for the reader of a failure, never a pass: an unqualified sentence can still
 * be perfectly correct (a tool-surface claim that merely sits next to a scope word), and a
 * qualified one can still be wrong. Both go through `ALLOWED`.
 */
export const TIER_QUALIFIED =
  /\bread\b|\btier\b|\bmodify\s+(does|is|accepts|would)|\baccepts?\b|\benforce\w*\b|\bendpoint\b|\btool surface\b|\begress\b|\bTool-Oberfläche\b|\bTier\b/i;

/**
 * Split prose into sentence-ish units. Crude on purpose: it also breaks on markdown table
 * rows and list items, because a claim in a table cell has to be caught too, and a unit that
 * is too large would drag an unrelated qualifier in and hide the problem.
 */
export function splitSentences(text) {
  return text
    .split(/\n{2,}|(?<=[.!?])\s+(?=[A-Z*`\-])|\n(?=[|\-*#])/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** Every scope-anchored no-send sentence in one file's text. */
export function findScopeAnchoredClaims(text) {
  return splitSentences(text)
    .filter((s) => SCOPE_ANCHOR.test(s) && NO_SEND.test(s))
    .map((sentence) => ({ sentence, qualified: TIER_QUALIFIED.test(sentence) }));
}

/**
 * The known sites. `excerpt` must appear verbatim in the sentence — so rewording a promise
 * breaks the test, which is the intent: a reworded promise is an unchecked promise.
 *
 * Before adding a line here, decide which of these the sentence is:
 *   - a TOOL claim ("there is no send tool") — always safe, tiers do not enter into it;
 *   - a `read`-tier claim ("gmail.readonly cannot send") — safe, Google enforces it;
 *   - a claim about `manage`/`filters` scopes — only safe if it says the promise rests on
 *     the tool surface and the egress guard, NOT on the scope.
 * If it is the third kind and does not say that, do not add it here. Fix the sentence.
 */
export const ALLOWED = [
  {
    file: "README.md",
    excerpt: "Google refuses to send with the token (one from before 0.36.0 can, until re-authorized); ⚠️ opt-in draft-only tier, whose token can",
    why: "Comparison-table cell: names both exceptions in the cell itself, the drafts tier and a token from before 0.36.0 (Grok review MW08), as the qualified prose further down does. Measured 5 December 2026 (scripts/probe-scopes.mjs): 403 on messages.send and drafts.send for every set the tiers but drafts ask for.",
  },
  {
    file: "README.md",
    excerpt: "A token authorized before 0.36.0 still carries `gmail.modify` as well: it keeps working, `--check` warns, and `mailwarden --auth` replaces it with one that cannot send.",
    why: "Names the tier-less exception (an old gmail.modify token can send) and says the replacement is the set measured to be refused. Measured 5 December 2026 (scripts/probe-scopes.mjs): 403 insufficient scope on messages.send and drafts.send for gmail.readonly+gmail.messages.modify+gmail.labels, with and without gmail.settings.basic, against 400 Recipient address required for the gmail.modify control in the same run.",
  },
  {
    file: "SECURITY.md",
    excerpt: "Google refuses each of these sets on `messages.send` and `drafts.send` with 403 insufficient scope",
    why: "The scope-level claim itself, with the method and the control named in the same sentence; the paragraph goes on to the three limits (undocumented scope, the drafts tier, tokens from before 0.36.0). Measured 5 December 2026 (scripts/probe-scopes.mjs): 403 insufficient scope on messages.send and drafts.send for gmail.readonly+gmail.messages.modify+gmail.labels, with and without gmail.settings.basic, against 400 Recipient address required for the gmail.modify control in the same run.",
  },
  {
    file: "docs/ROADMAP.md",
    excerpt: "- **A write scope that cannot send** (0.36.0, 5 December 2026",
    why: "A record of the roadmap item being built, naming the scopes and the measurement. Measured 5 December 2026 (scripts/probe-scopes.mjs): 403 insufficient scope on messages.send and drafts.send for gmail.readonly+gmail.messages.modify+gmail.labels, with and without gmail.settings.basic, against 400 Recipient address required for the gmail.modify control in the same run.",
  },
  {
    file: "docs/SETUP.md",
    excerpt: "Google accepts the scope this needs (gmail.modify) for sending too; mailwarden registers no tool that sends",
    why: "The tier menu of `--auth` quoted as the terminal prints it (test/onboarding.test.ts holds the copy equal to tierMenu()); the same sentence as the src/onboarding.ts entry: it says gmail.modify is accepted for sending and grounds the promise in the tool surface.",
  },
  {
    file: "src/onboarding.ts",
    excerpt: "(gmail.modify) for sending too; mailwarden registers no tool that sends",
    why: "The drafts line of the tier menu `--auth` shows: it says outright that Google accepts gmail.modify for sending and grounds the promise in the tool surface, the distinction this guard exists for. A test (test/onboarding.test.ts) holds that only this line asks for gmail.modify.",
  },
  {
    file: "src/doctor.ts",
    excerpt: "because a fresh --auth gives a token that cannot send",
    why: "Only reached when no enabled tier needs gmail.modify (grantCanSend on the required set is false), i.e. never with the drafts tier. Measured 5 December 2026 (scripts/probe-scopes.mjs): 403 insufficient scope on messages.send and drafts.send for gmail.readonly+gmail.messages.modify+gmail.labels, with and without gmail.settings.basic, against 400 Recipient address required for the gmail.modify control in the same run.",
  },
  {
    file: "src/tiers.ts",
    excerpt: "Label changes on messages and threads, nothing else: no reading, no trash endpoint, no send.",
    why: "Describes gmail.messages.modify alone, as measured; the same comment cites the measurement. Measured 5 December 2026 (scripts/probe-scopes.mjs): 403 insufficient scope on messages.send and drafts.send for gmail.readonly+gmail.messages.modify+gmail.labels, with and without gmail.settings.basic, against 400 Recipient address required for the gmail.modify control in the same run.",
  },
  {
    file: "src/gmail.ts",
    excerpt: "while threads.modify is open to gmail.messages.modify, which cannot send",
    why: "Measured, not assumed: scripts/probe-scopes.mjs on 5 December 2026 got 403 insufficient scope for messages.send and drafts.send with gmail.messages.modify alone and with gmail.readonly+gmail.messages.modify+gmail.labels, against 400 Recipient address required for the gmail.modify control in the same run. The same comment says gmail.modify can send.",
  },
  {
    file: "README.md",
    excerpt: "an account can be authorized read-only, so that its token cannot send either",
    why: "About a THIRD PARTY (aaronsb, v4.3.0): a read-only account is authorized with gmail.readonly, the one Gmail scope Google itself refuses for messages.send — the same reason our own read tier is the only tier whose no-send property Google enforces. Checked at aaronsb's source on 24 Nov 2026: SERVICE_SCOPE_MAP_READONLY in src/accounts/oauth.ts:73 (b0aecf1d) requests gmail.readonly alone for gmail. It would be wrong for any account holding gmail.modify; keep 'read-only' in the sentence.",
  },
  {
    file: "README.md",
    excerpt: "it drops `gmail.send` but keeps `gmail.compose`",
    why: "About a THIRD PARTY's scopes (c0webster/hardened-google-workspace-mcp), and it makes this guard's own point rather than breaking it: their code comments gmail.compose as 'NOT sending' while Google documents it as 'Manage drafts and send emails' AND gmail.modify -- which they also keep -- as 'Read, compose, and send emails'. So their token can send twice over, and gmail.modify alone would do it: the same scope this project's manage tier holds, which is why our own row points at the tool surface. Cites Google's scope page for both. Keep the citation with the sentence — without it this is the exact assertion the guard exists to stop.",
  },
  {
    file: "README.md",
    excerpt: "no send scope needed",
    why: "Tool claim about unsubscribe: RFC 8058 one-click needs no send scope, which is true in every tier. Says nothing about what the granted scopes could do.",
  },
  {
    file: "SECURITY.md",
    excerpt: "which Google **does** accept on `messages.send`",
    why: "Threat model, states the manage-tier exception outright.",
  },
  {
    file: "CLAUDE.md",
    excerpt: "Nie wieder „die Scopes können nicht senden\" schreiben",
    why: "The rule itself, quoting the forbidden wording.",
  },
  {
    file: "CLAUDE.md",
    excerpt: "jede scope-verankerte No-Send-Aussage muss in einer Allowlist stehen",
    why: "Describes this very guard. Caught by it on the run right after it was written, which is the intended behaviour rather than an exception — it makes no claim about what a scope can do.",
  },
  {
    file: "docs/RELEASE-CHECKS.md",
    excerpt: "Achtung, hier stand bis 13.08.2026 etwas Falsches",
    why: "Records the 2026-08-13 incident, quoting the wrong sentence to warn about it.",
  },
  {
    file: "docs/RELEASE-CHECKS.md",
    excerpt: "die Aussage suchen, nicht die Formulierung",
    why: "Records why the first grep-based attempt missed files; quotes the patterns it used.",
  },
  {
    file: "src/tiers.ts",
    excerpt: "The minimal OAuth scope set covering the enabled tiers",
    why: "Same: a description of which scopes are requested per tier.",
  },
  {
    file: "README.md",
    excerpt: "and `drafts` (save and revise drafts, never send)",
    why: "Tier list, a TOOL claim about the drafts tier (the egress guard refuses drafts.send). Matches because the filters entry beside it names gmail.settings.basic.",
  },
  {
    file: "src/tiers.ts",
    excerpt: "mailwarden itself never sends",
    why: "Server instructions for the drafts tier, a TOOL claim (drafts are saved, the user sends). Matches only because the code around it holds a variable named `scope`.",
  },
];

/**
 * Files that live in the working tree but are not in git (see `.gitignore`). CLAUDE.md is one:
 * it is an internal working document and was untracked on 2026-09-04, so a fresh clone — CI, or
 * anyone else's checkout — has no copy. Its entries above stay: the guard still reads the file
 * wherever it exists, which is the machine the file is edited on, and that is where a new
 * wording would be written. What must not happen is `staleAllowances` calling those entries dead
 * just because the file is absent — that would delete the record of two checked sentences on the
 * first CI run and lose the check for good.
 */
export const LOCAL_ONLY = new Set(["CLAUDE.md"]);

/** A site is known when one allow-list entry for that file appears verbatim in the sentence. */
export function isAllowed(file, sentence) {
  return ALLOWED.some((a) => a.file === file && sentence.includes(a.excerpt));
}

/**
 * Claims with no allow-list entry, given `files` as `{ [path]: text }`.
 * Returns the offenders — an empty array is the passing state.
 */
export function unknownClaims(files) {
  const out = [];
  for (const [file, text] of Object.entries(files)) {
    for (const claim of findScopeAnchoredClaims(text)) {
      if (!isAllowed(file, claim.sentence)) out.push({ file, ...claim });
    }
  }
  return out;
}

/** Allow-list entries that no longer match anything — dead lines to remove. */
export function staleAllowances(files) {
  const seen = new Set();
  for (const [file, text] of Object.entries(files)) {
    for (const { sentence } of findScopeAnchoredClaims(text)) {
      for (const a of ALLOWED) {
        if (a.file === file && sentence.includes(a.excerpt)) seen.add(`${a.file}::${a.excerpt}`);
      }
    }
  }
  return ALLOWED.filter(
    (a) => !seen.has(`${a.file}::${a.excerpt}`) && !(LOCAL_ONLY.has(a.file) && !(a.file in files)),
  );
}

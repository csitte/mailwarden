/**
 * Every environment switch the tool layer reads, read once before a server starts.
 *
 * `registerTools` runs per connection, on the client's first request; a wrong value thrown there
 * reached the client as "Internal server error" while the server had already announced itself as
 * running, and the reason showed only with MAILWARDEN_DEBUG=1 (review grok-mailwarden MW02,
 * 11 Dec 2026). Reading them here turns each into the one-line stop at start the docs promise, and
 * lets `--check` name the bad one.
 */
import { resolveCallBudgetMs } from "./budget.js";
import { resolveConfirmMode, resolveDraftDialogOff, resolveDraftSelfWithoutDialog } from "./confirm.js";
import { resolveJournal } from "./journal.js";
import { resolveEnabledTiers } from "./tiers.js";

/** Throws the switch's own error for the first wrong value; the draft switches only with `drafts`. */
export function checkServerEnv(env: NodeJS.ProcessEnv): void {
  const tiers = resolveEnabledTiers(env);
  resolveConfirmMode(env);
  resolveCallBudgetMs(env);
  resolveJournal(env);
  if (tiers.has("drafts")) {
    resolveDraftSelfWithoutDialog(env);
    resolveDraftDialogOff(env);
  }
}

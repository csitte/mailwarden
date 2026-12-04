/**
 * A link that opens a thread in Gmail's web interface — for a person to click, not for the model to
 * fetch (it needs the person's browser session).
 *
 * `authuser=<address>` picks the account. A browser signed in to several Google accounts numbers
 * them in sign-in order, and `/mail/u/0/` opens whichever came first: in a multi-account setup a
 * link without the address opens the wrong mailbox and reports the conversation as missing. The
 * address is the mailbox's own, from `getProfile`, never one read from a mail.
 *
 * `#all/<id>` opens a conversation by the API's hexadecimal id in any label, archived included. The
 * same form is what `taylorwilsdon/google_workspace_mcp` returns, and Google's own MCP server returns
 * a `viewUrl` per message for the same purpose.
 */
export function gmailWebLink(threadId: string, address: string | null | undefined): string | undefined {
  if (!address || !address.includes("@")) return undefined;
  // A reserved domain (RFC 2606) is no Google account: that is the `--demo` mailbox, whose promise
  // is that nothing reaches Gmail, and a link into Gmail would be the one thing that did.
  const domain = address.trim().toLowerCase().split("@").pop()!;
  if (/(^|\.)example\.(com|net|org)$|\.(example|test|invalid|localhost)$/.test(domain)) return undefined;
  // API thread ids are hex. Anything else would be pasted into a URL fragment unchecked.
  if (!/^[0-9a-f]{1,32}$/i.test(threadId)) return undefined;
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(address)}#all/${threadId.toLowerCase()}`;
}

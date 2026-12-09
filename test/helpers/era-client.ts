import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Client } from "@modelcontextprotocol/client";
import { registerTools } from "../../src/tools.js";

/** The two ways a client reaches a dialog: a push-style request (2025), or `input_required` (2026-07-28). */
export type Era = "2025" | "2026-07-28";
export const ERAS: Era[] = ["2025", "2026-07-28"];

/**
 * The era a test file runs on when it does not choose one: `TEST_MCP_ERA`, which the
 * second vitest project sets to run a whole dialog suite again on 2026-07-28 (vitest.config.ts).
 */
export function defaultEra(): Era {
  return process.env.TEST_MCP_ERA === "2026-07-28" ? "2026-07-28" : "2025";
}

export type Answer = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

/**
 * A client that can (or cannot) show a form, answering every elicitation with `answer`, on a real
 * connection of the given era, served by `serveStdio` as src/index.ts serves it: on 2025 the client
 * opens with `initialize`; on 2026-07-28 it is pinned to that revision and fulfils `input_required`
 * itself by calling the tool again with the answer. `asked` collects
 * every dialog's text, once per time the person is asked.
 */
export async function connect(answer?: Answer, era: Era = defaultEra(), elicitation?: Record<string, unknown>) {
  const make = () => {
    const server = new McpServer({ name: "mailwarden", version: "0.0.0" });
    registerTools(server);
    return server;
  };
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "test", version: "0.0.0" },
    {
      ...(elicitation ? { capabilities: { elicitation } } : answer ? { capabilities: { elicitation: {} } } : {}),
      ...(era === "2026-07-28" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {}),
    },
  );
  const asked: string[] = [];
  if (answer) {
    client.setRequestHandler("elicitation/create", async (req) => {
      asked.push(String((req.params as { message?: string }).message));
      return answer;
    });
  }
  // Both eras through serveStdio, as src/index.ts serves them: the client's opening picks the era
  // (initialize for 2025, server/discover for 2026-07-28).
  serveStdio(make, { transport: st });
  await client.connect(ct);
  return { client, asked };
}

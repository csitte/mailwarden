import { defineConfig } from "vitest/config";

/** What every test project shares. */
const base = {
  environment: "node" as const,
  setupFiles: ["./test/setup.ts"],
};

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      all: true,
      include: ["src/**/*.ts"],
      // index.ts is CLI/transport wiring only — every decision it used to make inline (mode
      // dispatch, --account parsing, stray-positional detection) now lives in the fully tested
      // src/cli.ts, so what remains is process/transport glue. tools.ts is declarative MCP
      // registration around the tested modules.
      exclude: ["src/index.ts", "src/tools.ts"],
    },
    // Each project is spelled out in full, without `extends: true`: with it, a project's `include`
    // is added to the root's, and the second project ran the whole suite a second time.
    projects: [
      { test: { ...base, name: "default", include: ["test/**/*.test.ts"] } },
      // The draft dialogs once more on protocol 2026-07-28, where each is an `input_required` round
      // trip instead of a push-style request: same tests, same expectations, the other era
      // (test/helpers/era-client.ts reads TEST_MCP_ERA; not MAILWARDEN_*, which test/setup.ts
      // clears).
      {
        test: {
          ...base,
          name: "2026-07-28",
          include: ["test/draft-tools.test.ts"],
          env: { TEST_MCP_ERA: "2026-07-28" },
        },
      },
    ],
  },
});

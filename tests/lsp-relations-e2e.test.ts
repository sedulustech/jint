import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRelations, type RelationSubject, type Relations } from "@jint/sdk";
import { LspClient } from "../packages/sdk/src/core/relations/client.ts";

// The one test against a real language server: the compiler's own `--lsp --stdio` mode over a
// two-function project. Callers must come back as the caller edge, not as a text match.

const DATE = "export function parseDate(text: string): Date { return new Date(text); }";
const REPORT = [
  'import { parseDate } from "./date";',
  "export function formatReport(text: string): string {",
  "  return parseDate(text).toISOString();",
  "}",
].join("\n");

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    strict: true,
    module: "esnext",
    target: "esnext",
    moduleResolution: "bundler",
  },
  include: ["src"],
});

/** Tsc on PATH, else the repository's own devDependency; null when neither is executable. */
function findTsc(): string | null {
  const onPath = Bun.which("tsc");
  if (onPath !== null) return onPath;
  const local = resolve(import.meta.dir, "../node_modules/.bin/tsc");
  return existsSync(local) ? local : null;
}

const tsc = findTsc();

function parseDateElement(path: string): RelationSubject {
  return {
    name: "parseDate",
    path,
    span: {
      start: { line: 1, column: 0 },
      end: { line: 1, column: DATE.length },
      startByte: 0,
      endByte: DATE.length,
    },
  };
}

test.skipIf(tsc === null)(
  tsc === null
    ? "a real language server answers callers (skipped: no tsc on PATH - install typescript)"
    : "a real tsc --lsp --stdio answers callers with the caller edge",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "jint-lsp-e2e-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), TSCONFIG);
    writeFileSync(join(root, "src/date.ts"), DATE);
    writeFileSync(join(root, "src/report.ts"), REPORT);

    const relations: Relations = createRelations({ root, binary: tsc ?? undefined });
    try {
      const state = await relations.callers(parseDateElement(join(root, "src/date.ts")));
      const caller = state.edges.find((edge) => edge.from.path === "src/report.ts");
      expect(caller?.from.name).toBe("formatReport");
      expect(caller?.from.capture).toBe("function");
      expect(caller?.to.path).toBe("src/date.ts");
      expect(state.text).toContain("CALLERS of parseDate (src/date.ts:1)");
      expect(state.text).toContain("src/report.ts:3   formatReport");
      expect(relations.servers()[0]?.serverInfo?.name).toBeString();
    } finally {
      await relations.close();
    }
  },
  120_000,
);

// A process test, not a unit test: a server that leaves before it answers initialize must fail the
// request instead of hanging the run. The fake server exits on this flag.
const FAKE_SERVER = resolve(import.meta.dir, "../packages/sdk/src/core/relations/fake-server.ts");

test("a language server that exits before initialize fails its request", async () => {
  const client = LspClient.connect({
    command: process.execPath,
    args: [FAKE_SERVER, "--exit-on-start"],
  });
  try {
    // A server that leaves may be seen as an exit or as a closed connection; both name the request.
    await expect(client.initialize("file:///tmp")).rejects.toThrow(/initialize/);
  } finally {
    await client.shutdown();
  }
}, 30_000);

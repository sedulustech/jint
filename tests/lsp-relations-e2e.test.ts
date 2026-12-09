import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRelations, type RelationSubject, type Relations } from "@jint/sdk";
import { LspClient } from "../packages/sdk/src/core/relations/client.ts";
import { rmScratchTree, scratchDir } from "./helpers/dir.ts";

// The one test against a real language server: the compiler's own `--lsp --stdio` mode over a
// two-function project. Callers must come back as a resolved caller edge, not as a name match.

const ROOT = scratchDir("jint-lsp-e2e");
afterAll(() => rmScratchTree(ROOT));

// The repo installs typescript, so this binary is always present; PATH could name another version.
const TSC = resolve(import.meta.dir, "../node_modules/.bin/tsc");
const FAKE_SERVER = resolve(import.meta.dir, "helpers/lsp-fake-server.ts");
const SILENT_SERVER = resolve(import.meta.dir, "helpers/lsp-silent-server.ts");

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

function project(name: string): string {
  const dir = join(ROOT, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "tsconfig.json"), TSCONFIG);
  writeFileSync(join(dir, "src/date.ts"), DATE);
  writeFileSync(join(dir, "src/report.ts"), REPORT);
  writeFileSync(join(dir, "src/todo.ts"), "// nothing is declared here\n");
  return dir;
}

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

test("a real tsc --lsp --stdio answers callers with the caller edge", async () => {
  const root = project("callers");
  const relations: Relations = createRelations({
    root,
    server: { command: TSC, args: ["--lsp", "--stdio"] },
  });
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
}, 120_000);

test("a language server that exits before initialize fails its request", async () => {
  const client = LspClient.connect({
    command: process.execPath,
    args: [FAKE_SERVER, "--exit-on-start"],
  });
  try {
    await expect(client.initialize("file:///tmp")).rejects.toThrow(/initialize/);
  } finally {
    await client.shutdown();
  }
}, 30_000);

test("a subject the server names nothing at answers no-symbol, not an empty list", async () => {
  const root = project("nameless");
  const relations: Relations = createRelations({
    root,
    server: { command: TSC, args: ["--lsp", "--stdio"] },
  });
  try {
    const state = await relations.callers({
      path: join(root, "src/todo.ts"),
      span: {
        start: { line: 1, column: 1 },
        end: { line: 1, column: 2 },
        startByte: 0,
        endByte: 1,
      },
    });
    expect(state.status).toBe("no-symbol");
    expect(state.edges).toEqual([]);
    expect(relations.notes().join("\n")).toContain("named no symbol at src/todo.ts:1");
  } finally {
    await relations.close();
  }
}, 120_000);

test("a server that never answers leaves the query pending, and the run still ends", async () => {
  const client = LspClient.connect({ command: process.execPath, args: [SILENT_SERVER] });
  try {
    await client.initialize("file:///tmp");
    const query = client.request("textDocument/prepareCallHierarchy", {
      textDocument: { uri: "file:///tmp/src/date.ts" },
      position: { line: 0, character: 0 },
    });
    const settled = await Promise.race([
      query.then(() => "answered"),
      Bun.sleep(1000).then(() => "pending"),
    ]);
    expect(settled).toBe("pending");
  } finally {
    const started = Date.now();
    await client.shutdown();
    expect(Date.now() - started).toBeLessThan(10_000);
  }
}, 30_000);

test("a session closes a server whose handshake never answered", async () => {
  const relations: Relations = createRelations({
    root: project("silent-init"),
    server: { command: process.execPath, args: [SILENT_SERVER, "--silent-on-init"] },
  });
  const query = relations.callers(parseDateElement(join(ROOT, "silent-init/src/date.ts")));
  const settled = await Promise.race([
    query.then(() => "answered"),
    Bun.sleep(1000).then(() => "pending"),
  ]);
  expect(settled).toBe("pending");
  const started = Date.now();
  await relations.close();
  expect(Date.now() - started).toBeLessThan(10_000);
}, 30_000);

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COVERAGE_ACTION_MESSAGE } from "../coverage.ts";
import { createRelations, type RelationSubject, type Relations } from "./relations.ts";

// The fake server's canned answers name positions in these exact files, so every range it returns
// lands on text the client can convert back to a span.
const DATE = "export function parseDate(text: string): Date { return new Date(text); }";
const REPORT = [
  'import { parseDate } from "./date";',
  "export function formatReport(text: string): string { return parseDate(text).toISOString(); }",
].join("\n");
const CLI = [
  'import { formatReport } from "./report";',
  "export function main(text: string): string { return formatReport(text); }",
  "export function onTick(): void {}",
].join("\n");

const FAKE_SERVER = new URL("../../../../../tests/helpers/lsp-fake-server.ts", import.meta.url)
  .pathname;

const root = mkdtempSync(join(tmpdir(), "jint-relations-"));
mkdirSync(join(root, "src"), { recursive: true });
writeFileSync(join(root, "src/date.ts"), DATE);
writeFileSync(join(root, "src/report.ts"), REPORT);
writeFileSync(join(root, "src/cli.ts"), CLI);

const relations: Relations = createRelations({
  root,
  server: { command: FAKE_SERVER, args: [] },
});

/** The element the walk would hand a rule: a declaration's own text, at its own span. */
function elementAt(path: string, source: string, line: number, name: string): RelationSubject {
  const lines = source.split("\n");
  const lineText = lines[line - 1] ?? "";
  const startByte = lines.slice(0, line - 1).reduce((bytes, text) => bytes + text.length + 1, 0);
  return {
    name,
    path,
    span: {
      start: { line, column: 0 },
      end: { line, column: lineText.length },
      startByte,
      endByte: startByte + lineText.length,
    },
  };
}

// The element's path is the file the run measured; here it is absolute because the project is
// a temp directory, and the state's text still shows it relative to the root.
const parseDate = elementAt(join(root, "src/date.ts"), DATE, 1, "parseDate");
const formatReport = elementAt(join(root, "src/report.ts"), REPORT, 2, "formatReport");

describe("relations through a language server", () => {
  afterAll(async () => {
    await relations.close();
  });

  test("callers: every subject that calls the subject, with its own raw kind", async () => {
    const state = await relations.callers(parseDate);
    expect(
      state.edges.map((edge) => [edge.from.path, edge.from.span.start.line, edge.from.name]),
    ).toEqual([
      ["src/report.ts", 2, "formatReport"],
      ["src/cli.ts", 2, "main"],
      ["src/cli.ts", 3, "onTick"],
    ]);
    const [report, , tick] = state.edges;
    expect(report?.from.capture).toBe("function");
    expect(report?.to.path).toBe("src/date.ts");
    expect(tick?.from.symbolKind).toBe(24);
    expect(tick?.from.capture).toBeUndefined();
    expect(state.text).toBe(
      [
        "CALLERS of parseDate (src/date.ts:1)",
        "  src/cli.ts:2      main",
        "  src/cli.ts:3      onTick",
        "  src/report.ts:2   formatReport",
      ].join("\n"),
    );
  });

  test("the unmapped kind is one aggregated note ending with the issue clause", () => {
    const notes = relations.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("SymbolKind 24");
    expect(notes[0]).toEndWith(COVERAGE_ACTION_MESSAGE);
  });

  test("callees: the subjects the subject calls", async () => {
    const state = await relations.callees(formatReport);
    expect(state.edges).toHaveLength(1);
    const edge = state.edges[0];
    expect(edge?.to.path).toBe("src/date.ts");
    expect(edge?.to.name).toBe("parseDate");
    expect(edge?.to.capture).toBe("function");
    expect(edge?.to.span.start.line).toBe(1);
    expect(state.text).toBe(
      ["CALLEES of formatReport (src/report.ts:2)", "  src/date.ts:1   parseDate"].join("\n"),
    );
  });

  test("references: the places that name the subject, each in its enclosing subject", async () => {
    const state = await relations.references(parseDate);
    expect(
      state.edges.map((edge) => [edge.from.path, edge.from.span.start.line, edge.from.name]),
    ).toEqual([
      ["src/report.ts", 1, "parseDate"],
      ["src/report.ts", 2, "formatReport"],
      ["src/cli.ts", 1, "formatReport"],
      ["src/cli.ts", 2, "main"],
    ]);
    expect(state.text).toBe(
      [
        "REFERENCES of parseDate (src/date.ts:1)",
        "  src/cli.ts:1      formatReport",
        "  src/cli.ts:2      main",
        "  src/report.ts:1   parseDate",
        "  src/report.ts:2   formatReport",
      ].join("\n"),
    );
  });

  test("a session starts no server until a relation is asked for", async () => {
    // A program that cannot exist: any attempt to start a server would throw here.
    const lazy = createRelations({
      root,
      server: { command: join(root, "no-such-tsc"), args: [] },
    });
    expect(lazy.servers()).toEqual([]);
    expect(lazy.notes()).toEqual([]);
    await lazy.close();
  });

  test("the server that answered is recorded with what it said about itself", () => {
    expect(relations.servers()).toEqual([
      {
        language: "typescript",
        root,
        encoding: "utf-16",
        serverInfo: { name: "jint-fake-server", version: "0.0.0" },
      },
    ]);
  });
});

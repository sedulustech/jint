#!/usr/bin/env bun
/**
 * A stand-in language server for the relations tests: the official JSON-RPC server API over stdio,
 * answering from canned answers for one small project (the tests write the same files to disk, so
 * the server answers ranges that fall on real text). It is a fixture, never a second
 * implementation: the real server is exercised once, by tests/lsp-relations-e2e.test.ts.
 */

import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";
import {
  SymbolKind,
  type CallHierarchyItem,
  type Location,
  type Range,
  type SymbolInformation,
} from "vscode-languageserver-protocol";

// Exercise the client's failure path: a server that leaves before it answers initialize.
if (process.argv.includes("--exit-on-start")) process.exit(0);

const FUNCTION = SymbolKind.Function;
const VARIABLE = SymbolKind.Variable;
const EVENT = SymbolKind.Event;

function range(
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
): Range {
  return {
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter },
  };
}

interface Project {
  root: string;
}

function uriOf(project: Project, relative: string): string {
  return pathToFileURL(join(project.root, relative)).href;
}

function dateProject(project: Project): {
  readonly parseDate: CallHierarchyItem;
  readonly formatReport: CallHierarchyItem;
  readonly main: CallHierarchyItem;
  readonly onTick: CallHierarchyItem;
} {
  const dateUri = uriOf(project, "src/date.ts");
  const reportUri = uriOf(project, "src/report.ts");
  const cliUri = uriOf(project, "src/cli.ts");
  return {
    parseDate: {
      name: "parseDate",
      kind: FUNCTION,
      uri: dateUri,
      range: range(0, 0, 0, 72),
      selectionRange: range(0, 16, 0, 25),
    },
    formatReport: {
      name: "formatReport",
      kind: FUNCTION,
      uri: reportUri,
      range: range(1, 0, 1, 92),
      selectionRange: range(1, 16, 1, 28),
    },
    main: {
      name: "main",
      kind: FUNCTION,
      uri: cliUri,
      range: range(1, 0, 1, 73),
      selectionRange: range(1, 16, 1, 20),
    },
    onTick: {
      name: "onTick",
      kind: EVENT,
      uri: cliUri,
      range: range(2, 0, 2, 33),
      selectionRange: range(2, 16, 2, 22),
    },
  };
}

function symbolsOf(project: Project, path: string): readonly SymbolInformation[] {
  const name = basename(path);
  const uri = uriOf(project, `src/${name}`);
  const symbol = (symbolName: string, kind: SymbolKind, r: Range): SymbolInformation => ({
    name: symbolName,
    kind,
    location: { uri, range: r },
  });
  if (name === "date.ts") return [symbol("parseDate", FUNCTION, range(0, 0, 0, 72))];
  if (name === "report.ts")
    return [
      symbol("parseDate", VARIABLE, range(0, 9, 0, 18)),
      symbol("formatReport", FUNCTION, range(1, 0, 1, 92)),
    ];
  if (name === "cli.ts")
    return [
      symbol("formatReport", VARIABLE, range(0, 9, 0, 21)),
      symbol("main", FUNCTION, range(1, 0, 1, 73)),
      symbol("onTick", EVENT, range(2, 0, 2, 33)),
    ];
  return [];
}

const project: Project = { root: process.cwd() };
const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);

connection.onRequest("initialize", (params: { rootUri?: string }) => {
  if (params.rootUri !== undefined) project.root = fileURLToPath(params.rootUri);
  return {
    capabilities: {
      callHierarchyProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
    },
    serverInfo: { name: "jint-fake-server", version: "0.0.0" },
  };
});

connection.onRequest("textDocument/documentSymbol", (params: { textDocument: { uri: string } }) =>
  symbolsOf(project, params.textDocument.uri),
);

connection.onRequest(
  "textDocument/prepareCallHierarchy",
  (params: { textDocument: { uri: string } }) => {
    const items = dateProject(project);
    const name = basename(params.textDocument.uri);
    if (name === "date.ts") return [items.parseDate];
    if (name === "report.ts") return [items.formatReport];
    return [items.main];
  },
);

connection.onRequest("callHierarchy/incomingCalls", (params: { item: CallHierarchyItem }) => {
  const items = dateProject(project);
  if (params.item.name !== "parseDate") return [];
  return [
    { from: items.formatReport, fromRanges: [range(1, 60, 1, 69)] },
    { from: items.main, fromRanges: [range(1, 52, 1, 64)] },
    { from: items.onTick, fromRanges: [range(2, 30, 2, 32)] },
  ];
});

connection.onRequest("callHierarchy/outgoingCalls", (params: { item: CallHierarchyItem }) => {
  const items = dateProject(project);
  if (params.item.name !== "formatReport") return [];
  return [{ to: items.parseDate, fromRanges: [range(1, 60, 1, 69)] }];
});

connection.onRequest("textDocument/references", (): readonly Location[] => {
  const items = dateProject(project);
  return [
    { uri: items.formatReport.uri, range: range(0, 9, 0, 18) },
    { uri: items.formatReport.uri, range: range(1, 60, 1, 69) },
    { uri: items.main.uri, range: range(0, 9, 0, 21) },
    { uri: items.main.uri, range: range(1, 52, 1, 64) },
  ];
});

connection.onRequest("fake/echo", (params: unknown) => params);

// Exit without answering: the client must fail the pending request, not wait forever.
connection.onRequest("fake/exit", () => process.exit(0));

connection.onRequest("shutdown", () => null);
connection.onNotification("exit", () => process.exit(0));

connection.listen();

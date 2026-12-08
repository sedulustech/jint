/**
 * A language server names what a symbol is with its own SymbolKind. jint's captures are the eight
 * shared names a rule can address; six of them describe a definition, so the mapping is partial. A
 * kind with no capture is not a failure: the edge survives with the server's raw kind, and the run
 * carries one note so the gap can be reported rather than silently swallowed.
 */

import { SymbolKind } from "vscode-languageserver-protocol";
import type { SharedCapture } from "../grammars/shared.ts";

/** Every SymbolKind (1..26) and the shared capture it is, when the capture vocabulary has one. */
const CAPTURE_OF: ReadonlyMap<SymbolKind, SharedCapture> = new Map([
  [SymbolKind.Class, "class"],
  [SymbolKind.Method, "method"],
  [SymbolKind.Constructor, "method"],
  [SymbolKind.Function, "function"],
  [SymbolKind.Interface, "type"],
  [SymbolKind.Enum, "type"],
  [SymbolKind.Struct, "type"],
  [SymbolKind.TypeParameter, "type"],
  [SymbolKind.Variable, "binding"],
  [SymbolKind.Constant, "binding"],
  [SymbolKind.Property, "binding"],
  [SymbolKind.Field, "binding"],
  [SymbolKind.EnumMember, "binding"],
  [SymbolKind.Module, "import"],
  [SymbolKind.Namespace, "import"],
  [SymbolKind.Package, "import"],
]);

export function captureOf(kind: SymbolKind): SharedCapture | undefined {
  return CAPTURE_OF.get(kind);
}

// The test walks this list: a protocol kind added without a mapping fails the suite, not a run.
export const SYMBOL_KINDS: readonly SymbolKind[] = [
  SymbolKind.File,
  SymbolKind.Module,
  SymbolKind.Namespace,
  SymbolKind.Package,
  SymbolKind.Class,
  SymbolKind.Method,
  SymbolKind.Property,
  SymbolKind.Field,
  SymbolKind.Constructor,
  SymbolKind.Enum,
  SymbolKind.Interface,
  SymbolKind.Function,
  SymbolKind.Variable,
  SymbolKind.Constant,
  SymbolKind.String,
  SymbolKind.Number,
  SymbolKind.Boolean,
  SymbolKind.Array,
  SymbolKind.Object,
  SymbolKind.Key,
  SymbolKind.Null,
  SymbolKind.EnumMember,
  SymbolKind.Struct,
  SymbolKind.Event,
  SymbolKind.Operator,
  SymbolKind.TypeParameter,
];

/** The clause every note about jint's own gap ends with, so the fix has one address. */
export const ISSUE_CLAUSE = "file an issue in github.com/sedulustech/jint";

/**
 * The run's one note for kinds jint cannot name. A kind is recorded by number: the protocol's names
 * are not copied here, and the raw kind is what an edge carries anyway.
 */
export function unmappedKindsNote(kinds: Iterable<SymbolKind>): string | null {
  const raw = [...new Set(kinds)].sort((a, b) => a - b);
  if (raw.length === 0) return null;
  const listed = raw.map((kind) => `SymbolKind ${kind}`).join(", ");
  return `the language server reported symbol kinds jint has no capture for (${listed}); their edges keep the raw kind - ${ISSUE_CLAUSE}`;
}

import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/**
 * Capture behavior lives in a grammar's queries.scm, as a `#set! "capture.<name>.<knob>"`
 * directive. The ONE other home for a capture-keyed container is the shared capture contract
 * (core/grammars/shared.ts). A table in the engine turns the directive path into a suggestion.
 */

export const CAPTURES: ReadonlySet<string> = new Set([
  "function",
  "method",
  "class",
  "type",
  "binding",
  "comment",
  "import",
  "docstring",
  "section",
  "paragraph",
  "list_item",
  "list",
]);

/** `type:` is a legitimate key outside a capture table, so the unquoted-key detector leaves it out. */
const UNQUOTED: ReadonlySet<string> = new Set([...CAPTURES].filter((name) => name !== "type"));

const ENGINE = [
  /[\\/]packages[\\/](sdk|contract|cli)[\\/]src[\\/]/,
  /[\\/]packages[\\/]rules[\\/](src|[^\\/]+[\\/]src)[\\/]/,
];
const CONTRACT = /[\\/]packages[\\/]sdk[\\/]src[\\/]core[\\/]grammars[\\/]shared\.ts$/;
const GRAMMARS = /[\\/]packages[\\/]sdk[\\/]src[\\/]core[\\/]grammars[\\/]/;
const TEST = /\.test\.tsx?$/;

const inEngine = (filename: string) =>
  ENGINE.some((rx) => rx.test(filename)) && !CONTRACT.test(filename) && !TEST.test(filename);

const literal = (node: ESTree.Node | null | undefined): string | undefined =>
  node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

const isCaptureLiteral = (node: ESTree.Node | null | undefined): boolean => {
  const value = literal(node);
  return value !== undefined && CAPTURES.has(value);
};

function typeName(node: ESTree.Node): string | undefined {
  if (node.type === "TSTypeReference" && node.typeName.type === "Identifier")
    return node.typeName.name;
  return undefined;
}

function typedCaptureTable(node: ESTree.TSTypeReference): boolean {
  const name = typeName(node);
  if (name !== "Record" && name !== "Set" && name !== "ReadonlySet") return false;
  const params = node.typeArguments?.params ?? [];
  return params.some((param) => typeName(param) === "Capture");
}

function literalCaptureContainer(node: ESTree.NewExpression): boolean {
  if (node.callee.type !== "Identifier") return false;
  const [first] = node.arguments;
  if (first === undefined || first.type !== "ArrayExpression") return false;
  if (node.callee.name === "Set")
    return first.elements.some((element) => isCaptureLiteral(element));
  if (node.callee.name !== "Map") return false;
  return first.elements.some(
    (entry) => entry?.type === "ArrayExpression" && isCaptureLiteral(entry.elements[0]),
  );
}

const keys = (node: ESTree.ObjectExpression) =>
  node.properties.flatMap((property) =>
    property.type === "Property" && !property.computed ? [property.key] : [],
  );

/** A quoted capture-literal key names a table wherever it stands. */
const quotedCaptureKey = (node: ESTree.ObjectExpression) => keys(node).some(isCaptureLiteral);

/** An unquoted key counts in the grammar directory only: `method:` and `class:` are ordinary keys. */
const unquotedCaptureKey = (node: ESTree.ObjectExpression) =>
  keys(node).some((key) => key.type === "Identifier" && UNQUOTED.has(key.name));

export const noCaptureTableRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow a capture-keyed table outside the shared capture contract." },
    messages: {
      table:
        'Capture behavior is a `#set! "capture.<name>.<knob>"` directive in the owning grammar\'s queries.scm, and the only capture-keyed home in the engine is core/grammars/shared.ts.',
    },
  },
  create(context) {
    if (!inEngine(context.filename)) return {};
    const inGrammars = GRAMMARS.test(context.filename);
    const report = (node: ESTree.Node) => context.report({ node, messageId: "table" });
    return {
      TSTypeReference(node) {
        if (typedCaptureTable(node)) report(node);
      },
      NewExpression(node) {
        if (literalCaptureContainer(node)) report(node);
      },
      SwitchCase(node) {
        if (isCaptureLiteral(node.test)) report(node);
      },
      ObjectExpression(node) {
        if (quotedCaptureKey(node) || (inGrammars && unquotedCaptureKey(node))) report(node);
      },
    };
  },
});

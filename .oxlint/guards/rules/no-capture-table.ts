import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/**
 * Capture behavior lives in a grammar's queries.scm, as a `#set! "capture.<name>.<knob>"`
 * directive. The ONE other home for a capture-keyed container is the shared capture contract
 * (core/grammars/shared.ts). A table in the engine turns the directive path into a suggestion.
 *
 * A table the source builds over several statements is still read here: the rule follows a `new
 * Map()`/`new Set()` binding to its `.set`/`.add` calls, and a `const NAME = "capture"` to the
 * computed key that uses it.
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

const CAPTURE_TYPES: ReadonlySet<string> = new Set(["Capture", "SharedCapture"]);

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

function typeName(node: ESTree.Node): string | undefined {
  if (node.type === "TSTypeReference" && node.typeName.type === "Identifier")
    return node.typeName.name;
  return undefined;
}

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
    const constants = new Map<string, string>();
    const containers = new Set<string>();

    const resolve = (node: ESTree.Node | null | undefined): string | undefined => {
      const value = literal(node);
      if (value !== undefined) return value;
      return node?.type === "Identifier" ? constants.get(node.name) : undefined;
    };
    const isCapture = (node: ESTree.Node | null | undefined): boolean => {
      const value = resolve(node);
      return value !== undefined && CAPTURES.has(value);
    };
    const report = (node: ESTree.Node) => context.report({ node, messageId: "table" });

    const typedTable = (node: ESTree.TSTypeReference): boolean => {
      const name = typeName(node);
      if (name !== "Record" && name !== "Set" && name !== "ReadonlySet") return false;
      return (node.typeArguments?.params ?? []).some((param) => {
        const paramName = typeName(param);
        return paramName !== undefined && CAPTURE_TYPES.has(paramName);
      });
    };

    const literalContainer = (node: ESTree.NewExpression): boolean => {
      if (node.callee.type !== "Identifier") return false;
      const [first] = node.arguments;
      if (first === undefined || first.type !== "ArrayExpression") return false;
      if (node.callee.name === "Set") return first.elements.some((element) => isCapture(element));
      if (node.callee.name !== "Map") return false;
      return first.elements.some(
        (entry) => entry?.type === "ArrayExpression" && isCapture(entry.elements[0]),
      );
    };

    const keys = (node: ESTree.ObjectExpression) =>
      node.properties.flatMap((property) => (property.type === "Property" ? [property] : []));

    const keyedByCapture = (node: ESTree.ObjectExpression): boolean =>
      keys(node).some((property) =>
        property.computed
          ? isCapture(property.key)
          : isCapture(property.key) || (inGrammars && unquoted(property.key)),
      );

    const unquoted = (key: ESTree.Node): boolean =>
      key.type === "Identifier" && UNQUOTED.has(key.name);

    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier") return;
        const constant = literal(node.init);
        if (constant !== undefined) constants.set(node.id.name, constant);
        const init = node.init;
        if (
          init?.type === "NewExpression" &&
          init.callee.type === "Identifier" &&
          (init.callee.name === "Map" || init.callee.name === "Set")
        ) {
          containers.add(node.id.name);
        }
      },
      TSTypeReference(node) {
        if (typedTable(node)) report(node);
      },
      NewExpression(node) {
        if (literalContainer(node)) report(node);
      },
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression" || callee.computed) return;
        if (callee.property.type !== "Identifier") return;
        if (callee.property.name !== "set" && callee.property.name !== "add") return;
        if (callee.object.type !== "Identifier" || !containers.has(callee.object.name)) return;
        if (isCapture(node.arguments[0])) report(node);
      },
      SwitchCase(node) {
        if (isCapture(node.test)) report(node);
      },
      ObjectExpression(node) {
        if (keyedByCapture(node)) report(node);
      },
    };
  },
});

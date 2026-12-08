import { defineRule } from "@oxlint/plugins";
import { ENV_VARS } from "../../../packages/sdk/src/core/env.ts";
import type { ESTree } from "@oxlint/plugins";

/**
 * Every variable the source reads from `process.env` is declared in ENV_VARS (core/env.ts), which
 * the reference page is generated from. A variable read but undeclared is invisible to a user.
 */

const INTERNAL: Readonly<Record<string, string>> = {
  JINT_UI_DIST: "the dev and build location of the built UI",
  JINT_UI_NO_HOLD: "makes `jint ui serve` return, for tests",
};

const DECLARED = new Set([...ENV_VARS.map((v) => v.name), ...Object.keys(INTERNAL)]);
const SOURCE = /[\\/]packages[\\/](cli|sdk)[\\/]src[\\/]/;
const OWNER = /[\\/]packages[\\/]sdk[\\/]src[\\/]core[\\/]env\.ts$/;
const TEST = /\.test\.tsx?$/;

const guarded = (filename: string) =>
  SOURCE.test(filename) && !OWNER.test(filename) && !TEST.test(filename);

const isProcessEnv = (node: ESTree.Node | undefined): boolean =>
  node?.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === "process" &&
  node.property.type === "Identifier" &&
  node.property.name === "env";

function nameOf(node: ESTree.MemberExpression): string | undefined {
  if (!node.computed) return node.property.type === "Identifier" ? node.property.name : undefined;
  return node.property.type === "Literal" && typeof node.property.value === "string"
    ? node.property.value
    : undefined;
}

export const envVarDeclaredRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow reading an environment variable that the reference does not declare.",
    },
    messages: {
      undeclared:
        "Declare `{{name}}` in ENV_VARS (core/env.ts), or name it internal in the rule if it is not a user's setting.",
    },
  },
  create(context) {
    if (!guarded(context.filename)) return {};
    const report = (node: ESTree.Node, name: string) => {
      if (DECLARED.has(name)) return;
      context.report({ node, messageId: "undeclared", data: { name } });
    };
    return {
      MemberExpression(node) {
        if (!isProcessEnv(node.object)) return;
        const name = nameOf(node);
        if (name !== undefined) report(node, name);
      },
      VariableDeclarator(node) {
        if (node.init === null || !isProcessEnv(node.init)) return;
        if (node.id.type !== "ObjectPattern") return;
        for (const property of node.id.properties) {
          if (property.type !== "Property" || property.computed) continue;
          const key = property.key;
          const name = key.type === "Identifier" ? key.name : String(key.value ?? "");
          if (name !== "") report(property, name);
        }
      },
    };
  },
});

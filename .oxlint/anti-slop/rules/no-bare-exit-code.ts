import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/**
 * STRUCTURAL BAN - a CLI exit code comes from the table in packages/cli/src/exit.ts, and a number
 * written at the exit site turns that table into a suggestion. The rule names the fix, and it
 * covers the shapes a person writes: the result object, the call, the assignment, a literal return,
 * and `process.exit` taken as a value (an alias escapes a call-site check).
 */

const CLI_SOURCE = /[\\/]packages[\\/]cli[\\/]src[\\/]/;
const TABLE = /[\\/]packages[\\/]cli[\\/]src[\\/]exit\.ts$/;
const TEST = /\.test\.tsx?$/;

/** True where the table is the law: the CLI's own source, minus the table and the tests. */
function guarded(filename: string): boolean {
  return CLI_SOURCE.test(filename) && !TABLE.test(filename) && !TEST.test(filename);
}

function isNumber(node: ESTree.Node | null | undefined): boolean {
  return node?.type === "Literal" && typeof node.value === "number";
}

function isMember(node: ESTree.Node | null | undefined, object: string, property: string): boolean {
  if (node?.type !== "MemberExpression" || node.computed) return false;
  return (
    node.object.type === "Identifier" &&
    node.object.name === object &&
    node.property.type === "Identifier" &&
    node.property.name === property
  );
}

/** `{ exit: 2 }`: the result object the CLI hands back. */
function exitProperty(node: ESTree.Property): boolean {
  const key = node.key.type === "Identifier" ? node.key.name : String(node.key.value ?? "");
  return key === "exit" && isNumber(node.value);
}

export const noBareExitCodeRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow a numeric exit code outside the CLI's exit table.",
    },
    messages: {
      bare: "Name a key of EXIT (packages/cli/src/exit.ts) instead of a number.",
      alias:
        "Call `process.exit` at the call site; an alias hides the exit from the code that owns the codes.",
    },
  },
  create(context) {
    if (!guarded(context.filename)) return {};
    return {
      Property(node) {
        if (exitProperty(node)) context.report({ node, messageId: "bare" });
      },
      CallExpression(node) {
        if (isMember(node.callee, "process", "exit") && isNumber(node.arguments[0])) {
          context.report({ node, messageId: "bare" });
        }
      },
      AssignmentExpression(node) {
        if (isMember(node.left, "process", "exitCode") && isNumber(node.right)) {
          context.report({ node, messageId: "bare" });
        }
      },
      ReturnStatement(node) {
        if (isNumber(node.argument)) context.report({ node, messageId: "bare" });
      },
      MemberExpression(node) {
        if (!isMember(node, "process", "exit")) return;
        const call = node.parent;
        if (call.type === "CallExpression" && call.callee === node) return;
        context.report({ node, messageId: "alias" });
      },
    };
  },
});

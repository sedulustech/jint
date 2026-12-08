import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/**
 * Jint asks System One through its own client; the vendor's package is read for its types alone. A
 * value import of it would pull its client, and its bugs, back in.
 */

const SDK = /[\\/]packages[\\/]sdk[\\/]src[\\/]/;
const TEST = /\.test\.tsx?$/;
const VENDOR = "@typesafe-ai/sdk";

const guarded = (filename: string) => SDK.test(filename) && !TEST.test(filename);

export const typesafeTypesOnlyRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow a value import from the System One vendor package." },
    messages: {
      value:
        "Import a type from @typesafe-ai/sdk, never a value: `import type { … }`. A value import brings the vendor's client.",
    },
  },
  create(context) {
    if (!guarded(context.filename)) return {};
    const check = (
      node: ESTree.ImportDeclaration | ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration,
    ) => {
      if (node.source?.value !== VENDOR) return;
      if (node.importKind === "type" || node.exportKind === "type") return;
      const allTypes =
        node.type === "ImportDeclaration" &&
        node.specifiers.length > 0 &&
        node.specifiers.every((s) => s.type === "ImportSpecifier" && s.importKind === "type");
      if (allTypes) return;
      context.report({ node, messageId: "value" });
    };
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression(node) {
        if (node.source.type === "Literal" && node.source.value === VENDOR) {
          context.report({ node, messageId: "value" });
        }
      },
    };
  },
});

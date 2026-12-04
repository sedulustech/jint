import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/**
 * A `import()` of a path written in the source hides a dependency in the middle of a file. A path
 * read from the environment, the config or a directory walk is runtime data, and it cannot be a
 * top-level import.
 *
 * The type form (`import("x").T`) belongs to `typescript/consistent-type-imports` with
 * `disallowTypeAnnotations`, which the config enables.
 */
export const noInlineImportRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow an inline import of a path written in the source, so the module's surface is visible at the top of the file.",
    },
    messages: {
      expression: "Do not call `import()` of a path written here. Move it to a top-level `import`.",
    },
  },
  create(context) {
    return {
      ImportExpression(node: ESTree.ImportExpression) {
        if (node.source.type !== "Literal" || typeof node.source.value !== "string") return;
        context.report({ node, messageId: "expression" });
      },
    };
  },
});

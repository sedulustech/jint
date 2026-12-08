import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/**
 * One place reads the package version: packages/sdk/src/core/version.ts. A second reader can print
 * a different version, as report.json did before this rule.
 */

const SOURCE = /[\\/]packages[\\/](cli|sdk)[\\/]src[\\/]/;
const OWNER = /[\\/]packages[\\/]sdk[\\/]src[\\/]core[\\/]version\.ts$/;
const TEST = /\.test\.tsx?$/;

const guarded = (filename: string) =>
  SOURCE.test(filename) && !OWNER.test(filename) && !TEST.test(filename);

export const onePackageVersionRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow a second reader of the package version." },
    messages: {
      reader:
        "Read the version from core/version.ts (VERSION). A second reader of package.json can print a different version.",
    },
  },
  create(context) {
    if (!guarded(context.filename)) return {};
    const check = (node: ESTree.ImportDeclaration | ESTree.ExportNamedDeclaration) => {
      const source = node.source?.value;
      if (typeof source === "string" && source.endsWith("package.json")) {
        context.report({ node, messageId: "reader" });
      }
    };
    return { ImportDeclaration: check, ExportNamedDeclaration: check };
  },
});

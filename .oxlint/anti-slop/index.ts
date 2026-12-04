import { definePlugin } from "@oxlint/plugins";
import { noConditionalEmptyObjectSpreadRule } from "./rules/no-conditional-empty-object-spread.ts";
import { noInlineImportRule } from "./rules/no-inline-import.ts";

/** Shape bans that hold for any TypeScript codebase; this repo's own invariants live in guards. */
export const antiSlopPlugin = definePlugin({
  meta: { name: "anti-slop" },
  rules: {
    "no-conditional-empty-object-spread": noConditionalEmptyObjectSpreadRule,
    "no-inline-import": noInlineImportRule,
  },
});

export default antiSlopPlugin;

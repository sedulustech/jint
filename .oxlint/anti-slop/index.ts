import { definePlugin } from "@oxlint/plugins";
import { noConditionalEmptyObjectSpreadRule } from "./rules/no-conditional-empty-object-spread.ts";

/** Shape bans that hold for any TypeScript codebase; this repo's own invariants live in guards. */
export const antiSlopPlugin = definePlugin({
  meta: { name: "anti-slop" },
  rules: {
    "no-conditional-empty-object-spread": noConditionalEmptyObjectSpreadRule,
  },
});

export default antiSlopPlugin;

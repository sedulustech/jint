import { definePlugin } from "@oxlint/plugins";
import { noBareExitCodeRule } from "./rules/no-bare-exit-code.ts";
import { noConditionalEmptyObjectSpreadRule } from "./rules/no-conditional-empty-object-spread.ts";

/** The repo's own rules: shapes that a type check and a review both miss. */
export const antiSlopPlugin = definePlugin({
  meta: { name: "anti-slop" },
  rules: {
    "no-bare-exit-code": noBareExitCodeRule,
    "no-conditional-empty-object-spread": noConditionalEmptyObjectSpreadRule,
  },
});

export default antiSlopPlugin;

import { definePlugin } from "@oxlint/plugins";
import { noBareExitCodeRule } from "./rules/no-bare-exit-code.ts";

/** This codebase's own invariants: a way of working, checked on the syntax tree. Not style. */
export const guardsPlugin = definePlugin({
  meta: { name: "guards" },
  rules: { "no-bare-exit-code": noBareExitCodeRule },
});

export default guardsPlugin;

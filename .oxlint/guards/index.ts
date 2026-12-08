import { definePlugin } from "@oxlint/plugins";
import { envVarDeclaredRule } from "./rules/env-var-declared.ts";
import { noBareExitCodeRule } from "./rules/no-bare-exit-code.ts";
import { noCaptureTableRule } from "./rules/no-capture-table.ts";
import { onePackageVersionRule } from "./rules/one-package-version.ts";
import { typesafeTypesOnlyRule } from "./rules/typesafe-types-only.ts";

/** This codebase's own invariants: a way of working, checked on the syntax tree. Not style. */
export const guardsPlugin = definePlugin({
  meta: { name: "guards" },
  rules: {
    "env-var-declared": envVarDeclaredRule,
    "no-bare-exit-code": noBareExitCodeRule,
    "no-capture-table": noCaptureTableRule,
    "one-package-version": onePackageVersionRule,
    "typesafe-types-only": typesafeTypesOnlyRule,
  },
});

export default guardsPlugin;

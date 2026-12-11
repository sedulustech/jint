import { rules as comments } from "@jint/rules-comments";
import { rules as complexity } from "@jint/rules-complexity";
import { rules as documentation } from "@jint/rules-documentation";
import { rules as errors } from "@jint/rules-errors";
import { rules as meta } from "@jint/rules-meta";
import { rules as naming } from "@jint/rules-naming";
import { rules as node } from "@jint/rules-node";
import { rules as reactHooks } from "@jint/rules-react/hooks";
import { rules as security } from "@jint/rules-security";
import { incompleteRules as seoIncomplete, rules as seo } from "@jint/rules-seo";
import { rules as slop } from "@jint/rules-slop";
import { rules as x } from "@jint/rules-x";
import type { AnyRuleDeclaration, RuleSchema } from "@jint/contract";

export type { AnyRuleDeclaration, RuleSchema } from "@jint/contract";

/**
 * Every domain, by the path a config imports it from: `jint:rules/<key>`. The one place that names
 * the domains - a new domain package is added here and nowhere else.
 */
export const domains: Readonly<Record<string, readonly (RuleSchema | AnyRuleDeclaration)[]>> = {
  comments,
  complexity,
  documentation,
  errors,
  meta,
  naming,
  node,
  security,
  seo,
  slop,
  x,
  // a subdomain is a subpath of its parent's package; the key is the import path under jint:rules/
  "react/hooks": reactHooks,
};

/**
 * Per domain, the rules a config completes with a target and a state: importable, never run as they
 * are.
 */
export const incompleteRules: Readonly<Record<string, readonly { readonly name: string }[]>> = {
  seo: seoIncomplete,
};

export const allRules: readonly (RuleSchema | AnyRuleDeclaration)[] = Object.values(domains).flat();

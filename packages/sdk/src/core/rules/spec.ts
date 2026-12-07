/**
 * The engine half of rule composition: build a rule's schema for one subject, check it, and compile
 * the handle that reads its answer. The declaration vocabulary itself lives in the contract.
 */

import { RULE_SCHEMA } from "@jint/contract/schema";
import { Value } from "@sinclair/typebox/value";
import { SetupError } from "../types.ts";
import { compileDataHandle, criteriaLabels, type Handle } from "./handle.ts";
import type { Rule } from "../types.ts";
import type { Element } from "@jint/contract";

export {
  defineRule,
  resolveDeclaration,
  type AnyRuleDeclaration,
  type Composable,
  type Elements,
  type Kind,
  type RuleDeclaration,
  type RuleSchemaOf,
  type Target,
} from "@jint/contract/rule-spec";

/** One subject's composition: the schema the classifier reads, and the handle that reads its answer. */
export interface Composition {
  readonly schema: import("@jint/contract").RuleSchema;
  readonly handle: Handle;
}

/**
 * Build a rule's composition for one subject, and check it before anyone sends it. This is the only
 * moment the value exists: a declaration has no subject and no text, so load cannot check it. A run
 * stops on a bad composition, naming the rule and the subject - a rule that cannot compose is a
 * config defect, not a property of one unit.
 */
export function composeAll(
  rules: readonly Rule[],
  element: Element,
  text: string,
  subject: string,
): Map<string, Composition> {
  const by = new Map<string, Composition>();
  for (const rule of rules) by.set(rule.name, composeRule(rule, element, text, subject));
  return by;
}

export function composeRule(
  rule: Rule,
  element: Element,
  text: string,
  subject: string,
): Composition {
  return compileComposition(rule.name, rule.resolve(element, text), subject);
}

/**
 * The check lands here because a composed schema is the one value the engine cannot see at load: a
 * declaration has no subject and no text. The run stops on a bad one, before any request.
 */
export function compileComposition(
  ruleName: string,
  schema: import("@jint/contract").RuleSchema,
  subject: string,
): Composition {
  const [problem] = Value.Errors(RULE_SCHEMA, schema);
  if (problem !== undefined) {
    const at = problem.path === "" ? "" : ` at ${problem.path}`;
    throw new SetupError(
      "CONFIG_INVALID",
      `rule '${ruleName}' composed an invalid schema for ${subject}: ${problem.message}${at} - the value must hold the fields of a ${schema.kind ?? "noul"} rule`,
    );
  }
  return {
    schema,
    handle: compileDataHandle(
      schema.handle,
      ruleName,
      "composed rule",
      schema.kind ?? "noul",
      criteriaLabels(schema),
    ),
  };
}

export function questionId(ruleName: string, blockId: string): string {
  return `${ruleName} in ${blockId}`;
}

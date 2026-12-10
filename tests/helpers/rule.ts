import { composeRule } from "../../packages/sdk/src/core/rules/spec.ts";
import type { RuleSchema } from "../../packages/contract/src/schema.ts";
import type { Rule } from "../../packages/sdk/src/core/types.ts";

/**
 * A compiled rule from its declaration, for tests that need one without a config file. It is the
 * shape `compileRule` produces for a declared rule: the schema is the declaration, and `resolve`
 * hands it back unchanged for every subject.
 */
export function rule(schema: RuleSchema): Rule {
  return {
    name: schema.name,
    target: schema.target as Rule["target"],
    kind: schema.kind ?? "noul",
    include: schema.include,
    exclude: schema.exclude,
    includePath: schema.includePath,
    schema,
    resolve: () => schema,
  };
}

/**
 * The handle a rule compiles for one subject. A declared rule's handle is the same for every
 * subject, so a test that reads the policy calls this instead of reaching into the declaration.
 */
export function handleOf(compiled: Rule): ReturnType<typeof composeRule>["handle"] {
  const element = {
    kind: "file" as const,
    span: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 }, startByte: 0, endByte: 0 },
    label: "f0",
    content: "",
  };
  return composeRule(
    compiled,
    element as never,
    "",
    { path: "test", content: "", elements: [] },
    "test",
  ).handle;
}

/**
 * Node runtime rules: does the code re-write a facility the node platform ships. The rule names
 * node modules, so it belongs to this domain rather than to a language domain.
 */

import type { NoulRuleSchema, RuleSchema } from "@jint/contract";

export const should_use_stdlib: NoulRuleSchema = {
  name: "should_use_stdlib",
  target: "functions",
  instructions:
    "Does this function hand-write something its language's standard library already provides? The function under review is the code shown; judge what it computes, not how it is written.",
  criteria: {
    true: "The function hand-writes a facility the platform ships. The forms that count: padding or truncating a string with a loop where padStart/slice exist; deduping or grouping with indexOf/reduce where Set/Map/Object.groupBy exist; clamping with if branches where Math.min/Math.max do; copying with a JSON round-trip where structuredClone exists; building a path by hand - a branch for a trailing separator, or joining with a slash in a template literal - where node:path join does; waiting by wrapping setTimeout in a new Promise where node:timers/promises does. The hand-written version is longer than the call and exists for no stated reason.",
    false:
      "The function does not hand-write a platform facility. Calling the stdlib is the false side, not the true side: padStart, new Set, Math.min, structuredClone, node:path, node:timers/promises in the function are the correct use of the platform, however short the function is - a one-line wrapper around a stdlib call is not a reimplementation. The job may also not be in the platform at all, or the hand-written version differs in a way the code needs: another error message or exit code, a bound the stdlib does not expose, a stream instead of a buffered result, a shape the project's types require.",
  },
  handle: {
    warn: {
      greater_than: 0.6,
      message: "Check for a platform facility this function re-writes.",
    },
    error: {
      greater_than: 0.75,
      message: "Call the platform facility this function re-writes.",
    },
  },
};

export const rules: readonly RuleSchema[] = [should_use_stdlib];

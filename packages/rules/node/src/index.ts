/**
 * Node runtime rules: does the code re-write a facility the node platform ships. The rule names
 * node modules, so it belongs to this domain rather than to a language domain.
 */

import { version } from "node:process";
import { defineRule, type RuleDeclaration } from "@jint/contract";

export const should_use_stdlib: RuleDeclaration<"functions"> = defineRule({
  name: "should_use_stdlib",
  target: "functions",
  instructions: (fn) =>
    "This codebase must avoid reinventing the wheel and creating helpers for functions already present in the runtime's stdlib. " +
    `This codebase uses node ${version}. The runtime stdlib includes modules such as path, fs, os, crypto, util, stream, timers and http, ` +
    "and the language's own methods; the list is not exhaustive. " +
    `Does \`${fn.name}()\` reimplement a function already present in the runtime stdlib?`,
  criteria: {
    true: "The function's body does what a single runtime function already does: a hand-written body stands where one call would do.",
    false:
      "No runtime function computes this result, or the function already calls one - a call to the runtime is not a reimplementation.",
  },
  handle: {
    error: {
      greater_than: 0.75,
      message:
        "Call the platform function this body recomputes. For an extension, node:path extname, lowercased if the code lowercases it.",
    },
  },
});

export const rules = [should_use_stdlib];

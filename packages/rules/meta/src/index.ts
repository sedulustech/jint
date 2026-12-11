/**
 * Rules that judge a rule: the instruction an author writes, read on its own. One rule for now, and
 * it reads terminology: whether the words a question uses belong to the domain or must be guessed.
 */

import type { NoulRuleSchema } from "@jint/contract";

export const uses_clear_terminology: NoulRuleSchema = {
  name: "uses_clear_terminology",
  target: "files",
  instructions: `definitions: [{instruction: an instruction is a requirement, a commandment that an LLM output should follow}]
instruction: {definitions, standard: The instruction must follow clear terminology for the domain it's being classsified in, for the general purpose classifier not needing to guess the context of the question. For example, for engineering, we use "engineer", not "people" nor "reader".}
true: The instruction uses clear terminology that the LLM does not need to guess.
false: The instruction does not use clear terminology.
state: {instruction}`,
  criteria: {
    true: "The instruction uses clear terminology that the LLM does not need to guess.",
    false: "The instruction does not use clear terminology.",
  },
  handle: {
    warn: { greater_than: 0.5 },
    error: {
      greater_than: 0.7,
      message: "Name each term in the instruction and use the domain's word for it.",
    },
  },
};

export const rules = [uses_clear_terminology];

/**
 * Documentation rules: does the prose still read true a year after it was written.
 *
 * Sources, both from developers.google.com/style: timeless-documentation, voice.
 */

import { defineRule } from "@jint/contract";

/** The two answers a judge gives when the paragraph alone does not settle the question. */
const meta = {
  unclear_question: "What this question asks is unclear.",
  unclear_context: "The context I gave is not enough to make a decision.",
};

export const has_time_anchored_wording = defineRule({
  name: "has_time_anchored_wording",
  kind: "choice",
  target: "markdown:paragraph",
  instructions:
    "Which option describes this paragraph: does it describe how the product works, or does it anchor a capability to a point in time?",
  criteria: {
    works: "The paragraph describes how the product works, with no word that anchors it to a time.",
    anchored:
      "The paragraph describes a capability through a point in time: a word or phrase that marks the capability as current, new, imminent, or future, or that points at the moment of writing.",
    ...meta,
  },
  handle: {
    choices: {
      works: "pass",
      anchored: "error",
      unclear_question: "pass",
      unclear_context: "pass",
    },
    undecided: { margin: 0.1, level: "pass" },
  },
});

export const has_passive_voice = defineRule({
  name: "has_passive_voice",
  kind: "choice",
  target: "markdown:paragraph",
  instructions:
    "Which option describes this paragraph: does every action name the actor, or does an action hide who performs it?",
  criteria: {
    names_the_actor: "Each action in the paragraph names who performs it.",
    hides_the_actor:
      "An action in the paragraph hides who performs it, where naming the actor would help the reader.",
    ...meta,
  },
  handle: {
    choices: {
      names_the_actor: "pass",
      hides_the_actor: "error",
      unclear_question: "pass",
      unclear_context: "pass",
    },
    undecided: { margin: 0.1, level: "pass" },
  },
});

export const rules = [has_time_anchored_wording, has_passive_voice];

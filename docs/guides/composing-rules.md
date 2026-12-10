---
title: "Composing rules"
description: "How a rule builds its question from the element it measures and the input it sits in: defineRule, a typed element per target, and one function per field that depends on the subject."
sidebar:
  label: "Composing rules"
---

# Composing rules

A static rule asks the same question of every element. A composed rule asks a question that names
the element.

The difference is measured, not assumed: the static wording read `fileExtension` at 0.29, under the
rule's own 0.75 error tier, so the rule missed the function that motivated it. Naming the function
in the question is what lifted the reading. One reading on one function is evidence for the
direction, not a calibration; the tier stays where the rule's own measurements put it.

The model answers about the thing it can name.

## The shape

`defineRule` takes a rule whose three judged fields may be functions of `(element, text, input)`.

`text` is the element's own source. `input` is the whole subject it sits in: `path`, `content`,
and `elements` in document order, each with its `kind`, `span` and `content`. A question that
judges one element while the body it belongs to decides the answer quotes the body:

```ts
instructions: (_subject, text, input) =>
  `The subject is ${quote(text)}. ` +
  (input.elements.some((element) => element.kind === "message_line")
    ? `The body reads ${quote(input.content)}. `
    : "") +
  "Does this subject leave out what the commit changes?",
```

`quote(text)` wraps the text in `«…»`. The question carries the text itself, so the model reads the
paragraph it judges instead of naming a state key it never sees.

```ts
/** One rule, one file, so a doc can link the file that defines it. */

import { version } from "node:process";
import { defineRule } from "@jint/contract";

export const should_use_stdlib = defineRule({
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
        "Call the platform function this body recomputes: the module that ships it, under the name the runtime uses.",
    },
  },
});
```

`target` decides the type of the parameter. With `target: "functions"` the parameter is a
`FunctionElement`, so `fn.name` completes in the editor and a typo fails to compile.

## What may be composed

| field                                          | may be a function | reason                                                                                      |
| ---------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------- |
| `instructions`                                 | yes               | the question names the subject                                                              |
| `criteria`                                     | yes               | a criterion may quote a fact about the subject                                              |
| `handle`                                       | yes               | a threshold may depend on the element kind                                                  |
| `name`, `target`, `kind`, `include`, `exclude` | no                | one value for the whole run                                                                 |
| state                                          | never             | a request carries one state and many questions; a rule composes its question, not the input |

## Facts that drift

A rule must not repeat a fact the code can read. The runtime version above comes from
`node:process`, so a node upgrade changes the prompt and not the rule:

```ts
import { version } from "node:process";
console.log(version); // v26.1.0
```

The same holds for a package version, a module list, or a directory layout: read it, do not write it.

## What a record keeps

A composed rule has no single instruction text, so the run record carries its name and no
`instructions`, `criteria` or `handle`. The config source is the provenance, the same way a custom
rule's handle is code rather than text.

## Escaping

A question that quotes the name in backticks needs `\`` inside a template literal:

```ts
instructions: (fn) => `Does \`${fn.name}()\` reimplement a function already present in the runtime stdlib?`,
```

That is JavaScript syntax. Dropping the backticks removes the escape and changes the text, and the
reading belongs to the exact text, so change it only beside a measurement.

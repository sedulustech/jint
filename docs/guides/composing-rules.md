---
title: "Composing rules"
description: "How a rule builds its question from the element it measures: defineRule, a typed element per target, and one function per field that depends on the subject."
sidebar:
  label: "Composing rules"
---

# Composing rules

A static rule asks the same question of every element. A composed rule asks a question that names
the element, and a question that names the subject reads higher.

The same instruction text, two shapes:

| text                                                                                     | reading on `fileExtension` |
| ---------------------------------------------------------------------------------------- | -------------------------- |
| "Does this function reimplement a function already present in the runtime stdlib?"       | 0.04                       |
| "Does \`fileExtension()\` reimplement a function already present in the runtime stdlib?" | 0.90                       |

The model answers about the thing it can name.

## The shape

`defineRule` takes a rule whose three judged fields may be functions of the element.

```ts
import { defineRule, type RuleLike } from "@jint/contract";
import { version } from "node:process";

export const should_use_stdlib = defineRule({
  name: "should_use_stdlib",
  target: "functions",
  instructions: (fn) =>
    "This codebase must avoid reinventing the wheel and creating helpers for functions already " +
    `present in the runtime's stdlib. This codebase uses node ${version}. The runtime stdlib ` +
    "includes modules such as path, fs, os, crypto, util, stream, timers and http, and the " +
    "language's own methods; the list is not exhaustive. " +
    `Does \`${fn.name}()\` reimplement a function already present in the runtime stdlib?`,
  criteria: {
    true: "The function's body does what a single runtime function already does: a hand-written body stands where one call would do.",
    false:
      "No runtime function computes this result, or the function already calls one - a call to the runtime is not a reimplementation.",
  },
  handle: {
    error: {
      greater_than: 0.75,
      message: "Use the function node provides instead of hand-writing it.",
    },
  },
});

export const rules: readonly RuleLike[] = [should_use_stdlib];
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

---
title: "Enforcing stdlib use"
description: "A rule that reviews a codebase's own TypeScript: it finds a function whose body recomputes what the Node runtime already ships, such as a hand-written extension parser where `path.extname` exists."
sidebar:
  label: "Enforcing stdlib use"
---

# Enforcing stdlib use

[`should_use_stdlib`](../../../packages/rules/node/src/should-use-stdlib.ts) errors on a function whose body recomputes what a platform function already does, such as one that finds an extension with `lastIndexOf(".")` where `path.extname` exists.

```ts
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

---
title: BYOG — bring your own grammar
description: "Register any tree-sitter grammar, so rules can target the parts of any format: verilog, json, yaml, dart, html."
sidebar:
  label: BYOG
---

# BYOG — bring your own grammar

Tree-sitter has grammars for verilog, json, yaml, dart, html and almost any other format. Register
one, and a rule can target the exact part of that format it needs to judge: a domain team writes its
review questions as rules over the files only it understands.

Writing the queries is not hard with a coding agent. `jint capture` prints what a grammar captures,
with no classifier call, so the agent can check its work as it goes.

## The grammar directory

A grammar is one directory under `$JINT_GRAMMAR_DIR`, default `~/.jint/grammars`. The directory name
is the grammar id. It holds two files, and a third only when the format has a filename extension:

- `<id>.wasm` is the compiled grammar. Its export must be `tree_sitter_<id>`. Leave it out for an
  embedded id, such as `python`, and the embedded parser is reused.
- `queries.scm` holds the patterns that assign [captures](captures.md) and the `#set!`
  [directives](directives.md). For an embedded id, it replaces the embedded
  queries, unless its first line is `; extends`, which adds to them.
- `extensions.json` is a bare JSON array of dot-prefixed extensions, such as `[".v", ".sv"]`, for a
  format that paths can announce. Omit it for a format with no extension, such as a commit message:
  the grammar then answers only to its id, through `--language <id>`.

## Captures

A pattern gives a syntax node a capture. Use a shared capture (`function`, `method`, `class`, `type`,
`binding`, `comment`, `import`) and the [targets](targets.md) and every shipped rule work on your
language unchanged. Anything else is your own capture, which needs one directive. See
[captures](captures.md).

```scheme
(module_declaration) @type
(always_construct) @function
(net_declaration) @binding
(comment) @comment
```

When a node holds text in another language, name its grammar, and that grammar's captures apply inside
it. The Markdown grammar reads front matter this way:

```scheme
((minus_metadata) @frontmatter
  (#set! "capture.frontmatter.definition" "true")
  (#set! "capture.frontmatter.injection" "yaml"))
```

Check what it captures:

```bash
jint capture design.v
```

Every problem, such as a node type the grammar does not have, fails at setup and says what to fix.

## When the release has no wasm

Some grammars ship no wasm asset with their release. Build one from the same source with
emscripten, and record the command.

```bash
emcc -O0 -fvisibility=hidden -sSIDE_MODULE=2 -sWASM=1 \
  -sEXPORTED_FUNCTIONS=_tree_sitter_<id> -Isrc src/parser.c src/scanner.c \
  -o <id>.wasm
```

Four facts make that line what it is.

- `dylink.0` is the section name the engine reads. Emscripten writes it; the wasi-sdk path of
  `tree-sitter build --wasm` writes the older `dylink`, and the engine rejects that name.
- `-sSIDE_MODULE=1` exports every symbol, and a grammar with an external scanner then calls its own
  scanner through `GOT.func` imports the engine cannot resolve. `-sSIDE_MODULE=2` with
  `-fvisibility=hidden` and one exported function keeps those calls inside the module.
- A scanner may call a libc function the engine does not provide. `tree-sitter-gitcommit` calls
  `iswcntrl`; compile a small definition of it into the module.
- `-Os` runs binaryen's full pass pipeline, and a 2 MB module makes that take minutes. `-O0` finishes
  in seconds. Add `scanner.c` only when the grammar has a scanner.

`packages/sdk/src/core/grammars/embedded/SOURCES.md` names, per grammar, whether its wasm came from
the release asset or from this build.

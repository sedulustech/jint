---
title: Grammars
description: "The tree-sitter grammars embedded in the binary and the three files a grammar directory holds."
sidebar:
  label: Grammars
---

# Grammars

jint uses [tree-sitter](https://tree-sitter.github.io/tree-sitter/index.html) to parse your code and embeds the grammars listed below in the binary.

A grammar is a directory named for its id. It holds three files:

- `<id>.wasm` parses the language. Its `tree_sitter_<id>` export must match the directory name.
- `extensions.json` routes files to the grammar. It is a bare JSON array, such as `[".md"]`.
- `queries.scm` holds the extraction patterns and the shape directives.

The walker knows no node types. The `.scm` assigns [captures](captures.md), and the rest of jint
sees only captures.

Your own grammars live in `$JINT_GRAMMAR_DIR`, default `~/.jint/grammars`. A run stops when
the directory cannot be read, or when the one you name does not exist. Each subdirectory is one
grammar. See [Bring your own grammar](byog.md).

## Embedded grammars

<!-- generated:grammars — do not edit. Regenerate with `bun run schema:generate`. -->

| grammar      | extensions                          |
| ------------ | ----------------------------------- |
| `typescript` | `.ts`, `.mts`, `.cts`               |
| `tsx`        | `.tsx`                              |
| `python`     | `.py`                               |
| `markdown`   | `.md`                               |
| `php`        | `.php`                              |
| `go`         | `.go`                               |
| `cpp`        | `.cpp`, `.cc`, `.cxx`, `.hpp`, `.h` |
| `c`          | `.c`, `.h`                          |
| `bash`       | `.sh`, `.bash`                      |
| `css`        | `.css`                              |
| `json`       | `.json`, `.jsonc`                   |
| `toml`       | `.toml`                             |
| `git`        |                                     |
| `yaml`       | `.yaml`, `.yml`                     |
| `query`      | `.scm`                              |

<!-- /generated:grammars -->

Both `c` and `cpp` claim `.h`. Registration order decides, and `cpp` serves it.

`css` captures comments only, because the code captures have no honest reading of css. `json`, `toml` and `yaml` are the same: data has no functions or types, so these grammars exist to route their files to `files` rules.

`query` parses the tree-sitter query language, so jint can read the `queries.scm` files of its own grammars. It captures comments, each top-level pattern as a `definition`, and inside one pattern each `node`, `field` and `capture`. A node's name is its type and a capture's name is the text after its `@`, so a rule reads both without parsing text. A Scheme file also ends in `.scm` and goes to this grammar too: its comments are captured, and its forms read as patterns.

Every grammar joins consecutive comment lines into one comment, so a multi-line `//` or `#` comment is judged whole. A blank line, code between two comments, or a comment at the end of a code line starts a new one. The comment that opens a file belongs to the file, not to a definition, and a `loose-comments` rule judges it. A comment directly above the first definition still documents that definition. [directives.md](directives.md) lists the `merge` and `docstring.owner` directives that set this.

Each wasm is the file attached to an upstream release of `tree-sitter` or `tree-sitter-grammars`. [SOURCES.md](https://github.com/sedulustech/jint/blob/main/packages/sdk/src/core/grammars/embedded/SOURCES.md) lists the release and the sha256 of every one.

## Walk

The walk turns one parsed file into elements. Each element carries a capture, a span, a positional
label (`d0`, `c2`, `i0`), an optional name, its parent label and its source.

- **Parsing is demand-driven.** jint parses a file only when a rule targets elements in it. A
  `files` rule reads the raw source and skips the parse.
- **Unparsed files are a note.** Without a grammar, a file is measured as raw source by a `files`
  rule. Otherwise the run notes it once, for example `not parsed (no grammar): .json, .sql`.
- **A named file with no grammar is an error.** An explicit path, an element-target rule and no
  grammar give a `MISSING_GRAMMAR` setup error that names the supported grammars.

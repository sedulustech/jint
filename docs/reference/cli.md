---
title: CLI reference
description: "Every verb and flag of the jint command, generated from the CLI."
sidebar:
  label: CLI
---

# CLI reference

Every verb and flag of the jint command, generated from the CLI.

<!-- generated:reference — do not edit. Regenerate with `bun run schema:generate`. -->

## Verbs

The first operand is the verb. There is no default verb. The nouns and flags of a verb are indented under it.

### `run`

classify files and report the findings

```sh
jint run src/
```

#### `str`

piped stdin as one subject

```sh
cat snippet.ts | jint run str -
```

#### `paths`

a path list from piped stdin

```sh
git diff --name-only HEAD~1 | jint run paths -
```

#### `reclassify`

classify one recorded reading again, filed as the agent's

_`<run-id> <classification-id>`_

```sh
jint run reclassify <run-id> <classification-id> -
```

#### `decompose`

rank the parts where the defect sits

_`<run-id> <classification-id>`_

```sh
jint run decompose <run-id> <classification-id>
```

#### `--language`

grammar for piped or extensionless input

_`<id>`_

```sh
jint run src/ --language python
```

#### `--config`

the config file to use

_`<path>`_

```sh
jint run src/ --config ci/jint.config.json
```

#### `--exclude`

skip inputs that match a glob (repeatable)

_`<glob>`_

```sh
jint run src/ --exclude "**/*.gen.ts"
```

#### `--disable`

turn a rule off (repeatable)

_`<name>`_

```sh
jint run src/ --disable is_short
```

#### `--rule`

run only these rules (repeatable)

_`<name>`_

```sh
jint run src/ --rule is_short
```

#### `--concurrency`

the most classifier calls in flight

_`<n>`_

```sh
jint run src/ --concurrency 8
```

#### `--walk-workers`

the threads that parse files

_`<n>`_

```sh
jint run src/ --walk-workers 4
```

#### `--timeout`

the time limit for one classifier call, in seconds

_`<secs>`_

```sh
jint run src/ --timeout 60
```

#### `--json`

print the report as JSON

```sh
jint run src/ --json
```

#### `--dry-run`

list the rules that would run, then exit

```sh
jint run src/ --dry-run
```

#### `--unscoped`

measure named files outside the config scope

```sh
jint run src/ --unscoped
```

#### `--no-cache`

ask every question, skip the answer cache

```sh
jint run src/ --no-cache
```

#### `--no-header`

hide the rules and scope header

```sh
jint run src/ --no-header
```

### `ui`

serve the run UI, opened on the newest run

```sh
jint ui serve
```

### `runs`

list the newest runs, or show one classification's request

```sh
jint runs list
```

#### `--last`

how many of the newest runs to list

_`<n>`_

```sh
jint runs list --last 10
```

#### `--json`

print the store's record as JSON

```sh
jint runs show <run> <classification> --json
```

### `capture`

print what jint extracts from a file, without classifying

```sh
jint capture doc.md
```

#### `--config`

the config file to use

_`<path>`_

```sh
jint capture doc.md --config ci/jint.config.json
```

#### `--exclude`

skip inputs that match a glob (repeatable)

_`<glob>`_

```sh
jint capture doc.md --exclude "**/*.gen.ts"
```

#### `--rule`

mark the population of one rule

_`<name>`_

```sh
jint capture doc.md --rule is_short
```

#### `--walk-workers`

the threads that parse files

_`<n>`_

```sh
jint capture doc.md --walk-workers 4
```

#### `--queries`

extraction queries that replace the grammar's

_`<file.scm>`_

```sh
jint capture doc.md --queries my.scm
```

#### `--grammar`

a custom grammar for this call

_`<dir>`_

```sh
jint capture doc.md --grammar ./grammars/ini
```

#### `--json`

print the report as JSON

```sh
jint capture doc.md --json
```

### `skills`

write the agent skills that ship with jint to a directory

```sh
jint skills export .claude/skills
```

### `docs`

print a doc that ships with jint

```sh
jint docs config
```

### `rules`

compose one rule's question for the subjects a path holds

```sh
jint rules explain is_greppable src/
```

#### `--config`

the config file to use

_`<path>`_

```sh
jint rules explain is_greppable src/ --config ci/jint.config.json
```

#### `--queries`

extraction queries that replace the grammar's

_`<file.scm>`_

```sh
jint rules explain is_greppable src/ --queries my.scm
```

#### `--grammar`

a custom grammar for this call

_`<dir>`_

```sh
jint rules explain is_greppable src/ --grammar ./grammars/ini
```

#### `--json`

print the report as JSON

```sh
jint rules explain is_greppable src/ --json
```

### `relations`

ask the language server what stands around one element

```sh
jint relations callers src/date.ts@L12
```

#### `--config`

the config file to use

_`<path>`_

```sh
jint relations callers src/date.ts@L12 --config ci/jint.config.json
```

#### `--json`

print the report as JSON

```sh
jint relations callers src/date.ts@L12 --json
```

## Flags for every verb

### `--help`

show this help

_`-h`_

```sh
jint --help
```

### `--version`

print the version

```sh
jint --version
```

### `--debug`

print structured debug logs

```sh
jint --debug
```

## Exit codes

Every exit path of the CLI uses one of these codes. Warnings alone never fail a run.

| Code  | Meaning                                                                                               |
| ----- | ----------------------------------------------------------------------------------------------------- |
| `0`   | Ran. No error findings; warnings alone exit 0.                                                        |
| `1`   | Ran. Error findings. The lint verdict, and the only code a hook should act on.                        |
| `2`   | Nothing useful ran: bad command, bad config, or nothing matched the rules' scope.                     |
| `3`   | Ran but could not finish: a provider, network or auth failure. Results are partial; a retry may help. |
| `130` | Interrupted (SIGINT).                                                                                 |

<!-- /generated:reference -->

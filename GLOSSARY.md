# Glossary

Canonical vocabulary for jint contributors and agents. Concepts only - implementation detail
lives in the code and docs. Each definition matches how the code uses the term today; terms are
added here when introduced, and only when necessary.

## Scope

classification vs finding: a classification is always produced (a value, or refused) and never
actionable; a finding is a classification its handle judged actionable and is the only output that
demands action.

## Terms

- **answer** — what the model returns per question: a calibrated probability, or a refusal.
- **answer cache** — jint's store of answers on disk, one entry per question, keyed by the request
  that question would be sent alone plus the endpoint. A hit sends
  nothing. It is not the endpoint's own input cache, which only makes a sent request cheaper.
- **binding** — an element that is a name bound to a non-callable, non-type value.
- **class** — an element that is class-like: the @class capture (ts/tsx/python/php/cpp
  class declarations). Distinct from @type so a rule can judge classes as classes; every other type
  shape (interfaces, structs, enums, aliases, modules) stays @type.
- **classifying** — asking the model whether a claim holds for one state; jint only ever
  classifies states, it never generates or transforms them.
- **capture** — the jint-owned name a grammar's queries assign to a matched node
  (function, method, class, type, binding, comment, import): what one element IS. Singular names
  one element; the plural addresses the group a rule targets. A capture name is an identity,
  never a label, and is flat: no dotted names at either layer.
- **capture verb** — run extraction over an input under a chosen grammar and query set,
  yielding elements while the classifier stays unplugged. The SDK function `capture()` is lint's
  pipeline without the classifier, and the CLI verb `jint capture` prints that function's result.
  Each element carries its span and its whole text, the file sliced by that span.
  The config-loading variant `captureFor` loads the config like run does, so capture previews the
  population a rule will judge, and capture with --rule marks that population.
- **capture vocabulary** — the capture names a run accepts: the shared captures every grammar may
  address, and the grammar-autonomous captures a grammar's own .scm declares with a
  `capture.<name>.definition` directive. Any other capture fails the run at setup, naming the
  directive to add.
- **directive** — a #set! fact in a queries.scm attached to one pattern declaring how the engine treats what that pattern extracts; validated at load. Naming principle: the prefix names the grouper, the suffix the knob, the value the setting; names never name the node — the pattern is the target.
- **`selfNesting`** — a grammar's .scm #set! directive (#set! "selfNesting", beside the pattern whose shape it changes): same-capture candidates nest legitimately
  (markdown's sections). Without it, a same-capture match inside an existing same-capture
  element reads as a wrapper's payload and collapses into it unless the tail distance is real.
- **choice** — a rule kind whose question selects one named option; the answer is the selected
  option's label, with a probability per option.
- **confidence** — the provider's own number, 0-1, on a score or choice answer. Not derived from the
  probabilities and never an input to a verdict; absent when the provider returns none.
- **criteria** — the prose on a question describing what each answer means; pins the boundary.
- **diff** — an input kind: a unified patch, judged as per-file blocks.
- **scope** — a path selection with an owner: include/exclude patterns that select which files
  a rule may measure. The config's scope is `rules.include`/`rules.exclude`, the default scope of
  every rule. A rule's scope is its own include/exclude, which replaces the config's for that rule
  and claims its files across the config exclude. `--unscoped` drops the config's scope for named
  files and a path list, never a rule's own. The secret denylist and gitignore are exclusions, not
  scopes, and always win.
- **dimension** — one semantic property of the measured subject. Orthogonal dimensions of one subject stay separate rules or questions; a criteria stacking several is a rule trying to be two.
- **domain** — a named group of rules, one package, imported as jint:rules/<domain>. A domain is a subject a rule belongs to: a property judged (comments, naming) or a technology (typescript, react). A domain holds rules and may nest subdomains; it is not a dimension (one property inside one rule) and not a scope (a path selection).
- **subdomain** — a domain nested in another, a refinement of it (comments/typescript under comments): it adds rules or examples for one technology and never rewords its parent's questions. It is a subpath of the parent's package, never a package of its own.
- **descent default** — how a capture treats a match nested inside another match of the same
  capture.
- **injection** — a capture whose text is in another language, declared by a directive; that language's grammar captures what is inside it, in the same file.
- **element** — the measured subject: one thing a rule can judge — a file, a diff block, or a
  node-derived function, comment, type, binding, or import. Carries its hierarchy (parent). The
  union of element kinds (FileElement, FunctionElement, ...) is what a classification references;
  the walk-time form additionally carries the element's source. Targets stay rule-side: a rule
  resolves targets, an element is what they land on.
- **relations** — a subject's relationships: callers, callees, references.
- **edge** — a relation row.
- **subject** — the resolved target of one classification: an element bound to the state it is
  judged under; a subset of the state. A whole-file subject (file or str) carries a FileState; a
  single element carries an ElementState.
- **node type** — one grammar's raw tree-sitter node type (node-types.json); grammar-local,
  with no shared meaning across grammars. Never a rule target (the lang:node_type lane was
  cancelled 2026-10-15 with the verilog removal); the qualified capture address is the only
  grammar-local targeting.
- **qualified capture address** — the grammar-scoped targeting form `{grammar}:{capture}` (e.g.
  `markdown:h2`, `markdown:paragraph`): the only road to a grammar-autonomous capture. Validated against the
  captures the grammar's queries EMIT (derived syntactically at load - the .scm is the single
  source, no manifest involvement); an unknown grammar or an unemitted capture is a setup error,
  never a silent no-match. The bare form is schema-rejected.
- **`h1.section`–`h6.section`** — markdown's heading and everything under it, down to the next
  heading of its level or a higher one.
- **`h1`–`h6`** — markdown's heading line alone, marks included, one capture per level
  (`markdown:h4` is every `####` line). Its parent is its section.
- **code_block**, **code** — markdown's whole fence, and the text inside it. An indented block is
  `code` alone.
- **list** — markdown's whole list (`markdown:list`), bulleted or numbered, with its entries inside it.
- **`list_item`** — one entry of a markdown list, its marker and what is nested in it included
  (`markdown:list_item`). Its text alone is its paragraph.
- **paragraph** — a run of markdown body text (`markdown:paragraph`), in a section, a list entry or a
  quote.
- **`statement_group`** — typescript's and tsx's top-level code capture (@statement_group,
  `typescript:statement_group`): executable statements at program level that no definition owns
  (a script's setup calls, a CLI's main loop), one element per run of adjacent statements. Only
  another element ends the run - blank lines and comments ride inside (capture merge
  "adjacent"); a leaf, so a loop's bindings are its implementation. A test construct stays a
  function.
- **`query:definition`**, **`query:node`**, **`query:field`**, **`query:capture`** — the captures of a
  queries.scm file: a pattern at the top of the file, a node inside a pattern, a `field:` of a node,
  and an `@name` on a node. A node's name is its type and a capture's name is the text after its `@`.
- **false positive rate**
  — findings a human reviewer would reject as wrong or not actionable,
  over total findings; estimated by span-level spot-checks during calibration.
- **finding** — a classification its handle judged actionable; the only output that demands action.
- **grammar** — the parser (wasm) plus its extraction half (queries.scm assigning captures);
  shipped embedded, one directory per language, overridable per custom grammar dir.
- **handle** — the rule's policy: thresholds (declarative) or a policy callback (TS tier) that
  turns classifications into findings.
- **headword** — the term a glossary entry defines: the bolded phrase before the em dash.
  The entry describes its headword and nothing outside it.
- **input** — what a run classifies: where the bytes come from, nothing more.
- **input kind** — how the CLI interprets an input: file, dir, diff, or str. CLI perspective;
  not to be confused with target (rule perspective).
- **identity** — every tracked entity carries one id: a uuid minted at creation and
  propagated unchanged through every payload (request record, classification input, finding, cell),
  never the state sent to the model: a fresh id each run would make identical code a different
  request. A label ("d0", "L10", a span string) is the renderable part of an entity, never its
  key, never a join target. The two never meet: ids are keys, labels are display. Positional
  strings shift on edits and collide across files; ids need neither stability nor readability
  because the run scopes every address. An entity that a reader may want in time order (a run, a
  classification) mints a uuidv7, whose first 48 bits are the millisecond; the rest mint a uuidv4.
- **instructions** — the question stating the claim being judged; kind-stated (says what the
  element is). Criteria pins the boundary; editing either is a recalibration event.
- **inventory** — every element in a file.
- **leaf** — a capture whose element has no child elements: every other capture inside it is hidden, while its whole text is still judged. Set by `capture.<name>.leaf`; true by default for function, method and binding.
- **classification** — one reading of a rule at one element or input, by the classifier; always produced (a value, or refused), never actionable by itself. The run's own is the **original**; a user or agent who edits the question or code and classifies again files **#1**, **#2**, … under the same run, and none of them changes the run.
- **node** — a tree-sitter syntax node.
- **noul** — the number the model returns per question: a calibrated probability in [0, 1] that
  the claim holds.
- **noun** — the CLI word for a declared input read, INSIDE run: the first operand names
  the read (str, paths) when the next operand is `-`. Any other operand is a target, noun names
  included.
- **parsing** — turning source text into a parse tree; the first step of deriving an inventory.
- **pass** — the level a handle returned when a classification needs no action: the score-map or
  choice tier that never fires (both use pass/warn/error) and the absent-classification state for
  noul handles. Not a finding, not noise: a classification judged acceptable.
- **path list** — one flat list of paths, one per line, read as declared (`jint run paths -`): no
  VCS vocabulary, no path algebra — entries are the caller's bytes used verbatim as file
  identity. A malformed list is a named LIST_* setup error (unreadable bytes, an entry that
  would need interpreting, empty); a listed path that resolves to nothing is a
  not-in-the-walk note, never a silent skip.
- **payload** — the positional after a noun: always `-`, declaring piped stdin as the read.
  There is no inline payload; a noun followed by anything else is a usage error naming the
  correct form.
- **undecided** — a classification too close to call: its top tier's probability leads the runner-up
  tier's by less than the rule's `margin`. The rule maps it to a tier and message like any other.
- **refused** — a classification with no value: the model was asked and gave no answer, so the question did not apply to the state as it was judged. Not a severity and not an error: no handle reads it, no finding follows. In the response body: `refusal`. Distinct from undecided (an answer too close to call) and from a skip (jint chose not to ask).
- **verb** — the CLI command word: the FIRST positional IS the command (run, serve, capture)
  and the rest are its operands; there is no implicit verb, so a missing or unknown first
  positional is a usage error. After run, every operand is a target, so a file named capture
  runs as `jint run capture`.
- **provider** — the service at the endpoint that answers jint's questions. The url selects it, its
  last segment names the protocol (`/decisions` or `/v1/systemone`), and a key goes only to the url it
  is paired with.
- **protocol** — the request and response format a provider's API defines, with its path, auth
  header and error meanings. The endpoint's url selects it.
- **question key** — the name a question goes under in a request body (`q0`, `q1`): its position in
  the request. Distinct from the question's id, which the run records beside the request.
- **question** — one classified judgment request sent to the model about one state: the claim to judge plus the state it judges.
- **rule** — the classifying mechanism: name, criteria, target, classify, handle. Rules fire;
  findings result. A rule has three lifecycles: its declaration, its composition for one subject,
  and the answer to the question it composed.
- **rule composition** — the schema a rule produces for one subject: the instructions, criteria and
  handle that one question and one finding use. A field that is a function is called once here, and
  the result is checked against the rule schema before it is sent. Load never sees it.
- **rule declaration** — a rule as a config writes it: name, target, kind, scope, and its question
  fields, each a value or a function of the subject. Load checks its shape only; the body of a
  function is not read there.
- **request** — the recorded classifier call: the exact bytes sent to the model and the
  response, plus metadata (ts, status). Software terminology, deliberately broad. Distinct from question: a request is the recorded CALL
  (what the model saw and answered); a question is one judgment inside it.
- **result** — the tool's derived outcome for one request: the answers, per-rule verdicts,
  and timings a request produced. A result is a SUBSET of its request — the request is the
  recorded call, the result is what jint derived from it.
- **test** — the runs of one rule version on fixed inputs, compared against the previous
  version's. Two runs show the rerun noise. Calibration proceeds in tests; not the reserved `test`
  capture.
- **calibration** — testing a rule and editing its instructions or criteria until it is right.
- **control** — a small input with a known answer, used to calibrate a rule: healthy controls read one way, defective controls the other, and the handle's thresholds sit inside the gap between them.
- **actor** — who produced a classification: the **rule** (the run's original), the **user** (in the UI) or the **agent**. A filed classification records it as `by`.
- **tampering** — editing a rule, its handle, or the config's scope so a finding stops firing, instead of fixing what it flagged. It differs from a recalibration event only in intent: a recalibration edit improves how the rule measures, tampering removes the finding. A change to a rule is its own reviewable item, never part of the change the rule checks.
- **run** — one execution of jint: input resolution, walk, target resolution, classification,
  findings. Every classification, finding, dump, and request
  belongs to exactly one run. A failed run is still a run. Calibration compares runs.
- **severity** — what a handle returned: "error" (exit code 1), "warn", or "pass".
- **span** — the exact location of an element: every element is a slice of source. Rides on the
  element (sort key, display) and on findings so a report can show the classified source.
- **state** — exactly what the model judges for one question.
- **strategy** — a model of the state and questions sent to the classifier, balancing
- **sdk** — the in-process library a consumer calls: the engine layer (config, walk, classify,
  lint, output) plus its public barrel. Same process as its caller: "SDK" says call-into-me, never a separate runtime.
- **comments** — the rule target for DOCUMENTATION: the pair frame — a definition judged together
  with the comments it owns (its attached run, its internal notes, its docstrings, and its code).
  A module docstring or file header (docstringOf module) has no definition frame: it is loose
  commentary, like any other unowned run. An owned
  comment element never matches separately, so a narration rule fires exactly once per documented
  definition. The name is shared with @comment in the singular/plural
  split: the capture names ONE comment element, the target plural addresses the documentation
  elements a rule judges.
- **loose comments** — the complement of comments: comment elements NO definition owns (standalone
  runs, and inline comments outside any definition). Together with comments it is disjoint and
  jointly exhaustive over comment text, so a rule can measure a comment under exactly one target
  and none escapes both.
- **method** — an element that is a member function: the @method capture, covering class-body
  functions, receivers, and in-class or out-of-line member definitions. Distinct from @function
  so a rule can judge members as members.
- **rule target** — which elements a rule judges; resolves over the two namespaces
  (FILE / CAPTURE) and the target vocabulary (files, functions, classes, methods,
  types, bindings, definitions, comments, loose-comments, imports). Declarative: a name or an
  explicit list; the shipped rules use the list form. 'noun' stays CLI-owned - it names a declared
  input read, never a capture.
- **definitions** — the umbrella shorthand for every definition capture at once
  (functions, classes, methods, types, bindings): the same measured set as the explicit union.
  It is shorthand: prefer the specific targets.
- **walk worker** — a thread that parses files for the walk, with a parser memory of its own.
- **walk** — the pass that turns parsed sources into inventory elements (and the
  directory pass that turns an on-disk tree into the files to walk).

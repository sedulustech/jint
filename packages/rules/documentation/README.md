# `@jint/rules-documentation`

Two rules over prose, from the
[Google developer documentation style guide](https://developers.google.com/style), licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/): `has_time_anchored_wording` and
`has_passive_voice`. Both are `choice` rules with an escape per uncertainty, so a paragraph the model
cannot judge passes instead of becoming a finding.

## What was measured

This repo's own docs: 29 documents, 524 prose paragraphs, 482 calls.

| rule                        | option                                  | picked |
| --------------------------- | --------------------------------------- | ------ |
| `has_time_anchored_wording` | `works`                                 | 323    |
| `has_time_anchored_wording` | `anchored`                              | 47     |
| `has_time_anchored_wording` | `unclear_question` or `unclear_context` | 154    |
| `has_passive_voice`         | `names_the_actor`                       | 84     |
| `has_passive_voice`         | `hides_the_actor`                       | 60     |
| `has_passive_voice`         | `unclear_question` or `unclear_context` | 379    |

## What is not measured

No hand-labelled sample of these paragraphs exists, so there is no healthy-max / defective-min gap
for either rule, and neither tier is calibrated. A paragraph the model cannot judge passes, which
keeps the noise out and also hides recall: the counts above say what the model chose, not whether
each choice is right.

The next step for either rule is a hand-labelled sample of the picked paragraphs: read the ones it
called `anchored` and the ones it called `hides_the_actor`, and count how many are right.

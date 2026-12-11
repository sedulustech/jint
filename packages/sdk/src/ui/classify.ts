import { createClassifier } from "../core/provider/client.ts";
import { assertEndpointKey } from "../core/provider/endpoint.ts";
import { classifiedState } from "../core/rules/classify.ts";
import type { AnyState, Classifier, QuestionSchema } from "../core/types.ts";
/**
 * The classification route: classify ONE edited question against ONE edited state and answer, so a
 * reader can reword criteria or change the code in the run UI and see the reading move. Nothing is
 * recorded to the run store and nothing is written to the config: the edit lives in the request.
 */
import type { ClassifiedAnswer, Refusal } from "@jint/contract";

/** The one question name an edited classification is asked under. */
const QUESTION_NAME = "edited";

export interface ClassifyRequest {
  /**
   * The judged state as the model saw it: a file (content) or an element (source), with a path only
   * when the rule's request carried one.
   */
  state: { path?: string; content?: string; source?: string };
  question: QuestionSchema;
}

export interface ClassifyOptions {
  /** The classifier to ask; default the environment-keyed Decisions client. */
  classifier?: Classifier;
}

/** The exchange of one classification, as it was sent (absent when the classifier was injected). */
export interface SentExchange {
  request: unknown;
  response: unknown;
}

export interface ClassificationEdit {
  instructions?: string | Readonly<Record<string, unknown>>;
  criteria?: Record<string, string>;
  code?: string;
}

export function parseEdit(body: unknown): ClassificationEdit | string {
  if (typeof body !== "object" || body === null) return "body must be a JSON object";
  const { instructions, criteria, code } = body as Record<string, unknown>;
  if (
    instructions !== undefined &&
    (typeof instructions !== "string" || instructions.trim() === "")
  )
    return "instructions must be a non-empty string when present";
  if (code !== undefined && typeof code !== "string") return "code must be a string when present";
  if (criteria !== undefined) {
    if (typeof criteria !== "object" || criteria === null || Array.isArray(criteria))
      return "criteria must be an object when present";
    if (!Object.values(criteria).every((text) => typeof text === "string"))
      return "every criteria text must be a string";
  }
  const edit: ClassificationEdit = {};
  if (instructions !== undefined) edit.instructions = instructions as string;
  if (criteria !== undefined) edit.criteria = criteria as Record<string, string>;
  if (code !== undefined) edit.code = code as string;
  return edit;
}

/**
 * The original with the edit laid over it; an edit naming a criterion the original lacks is
 * refused.
 */
export function applyEdit(
  original: ClassifyRequest,
  edit: ClassificationEdit,
): ClassifyRequest | string {
  const { question, state } = original;
  const overrides = edit.criteria ?? {};
  const base = question.criteria as readonly string[] | Record<string, string> | undefined;
  const known = Array.isArray(base)
    ? base.map((_, level) => String(level))
    : Object.keys(base ?? {});
  const unknown = Object.keys(overrides).filter((key) => !known.includes(key));
  if (unknown.length > 0)
    return `no such criteria: ${unknown.join(", ")} (the question has ${known.join(", ")})`;
  const criteria = Array.isArray(base)
    ? base.map((text, level) => overrides[String(level)] ?? text)
    : { ...base, ...overrides };
  const code = edit.code;
  return {
    state:
      code === undefined
        ? state
        : state.content !== undefined
          ? { ...state, content: code }
          : { ...state, source: code },
    question: {
      ...question,
      instructions: edit.instructions ?? question.instructions,
      criteria,
    } as QuestionSchema,
  };
}

/**
 * The run view's answer shape for a classifier answer - the shape a recorded reading has, so the
 * same card renders a recorded answer and an edited one.
 */
export function viewAnswer(question: QuestionSchema, answer: ClassifiedAnswer | Refusal): unknown {
  if ("refused" in answer) return { type: "refusal" };
  const confidence = answer.confidence !== undefined ? { confidence: answer.confidence } : {};
  if (question.type === "noul") return { type: "noul", noul: answer.value };
  if (question.type === "score") {
    // the legend carries each level's text; the card shows the levels from it
    const legend = Object.fromEntries(
      (question.criteria as readonly string[]).map((text, level) => [String(level), text]),
    );
    return {
      type: "score",
      score: answer.value,
      legend,
      probabilities: answer.probabilities,
      ...confidence,
    };
  }
  return {
    type: "choice",
    choice: answer.choice,
    probabilities: answer.probabilities,
    ...confidence,
  };
}

/**
 * Ask the classifier the one edited question: the answer in the run view's shape and, with the
 * default classifier, the exchange that produced it. Nothing is recorded here - the caller files
 * the classification under the run it edits.
 */
export async function classifyEdited(
  request: ClassifyRequest,
  options: ClassifyOptions = {},
): Promise<{ answer: unknown; sent?: SentExchange }> {
  if (options.classifier === undefined) assertEndpointKey();
  let sent: SentExchange | undefined;
  const classifier =
    options.classifier ??
    recordingClassifier((exchange) => {
      sent = exchange;
    });
  const answers = await classifier(editedState(request), { [QUESTION_NAME]: request.question });
  const answer = answers[QUESTION_NAME];
  return {
    answer: answer === undefined ? { type: "refusal" } : viewAnswer(request.question, answer),
    sent,
  };
}

/** A classifier that keeps the exchange it sent and received. */
function recordingClassifier(record: (exchange: SentExchange) => void): Classifier {
  return createClassifier({
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      record({
        request: parseJson(String(init?.body ?? "")),
        response: parseJson(await response.clone().text()),
      });
      return response;
    },
  });
}

/** The state the edit is asked under: a content state keeps its path, an element state its source. */
function editedState(request: ClassifyRequest): AnyState {
  // A state that carries a path is asked with it (the rule includes it); one without is asked
  // without, so the classification is the request the reading was.
  const { path, content, source } = request.state;
  const includePath = path !== undefined;
  return content !== undefined
    ? classifiedState({ path: path ?? "", content }, includePath)
    : classifiedState({ path: path ?? "", source: source ?? "", id: "edited" }, includePath);
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

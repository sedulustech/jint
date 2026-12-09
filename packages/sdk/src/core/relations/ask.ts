/**
 * One question about one place, answered and closed: the session a query makes for itself, and the
 * facts the run-level caller would have recorded. A verb and a reader share it, so neither has to
 * remember the close - and a session made here never outlives the answer.
 */

import {
  createRelations,
  type RelationKind,
  type RelationSubject,
  type RelationsOptions,
  type RelationsState,
} from "./relations.ts";
import type { LspServer } from "../lsp/servers.ts";

export interface AskOptions extends RelationsOptions {
  readonly kind: RelationKind;
  readonly subject: RelationSubject;
}

/** The answer, and what the server said about itself while answering it. */
export interface AskedRelations {
  readonly state: RelationsState;
  readonly servers: readonly LspServer[];
  /** The session's degradation notes: a place it could not name, a kind it could not map. */
  readonly notes: readonly string[];
}

export async function askRelations(options: AskOptions): Promise<AskedRelations> {
  const relations = createRelations(options);
  try {
    const state = await relations[options.kind](options.subject);
    return { state, servers: relations.servers(), notes: relations.notes() };
  } finally {
    await relations.close();
  }
}

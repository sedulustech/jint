/** The classification id, next to the run id: the two identity helpers jint mints. */

import { uuidv7 } from "./provider/run-id.ts";

/**
 * A classification's id: a uuidv7, unique across machines and sortable by when the reading was
 * made. Minted once, at creation, and carried through every payload from there.
 */
export function newClassificationId(): string {
  return uuidv7(Date.now());
}

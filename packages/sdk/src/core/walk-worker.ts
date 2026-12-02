/**
 * The walk worker: one thread with its own wasm memory, serving walkSubject for a WalkPool. It
 * takes a registry once, then one subject at a time, and answers each with the walked inventory.
 *
 * The message handler is installed synchronously, before any await: a message that arrives while
 * the handler is missing is dropped. The grammar side loads lazily inside the handler, so the
 * classifier stack never loads here.
 */

import type { GrammarRegistry } from "./grammars/grammars.ts";
import type { WalkSubjectOptions } from "./rules/walk-subject.ts";
import type { Subject } from "./types.ts";

/** Pool to worker. The first message is `init`; every later one is a `walk` job. */
export type WalkRequest =
  | { readonly t: "init"; readonly registry: GrammarRegistry }
  | {
      readonly t: "walk";
      readonly id: number;
      readonly subject: Subject;
      readonly options: Omit<WalkSubjectOptions, "registry">;
    };

declare const self: Worker;

let registry: GrammarRegistry | undefined;

self.onmessage = async (event: MessageEvent<WalkRequest>) => {
  const request = event.data;
  if (request.t === "init") {
    registry = request.registry;
    return;
  }
  // oxlint-disable-next-line anti-slop/no-inline-import -- loads the classifier stack on the first job, so the worker's init stays cheap
  const { walkSubject } = await import("./rules/walk-subject.ts");
  const walked = await walkSubject(request.subject, { ...request.options, registry });
  self.postMessage({ t: "walked", id: request.id, walked });
};

self.postMessage({ t: "ready" });

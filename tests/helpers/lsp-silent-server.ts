#!/usr/bin/env bun
/**
 * A language server that starts, answers the handshake, and then answers nothing. It stands for the
 * failure the client cannot catch with a deadline on a healthy server: a live process that never
 * replies. The test asserts the query stays pending, so the run waits and does not answer wrongly.
 */

import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";

const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);

// `--silent-on-init`: the handshake never answers either, so the session waits on initialize.
if (!process.argv.includes("--silent-on-init")) {
  connection.onRequest("initialize", () => ({
    capabilities: { callHierarchyProvider: true, positionEncoding: "utf-8" },
  }));
}
// Every later request is swallowed: the promise never settles, and no error reaches the client.
connection.onRequest(() => new Promise(() => undefined));
connection.listen();

import { describe, expect, test } from "bun:test";
import { pathToFileURL } from "node:url";
import { LspClient } from "./client.ts";

// The fake server is a real child process speaking the same JSON-RPC transport the client uses;
// its answers are canned, which is what makes it a fixture rather than a second implementation.
const FAKE_SERVER = new URL("../../../../../tests/helpers/lsp-fake-server.ts", import.meta.url)
  .pathname;
const ROOT = pathToFileURL(process.cwd()).href;

async function connected(): Promise<LspClient> {
  const client = LspClient.connect({ command: process.execPath, args: [FAKE_SERVER] });
  await client.initialize(ROOT);
  return client;
}

describe("the language-server client", () => {
  test("a request is answered after initialize, and the server's identity is kept", async () => {
    const client = await connected();
    try {
      expect(client.serverInfo?.name).toBe("jint-fake-server");
      await expect(client.request("fake/echo", { hello: "world" })).resolves.toEqual({
        hello: "world",
      });
    } finally {
      await client.shutdown();
    }
  });

  test("an unknown method fails with an error that names the method", async () => {
    const client = await connected();
    try {
      await expect(client.request("fake/absent", {})).rejects.toThrow(/fake\/absent/);
    } finally {
      await client.shutdown();
    }
  });

  test("a server that exits fails the request it was answering, naming it", async () => {
    const client = await connected();
    try {
      await expect(client.request("fake/exit", {})).rejects.toThrow(/fake\/exit/);
    } finally {
      await client.shutdown();
    }
  });
});

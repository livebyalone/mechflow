import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpServer } from "../src/server.js";
import { BoundedStdioTransport } from "../src/stdio.js";

const max = 16 * 1024 * 1024;
const ping = (id: string) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n";
let root: string;
let input: PassThrough;
let server: ReturnType<typeof createMcpServer>;
let replies: unknown[];

beforeEach(async () => {
  replies = [];
  root = mkdtempSync(join(tmpdir(), "mechflow-stdio-"));
  input = new PassThrough();
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      replies.push(JSON.parse(chunk.toString("utf8")));
      done();
    },
  });
  server = createMcpServer(root);
  await server.connect(new BoundedStdioTransport(input, output));
});

afterEach(async () => {
  await server.close();
  input.destroy();
  rmSync(root, { recursive: true, force: true });
});

describe("stdio request frames", () => {
  it("accepts exactly 16 MiB including CR but not LF, even with another frame in the same read", async () => {
    const next = ping("next");
    const joined = Buffer.alloc(max + 1 + Buffer.byteLength(next), " ");
    joined.write(ping("limit").trimEnd());
    joined.write("\r\n", max - 1);
    joined.write(next, max + 1);
    input.write(joined);
    await vi.waitFor(() => expect(replies).toEqual([
      { jsonrpc: "2.0", id: "limit", result: {} },
      { jsonrpc: "2.0", id: "next", result: {} },
    ]));
  });

  it("refuses an oversized frame before its newline and can receive the next frame", async () => {
    const first = Buffer.alloc(max, " ");
    first.write(ping("oversized").trimEnd());
    input.write(first);
    expect(replies).toEqual([]);
    input.write(" ");
    await vi.waitFor(() => expect(replies).toMatchObject([
      { id: null, error: { code: -32000, data: { code: "REQUEST_MESSAGE_TOO_LARGE" } } },
    ]));
    input.write(" \n" + ping("next"));
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[1]).toEqual({ jsonrpc: "2.0", id: "next", result: {} });
    expect(JSON.stringify(replies[0])).not.toContain("oversized");
  });

  it("correlates invalid tool parameters to a request with a valid envelope", async () => {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: ["not an object"] }) + "\n");
    await vi.waitFor(() => expect(replies).toMatchObject([
      { id: 3, error: { code: -32602, data: { code: "INVALID_ARGUMENT" } } },
    ]));
    expect(JSON.stringify(replies)).not.toContain("not an object");
  });

  it("distinguishes invalid UTF-8, envelope errors, and non-finite field values", async () => {
    input.write(Buffer.from([0xff, 0x0a]));
    input.write('{}\n');
    input.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"simulate","arguments":{"path":"sample.yaml","seed":1e400,"steps":1}}}\n');
    await vi.waitFor(() => expect(replies).toMatchObject([
      { id: null, error: { code: -32700 } },
      { id: null, error: { code: -32600 } },
      { id: 3, error: { code: -32602, data: { code: "INVALID_ARGUMENT", field: "seed" } } },
    ]));
    expect(JSON.stringify(replies)).not.toContain("sample.yaml");
  });
});

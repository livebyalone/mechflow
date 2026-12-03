import type { Readable, Writable } from "node:stream";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema, ErrorCode, JSONRPCMessageSchema, JSONRPCRequestSchema, type JSONRPCMessage, type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const LF = 0x0a;

// The SDK's message schema also validates part of params. Keep the request
// ID when only that field is invalid, without dispatching the bad request.
const ToolCallEnvelope = JSONRPCRequestSchema.extend({
  method: CallToolRequestSchema.shape.method,
  params: z.unknown().optional(),
});

/** Per-line limit rather than a limit on all bytes in a pipe read. */
export class BoundedStdioTransport implements Transport {
  onmessage?: Transport["onmessage"];
  onerror?: Transport["onerror"];
  onclose?: Transport["onclose"];

  private started = false;
  private frame = Buffer.alloc(0);
  private used = 0;
  private discarding = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  constructor(private readonly stdin: Readable = process.stdin, private readonly stdout: Writable = process.stdout) {}

  async start(): Promise<void> {
    if (this.started) throw new Error("stdio transport has already started");
    this.started = true;
    this.stdin.on("error", this.onInputError);
    this.stdin.on("data", this.onData);
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.stdin.off("error", this.onInputError);
    this.stdin.off("data", this.onData);
    if (this.stdin.listenerCount("data") === 0) this.stdin.pause();
    this.clearFrame();
    this.discarding = false;
    this.onclose?.();
  }

  send(message: JSONRPCMessage): Promise<void> {
    return this.write(message);
  }

  private write(message: object): Promise<void> {
    return new Promise((resolve, reject) => {
      this.stdout.write(JSON.stringify(message) + "\n", (error) => error ? reject(error) : resolve());
    });
  }

  private rejectFrame(code: number, message: string, reason: string, id: RequestId | null = null): void {
    // JSON-RPC framing errors use null if no correlation id can be known.
    // The SDK Transport type excludes null, so write these directly on the wire.
    void this.write({ jsonrpc: "2.0", id, error: { code, message, data: { code: reason } } })
      .catch((error: Error) => this.onerror?.(error));
  }

  private readonly onInputError = (error: Error): void => this.onerror?.(error);

  private readonly onData = (chunk: Buffer): void => {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(LF, start);
      const end = newline < 0 ? chunk.length : newline;
      if (!this.discarding) {
        const fragment = chunk.subarray(start, end);
        if (fragment.length > MAX_FRAME_BYTES - this.used) {
          this.clearFrame();
          this.discarding = true;
          this.rejectFrame(-32000, "stdio message is too large", "REQUEST_MESSAGE_TOO_LARGE");
        } else if (newline >= 0 && this.used === 0) {
          this.dispatch(fragment);
        } else {
          this.append(fragment);
          if (newline >= 0) {
            const bytes = this.frame.subarray(0, this.used);
            this.clearFrame();
            this.dispatch(bytes);
          }
        }
      }
      if (newline >= 0) this.discarding = false;
      start = end + 1;
    }
  };

  private append(fragment: Buffer): void {
    const required = this.used + fragment.length;
    if (required > this.frame.length) {
      const next = Buffer.allocUnsafe(Math.min(MAX_FRAME_BYTES, Math.max(required, 1024, this.frame.length * 2)));
      this.frame.copy(next, 0, 0, this.used);
      this.frame = next;
    }
    fragment.copy(this.frame, this.used);
    this.used = required;
  }

  private clearFrame(): void {
    this.used = 0;
    this.frame = Buffer.alloc(0);
  }

  private dispatch(bytes: Buffer): void {
    let value: unknown;
    try { value = JSON.parse(this.decoder.decode(bytes)); }
    catch {
      this.rejectFrame(ErrorCode.ParseError, "stdio message is not valid UTF-8 JSON", "INVALID_JSON");
      return;
    }
    const parsed = JSONRPCMessageSchema.safeParse(value);
    if (!parsed.success) {
      const call = ToolCallEnvelope.safeParse(value);
      if (call.success) return this.rejectToolParams(call.data.id);
      return this.rejectFrame(ErrorCode.InvalidRequest, "invalid JSON-RPC message", "INVALID_REQUEST");
    }
    const message = parsed.data;
    if ("id" in message && "method" in message && message.method === "tools/call" &&
        !CallToolRequestSchema.safeParse(message).success) {
      return this.rejectToolParams(message.id);
    }
    this.onmessage?.(message);
  }

  private rejectToolParams(id: RequestId): void {
    this.rejectFrame(ErrorCode.InvalidParams, "invalid tools/call parameters", "INVALID_ARGUMENT", id);
  }
}

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

type ToolCall = (args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;

/** Keep SDK discovery and our argument/error policy on the same schemas. */
export class ToolRegistry {
  private readonly calls = new Map<string, ToolCall>();

  constructor(private readonly server: McpServer) {}

  registerTool<Shape extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: z.ZodObject<Shape> },
    handler: (args: z.output<z.ZodObject<Shape>>) => CallToolResult | Promise<CallToolResult>,
  ): void {
    this.server.registerTool<z.ZodType, z.ZodObject<Shape>>(name, config, handler);
    this.calls.set(name, (args) => {
      const parsed = config.inputSchema.safeParse(args);
      if (parsed.success) return handler(parsed.data);
      const issue = parsed.error.issues[0]!;
      const key = issue.path[0];
      // Only fixed top-level schema field names may reach the wire, not
      // submitted keys, Zod's diagnostic text, or argument values.
      const field = typeof key === "string" && Object.hasOwn(config.inputSchema.shape, key) ? key : undefined;
      const code = field !== undefined && !Object.hasOwn(args, field)
        ? "MISSING_ARGUMENT"
        : field !== undefined && issue.path.length === 1 && issue.code === "too_big" && Number.isSafeInteger(args[field])
          ? "ARGUMENT_OUT_OF_RANGE"
          : "INVALID_ARGUMENT";
      throw new McpError(ErrorCode.InvalidParams, "Input validation error", { code, ...(field ? { field } : {}) });
    });
  }

  installDispatch(): void {
    // The SDK's high-level dispatch turns invalid arguments into isError.
    // Override only that dispatch using the public Server registration API.
    this.server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (params.task) {
        throw new McpError(ErrorCode.InvalidParams, "Task calls are not supported", { code: "INVALID_ARGUMENT" });
      }
      const call = this.calls.get(params.name);
      if (!call) throw new McpError(ErrorCode.InvalidParams, "Unknown tool", { code: "UNKNOWN_TOOL" });
      return call(params.arguments ?? {});
    });
  }
}

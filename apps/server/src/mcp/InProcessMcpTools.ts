import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { McpClientCaller } from "./McpInvocationContext.ts";

export interface InProcessMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  /** The compact JSON Schema agents see on /mcp. */
  readonly inputSchema: unknown;
}

export interface InProcessMcpToolResult {
  readonly isError: boolean;
  /** Structured content as JSON when the tool returned it, otherwise its text content. */
  readonly text: string;
}

/**
 * The orchestration MCP tools, callable inside this server as an outside MCP client would call
 * them on /mcp, with the same access checks. Voice control uses it so its tools are the agents'.
 */
export class InProcessMcpTools extends Context.Service<
  InProcessMcpTools,
  {
    readonly tools: ReadonlyArray<InProcessMcpToolDefinition>;
    readonly call: (input: {
      readonly name: string;
      readonly arguments: Record<string, unknown>;
      readonly client: McpClientCaller;
    }) => Effect.Effect<InProcessMcpToolResult>;
  }
>()("t3/mcp/InProcessMcpTools") {}

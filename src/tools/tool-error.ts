import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

const URL_ELICITATION_REQUIRED: number = ErrorCode.UrlElicitationRequired;

export interface ToolErrorResult {
  [key: string]: unknown;
  isError: true;
  content: { type: 'text'; text: string }[];
}

/**
 * A thrown tool error as the MCP SDK would report it, built here so the
 * result can still carry the caller's advisories and waiting messages. A URL
 * elicitation request is rethrown, exactly as the SDK passes it through.
 */
export function toolErrorResult(error: unknown): ToolErrorResult {
  if (error instanceof McpError && error.code === URL_ELICITATION_REQUIRED) throw error;
  return {
    isError: true,
    content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  };
}

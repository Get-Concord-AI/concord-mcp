import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

const URL_ELICITATION_REQUIRED: number = ErrorCode.UrlElicitationRequired;

// A type alias, not an interface: the MCP SDK's result type has an index
// signature, which an object type alias satisfies implicitly.
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions
export type ToolErrorResult = {
  isError: true;
  content: { type: 'text'; text: string }[];
};

/**
 * A thrown tool error as the MCP SDK would report it, built here so the
 * result can still carry the caller's advisories and waiting messages. A URL
 * elicitation request is rethrown, exactly as the SDK passes it through.
 */
export function toolErrorResult(error: Error | string): ToolErrorResult {
  if (error instanceof McpError && error.code === URL_ELICITATION_REQUIRED) throw error;
  return {
    isError: true,
    content: [{ type: 'text', text: typeof error === 'string' ? error : error.message }],
  };
}

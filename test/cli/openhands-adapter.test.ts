import { describe, expect, expectTypeOf, it } from 'vitest';

import type { JsonObject } from '../../src/install/json-value.js';
import { configureOpenHandsRequest } from '../../src/install/openhands-config.js';

describe('OpenHands conversation setup', () => {
  it('preserves the existing request and installs the tools and instructions once', () => {
    const request = {
      workspace: { working_dir: '/my-checkout' },
      agent: {
        llm: { model: 'custom', api_key: 'example-only' },
        tools: [{ name: 'other', params: { option: 3 } }],
        mcp_config: { other: { command: 'other-server', args: ['--port', '9000'] } },
        agent_context: { system_message_suffix: 'Keep my instructions.', load_memory: true },
      },
    };
    const result = configureOpenHandsRequest(JSON.stringify(request));
    expectTypeOf(result).toExtend<JsonObject>();
    expectTypeOf(result.agent.mcp_config).toExtend<JsonObject | undefined>();
    expect(result).toMatchObject({
      ...request,
      agent: {
        ...request.agent,
        tools: [...request.agent.tools, { name: 'concord' }],
        agent_context: { load_memory: true },
      },
    });
    expect(result.agent.agent_context?.system_message_suffix).toMatch(
      /^Keep my instructions\.[\s\S]+start_work/u,
    );
    expect(configureOpenHandsRequest(JSON.stringify(result))).toEqual(result);
  });

  it('adds Concord to an inline Agent with no tools or context yet', () => {
    const result = configureOpenHandsRequest('{"agent":{"llm":{"model":"test"}}}');
    expect(result.agent.tools).toEqual([{ name: 'concord' }]);
    expect(result.agent.agent_context?.system_message_suffix).toContain('inbox');
  });

  it('leaves stored profiles and static MCP entries for the user to configure', () => {
    expect(() => configureOpenHandsRequest('{"agent_profile_id":"profile"}')).toThrow('inline');
    expect(() => configureOpenHandsRequest('{"agent":{"mcp_config":{"concord":{}}}}')).toThrow(
      'static',
    );
  });

  it('keeps request contents out of parse errors', () => {
    expect(() => configureOpenHandsRequest('private-incomplete-input')).toThrow(
      /^Expected a JSON conversation request on stdin\.$/u,
    );
  });
});

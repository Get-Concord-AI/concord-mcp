import { z } from 'zod';

import { upsertBlock } from './block.js';
import { CONCORD_SERVER_INSTRUCTIONS } from './instructions.js';

// Only an inline SDK Agent has an explicit tool list we can extend without
// replacing the default tools of a stored profile or agent_settings.
const conversationRequest = z.looseObject({
  agent: z.looseObject({
    kind: z.literal('Agent').optional(),
    tools: z.array(z.looseObject({ name: z.string() })).optional(),
    mcp_config: z.record(z.string(), z.unknown()).optional(),
    agent_context: z.looseObject({ system_message_suffix: z.string().nullish() }).nullish(),
  }),
});

export function configureOpenHandsRequest(input: string): z.output<typeof conversationRequest> {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    // A JSON parser's error can quote a model credential from the input.
    throw new Error('Expected a JSON conversation request on stdin.');
  }
  const parsed = conversationRequest.safeParse(value);
  if (!parsed.success) {
    throw new Error('Expected a conversation request with an inline OpenHands Agent.');
  }
  const request = parsed.data;
  const agent = request.agent;
  if (Object.hasOwn(agent.mcp_config ?? {}, 'concord')) {
    throw new Error(
      'Remove the static agent.mcp_config.concord entry before using the conversation tool.',
    );
  }
  const tools = agent.tools ?? [];
  if (!tools.some((tool) => tool.name === 'concord')) tools.push({ name: 'concord' });
  const instructions = `${CONCORD_SERVER_INSTRUCTIONS}
In OpenHands, use kind "openhands" and omit agent_id when claiming work. Check your Concord inbox during turns. Peer messages wait for a poll and do not wake an idle conversation.`;
  agent.tools = tools;
  agent.agent_context = {
    ...agent.agent_context,
    system_message_suffix: upsertBlock(
      agent.agent_context?.system_message_suffix ?? '',
      instructions,
    ),
  };
  return request;
}

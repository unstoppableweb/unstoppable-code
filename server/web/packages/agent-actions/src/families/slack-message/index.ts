import {
  SLACK_MESSAGE_TEXT_MAX,
  SLACK_MESSAGE_THREAD_TS_PATTERN,
} from '@canopy/protocol/canopy-core';
import {
  agentActionError,
  agentActionFingerprint,
  agentActionIdempotencyKey,
  agentActionResult,
  missingScopeResponse,
  portErrorResponse,
} from '../../action-support';
import type { AgentActionCatalogEntry } from '../../catalog/types';
import type { AgentActionErrorCode, AgentActionResponse } from '../../response';
import {
  defineAgentActionFamily,
  type AgentActionCall,
  type AgentActionDispatchOutput,
  type AgentActionFamily,
  type AgentActionFamilyJsonSchema,
} from '../../surface/family';
import {
  SLACK_MESSAGE_ACTION_TYPES,
  slackMessageActionSchema,
  type AgentSlackMessageRequest,
  type SlackMessageAction,
  type SlackMessageOutcome,
  type SlackMessageRefusal,
} from './actions';

export {
  SLACK_MESSAGE_ACTION_TYPES,
  slackMessageActionSchema,
  type AgentSlackMessageRequest,
  type SlackMessageAction,
  type SlackMessageOutcome,
  type SlackMessageRefusal,
} from './actions';

export interface AgentSlackMessagePort<H> {
  send(
    request: AgentSlackMessageRequest,
    idempotencyKey: string,
    call: AgentActionCall<H>,
  ): Promise<SlackMessageOutcome>;
}

interface Refusal {
  readonly code: AgentActionErrorCode;
  readonly message: string;
  readonly retryable?: true;
}

const REFUSALS: Readonly<Record<SlackMessageRefusal, Refusal>> = {
  signedOut: {
    code: 'authentication_failed',
    message:
      'Nobody is signed in on this computer, so nothing was posted. Ask the person to sign in, then connect Slack in Settings → Connections.',
  },
  notLinked: {
    code: 'missing_capability',
    message:
      'This person has no Slack account connected, so nothing was posted. Ask them to connect Slack in Settings → Connections, then send it again.',
  },
  connectionPaused: {
    code: 'missing_capability',
    message:
      'This Slack connection is paused, so nothing was posted. Ask the person to resume it in Settings → Connections.',
  },
  connectionEnded: {
    code: 'missing_capability',
    message:
      "This Slack connection no longer works for this person, so nothing was posted. Ask them to reconnect Slack in Settings → Connections; if it's still refused, their organization may not allow it.",
  },
  workspaceRequired: {
    code: 'validation_failed',
    message:
      'This person has more than one Slack workspace connected, so nothing was posted. Ask them which one to post in (result.workspaces lists them), then send again with its id as workspace. Do not pick one yourself.',
  },
  workspaceUnknown: {
    code: 'invalid_target',
    message:
      'No connected Slack workspace has that name or id, so nothing was posted. result.workspaces lists the connected ones; ask the person which to use if it is unclear.',
  },
  workspaceElsewhere: {
    code: 'surface_unavailable',
    message:
      "This Slack workspace is served by another version of the service, so this app can't post there. Nothing was posted.",
  },
  notInstalled: {
    code: 'missing_capability',
    message:
      'The Slack app is not installed in that workspace any more, so nothing was posted. Someone who can install apps in that workspace needs to add it again.',
  },
  reinstallRequired: {
    code: 'missing_capability',
    message:
      'The Slack app is missing a permission in that workspace, so nothing was posted. Someone who can install apps in that workspace needs to install it again.',
  },
  channelUnavailable: {
    code: 'not_found',
    message:
      "That channel wasn't found, so nothing was posted. Check the name, or pass the channel id from a Slack link. A private channel works only when both the person and the Slack app are in it.",
  },
  appNotInChannel: {
    code: 'missing_capability',
    message:
      'The Slack app is not in that channel, so nothing was posted. Ask the person to add it to the channel in Slack (mention it there and choose to add it), then send again.',
  },
  channelArchived: {
    code: 'invalid_target',
    message: 'That channel is archived, so nothing was posted.',
  },
  directMessage: {
    code: 'invalid_target',
    message:
      'This action posts only in channels and channel threads, not in direct messages. Nothing was posted.',
  },
  threadNotFound: {
    code: 'not_found',
    message:
      "That thread wasn't found in the channel, so nothing was posted. threadTs is the timestamp of the thread's first message.",
  },
  postRefused: {
    code: 'execution_failed',
    message:
      'Slack refused the message, so nothing was posted. The channel may limit who can post, or the message may be too long.',
  },
  emptyText: {
    code: 'validation_failed',
    message: 'The message has no text to post, so nothing was posted.',
  },
  rateLimited: {
    code: 'quota_exceeded',
    message:
      'Too many Slack messages were sent for this person just now, so nothing was posted. Wait before sending more, and put several updates in one message.',
  },
  deliveryUnknown: {
    code: 'timeout',
    message:
      "Slack didn't confirm this message, so it may or may not be posted. Check the channel before sending it again.",
  },
  keyReused: {
    code: 'idempotency_conflict',
    message:
      'This tool call already sent a different Slack message. Use a new tool call for a new message.',
  },
  unavailable: {
    code: 'surface_unavailable',
    message:
      "Slack messages can't be sent right now. Nothing was posted. Try again shortly.",
    retryable: true,
  },
};

export function createSlackMessageActionFamily<H>(options: {
  port: AgentSlackMessagePort<H>;
}): AgentActionFamily<H> {
  return defineAgentActionFamily({
    id: 'slack-message',
    types: SLACK_MESSAGE_ACTION_TYPES,
    actionSchema: slackMessageActionSchema,
    supportedTypes: () => SLACK_MESSAGE_ACTION_TYPES,
    catalog: slackMessageActionCatalog,
    dispatchJsonSchema: slackMessageDispatchJsonSchema,
    dispatch: async (action, call): Promise<AgentActionDispatchOutput> => {
      if (!call.scope) return missingScopeResponse(call, action.type);
      const { type, ...request } = action;
      try {
        const outcome = await options.port.send(
          request,
          sendKey(action, call),
          call,
        );
        if (outcome.status === 'refused') return refusalResponse(call, outcome);
        return agentActionResult(call, type, { ...outcome });
      } catch (error) {
        return portErrorResponse(call, type, error);
      }
    },
  });
}

function refusalResponse(
  call: AgentActionCall<unknown>,
  outcome: Extract<SlackMessageOutcome, { status: 'refused' }>,
): AgentActionResponse {
  const refusal = REFUSALS[outcome.reason];
  return agentActionError(call, refusal.code, refusal.message, {
    ...(refusal.retryable ? { retryable: true } : {}),
    result: {
      reason: outcome.reason,
      ...(outcome.workspaces === undefined
        ? {}
        : { workspaces: outcome.workspaces.map((each) => ({ ...each })) }),
      ...(outcome.retryAfterMs === undefined
        ? {}
        : { retryAfterSeconds: Math.ceil(outcome.retryAfterMs / 1_000) }),
    },
  });
}

function sendKey<H>(
  action: SlackMessageAction,
  call: AgentActionCall<H>,
): string {
  const keyed = call.toolUseIdStable ? { ...call, turnKey: 'any-turn' } : call;
  const key = agentActionIdempotencyKey(action.type, keyed, action);
  return `agent-action:${action.type}:${agentActionFingerprint([key, action])}`;
}

export function slackMessageActionCatalog(): readonly AgentActionCatalogEntry[] {
  return [
    {
      type: 'slack.send_message',
      category: 'sharing',
      summary:
        "Post a message in a Slack channel or thread through the app's own Slack connection, under this agent's name instead of the person's.",
      fields: [
        {
          name: 'channel',
          type: 'string',
          required: true,
          description:
            'Channel name, with or without #, or its id such as C0123456789. Never a person or a direct message.',
        },
        {
          name: 'text',
          type: 'string',
          required: true,
          description: `The message in Markdown, at most ${SLACK_MESSAGE_TEXT_MAX} characters. <@U0123456789> mentions one person.`,
        },
        {
          name: 'threadTs',
          type: 'string',
          required: false,
          description:
            "Reply in a thread: the timestamp of its first message, such as 1735570000.123456. An earlier result's threadTs continues that thread.",
        },
        {
          name: 'workspace',
          type: 'string',
          required: false,
          description:
            'Slack workspace name or id. Needed only when the person has several connected.',
        },
      ],
      example: {
        type: 'slack.send_message',
        channel: 'release-notes',
        text: 'The nightly build passed.',
      },
      keywords: [
        'slack',
        'slack message',
        'send slack',
        'post to slack',
        'channel',
        'thread',
        'announce',
        'notify',
      ],
      notes: [
        "Prefer this over a personal Slack connector's send tool: it posts as \"<Person>'s <Bot> bot\" with the Bot's picture, or \"<Person>'s agent\" from any other chat. A connector posts as the person. Use the connector only when they ask to post as themselves, or for direct messages, which this action doesn't send.",
        'The person connects Slack themselves in Settings → Connections. The Slack app must be in the channel, and a private channel must also include the person.',
        'A Slack link .../archives/C0123456789/p1735570000123456 names channel C0123456789 and the message 1735570000.123456. If the link has thread_ts, use that as threadTs.',
        '@channel, @here, @everyone and group mentions are posted as plain text and notify nobody.',
        "It follows this chat's approvals, or the Bot's rules for sending messages. authorization_conflict means it was not approved and nothing was posted.",
        'When several workspaces are connected and none is named, it answers with result.workspaces: ask the person which to use.',
        'The timeout error means the message may have been posted. Check the channel before sending it again.',
        'In a chat that came from Slack, your reply is already posted in that thread. Do not send it again with this action.',
      ],
    },
  ];
}

export const slackMessageDispatchJsonSchema: AgentActionFamilyJsonSchema = {
  properties: {
    channel: {
      type: 'string',
      minLength: 1,
      maxLength: 120,
      description:
        'For slack.send_message, the channel name or id. Not a direct message.',
    },
    threadTs: {
      type: 'string',
      pattern: SLACK_MESSAGE_THREAD_TS_PATTERN.source,
      description:
        "For slack.send_message, the timestamp of the thread's first message.",
    },
    workspace: {
      type: 'string',
      minLength: 1,
      maxLength: 120,
      description:
        'For slack.send_message, the Slack workspace name or id when several are connected.',
    },
    text: {
      type: 'string',
      description: 'For slack.send_message, the message to post.',
    },
  },
  allOf: [
    {
      if: { properties: { type: { const: 'slack.send_message' } } },
      then: { required: ['channel', 'text'] },
    },
  ],
};

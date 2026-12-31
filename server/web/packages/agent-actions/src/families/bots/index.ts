import type { AgentProjectBotPort } from '../../port/project-bot-port';
import type { AgentActionHostCapabilities } from '../../surface/capabilities';
import {
  defineAgentActionFamily,
  type AgentActionFamily,
  type AgentActionFamilyJsonSchema,
} from '../../surface/family';
import {
  dispatchProjectBotAction,
  PROJECT_READ_JSON_PROPERTIES,
  requireFieldsFor,
} from '../projects';
import { PROJECT_DISCOVERY_ID_MAX } from '../projects/actions';
import {
  BOT_ACTION_TYPES,
  BOT_DECISION_TYPES,
  BOT_MONITOR_TYPES,
  botActionSchema,
  type BotAction,
} from './actions';

import {
  BOT_ACTION_CATALOG,
  BOT_DECISION_ACTION_CATALOG,
  BOT_REGISTRY_ACTION_CATALOG,
} from './catalog';

function isBotMonitorType(type: string): boolean {
  return BOT_MONITOR_TYPES.some((candidate) => candidate === type);
}

function isBotDecisionType(type: string): boolean {
  return BOT_DECISION_TYPES.some((candidate) => candidate === type);
}

function isBotTypeSupported(
  type: string,
  capabilities: AgentActionHostCapabilities,
): boolean {
  if (isBotDecisionType(type)) return capabilities.botDecisions === true;
  if (type === 'bots.propose' || isBotMonitorType(type))
    return capabilities.botsRegistry === true;
  return true;
}

export {
  APP_ADVISOR_BOT_ID,
  BOT_ACTION_TYPES,
  botActionSchema,
  type BotAction,
  type BotActionType,
} from './actions';
export { BOT_ACTION_CATALOG } from './catalog';

export const botDispatchJsonSchema: AgentActionFamilyJsonSchema = {
  properties: {
    botId: {
      type: 'string',
      minLength: 1,
      maxLength: PROJECT_DISCOVERY_ID_MAX,
      description:
        'Public bot ID from bots.list, such as app_advisor; never an internal project ID.',
    },
    ...PROJECT_READ_JSON_PROPERTIES,
    kind: {
      type: 'string',
      description:
        'bots.propose: create, update, instructions, undo_instructions, wake_check or browser_profile.',
    },
    draft: {
      type: 'object',
      description:
        'bots.propose create: name, brief (always include it: the first message the new Bot gets, its first job) plus optional description, glyph, pins, showInSidebar, pinnedToTop, instructions.',
    },
    edit: {
      type: 'object',
      description:
        'bots.propose instructions: { op: append, text }, { op: replace, find, replaceWith } or { op: remove, find }.',
    },
    changeId: {
      type: 'string',
      description:
        'bots.propose undo_instructions: the changeId a saved instructions change returned.',
    },
    expectedRevision: {
      type: 'integer',
      description:
        'bots.propose update: the revision from the Bot row bots.get or bots.list returned.',
    },
    patch: {
      type: 'object',
      description:
        'bots.propose update: name, description, glyph, showInSidebar, pinnedToTop, or pins { add, remove }.',
    },
    browserProfile: {
      type: 'object',
      description:
        'bots.propose browser_profile: { kind: own }, { kind: named, profileId }, { kind: new, displayName } or { kind: per_task }.',
    },
  },
  allOf: [
    requireFieldsFor(
      ['bots.get', 'bots.list_tasks', 'bots.list_task_chats'],
      ['botId'],
    ),
    requireFieldsFor(
      ['bots.send_message'],
      ['botId', 'taskId', 'chatId', 'text'],
    ),
    requireFieldsFor(['bots.create_task'], ['botId']),
    requireFieldsFor(['bots.propose'], ['kind']),
    requireFieldsFor(
      ['bots.monitor.start', 'bots.monitor.stop'],
      ['projectId', 'taskId'],
    ),
    requireFieldsFor(
      ['bots.create_task_chat'],
      ['botId', 'taskId', 'initialMessage'],
    ),
    requireFieldsFor(
      [
        'bots.get_last_user_message',
        'bots.get_last_agent_response',
        'bots.read_history',
      ],
      ['botId', 'taskId', 'chatId'],
    ),
  ],
};

const botRegistryDispatchJsonSchema: AgentActionFamilyJsonSchema = {
  ...botDispatchJsonSchema,
  properties: {
    ...botDispatchJsonSchema.properties,
    pinnedToProjectId: {
      type: 'string',
      minLength: 1,
      maxLength: PROJECT_DISCOVERY_ID_MAX,
      description: 'Filter bots to those pinned to this canonical project ID.',
    },
  },
};

const BOT_DECISION_JSON_PROPERTIES: AgentActionFamilyJsonSchema['properties'] =
  {
    expectedRevision: {
      type: 'integer',
      description:
        'bots.propose update: the revision from the Bot row bots.get or bots.list returned. bots.decision.update: optional, the decision revision you last read.',
    },
    patch: {
      type: 'object',
      description:
        'bots.propose update: name, description, glyph, showInSidebar, pinnedToTop, or pins { add, remove }. bots.decision.update: any decision fields to change.',
    },
    decision: {
      type: 'object',
      description:
        'bots.decision.open and replace: { title, summary, blocks, context, recommendation, questions: [{ id, prompt, options: [{ id, label, detail?, recommended? }] }], artifacts?, links? }.',
    },
    decisionId: {
      type: 'string',
      description:
        'bots.decision.update, withdraw and replace: the decisionId bots.decision.open or list returned.',
    },
    reason: {
      type: 'string',
      description:
        'bots.decision.withdraw: optional, why it is no longer needed.',
    },
    status: {
      type: 'string',
      enum: ['open', 'closed', 'all'],
      description: 'bots.decision.list: open (default), closed or all.',
    },
  };

function withBotDecisions(
  schema: AgentActionFamilyJsonSchema,
): AgentActionFamilyJsonSchema {
  return {
    ...schema,
    properties: { ...schema.properties, ...BOT_DECISION_JSON_PROPERTIES },
    allOf: [
      ...(schema.allOf ?? []),
      requireFieldsFor(['bots.decision.open'], ['decision']),
      requireFieldsFor(['bots.decision.update'], ['decisionId', 'patch']),
      requireFieldsFor(['bots.decision.withdraw'], ['decisionId']),
      requireFieldsFor(['bots.decision.replace'], ['decisionId', 'decision']),
    ],
  };
}

function botFamilyDispatchJsonSchema(
  capabilities: AgentActionHostCapabilities | undefined,
): AgentActionFamilyJsonSchema {
  const base =
    capabilities?.botsRegistry === true
      ? botRegistryDispatchJsonSchema
      : botDispatchJsonSchema;
  return capabilities?.botDecisions === true ? withBotDecisions(base) : base;
}

export function createBotActionFamily<H>(
  port: AgentProjectBotPort<H>,
): AgentActionFamily<H> {
  return defineAgentActionFamily<H, BotAction>({
    id: 'bots',
    types: BOT_ACTION_TYPES,
    targetFields: ['projectId'],
    catalog: (_brand, capabilities) => [
      ...(capabilities?.botsRegistry === true
        ? BOT_REGISTRY_ACTION_CATALOG
        : BOT_ACTION_CATALOG),
      ...(capabilities?.botDecisions === true
        ? BOT_DECISION_ACTION_CATALOG
        : []),
    ],
    supportedTypes: (capabilities) =>
      BOT_ACTION_TYPES.filter(
        (type) =>
          capabilities.actionTypes.includes(type) &&
          isBotTypeSupported(type, capabilities),
      ),
    actionSchema: botActionSchema,
    dispatchJsonSchema: botFamilyDispatchJsonSchema,
    dispatch: (action, call) => dispatchProjectBotAction(action, port, call),
  });
}

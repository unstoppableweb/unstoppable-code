import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const CODEX_SPEED_HOST_GRANT = 'core.agent.codexSpeed.host';
const contract = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [CODEX_SPEED_HOST_GRANT],
  error: inherentOperationErrorSchema(['core.agent.codexSpeed.unavailable']),
} as const;

// Only cache clocks cross the wire. The interactive runtime keeps its model
// arrays, account generation, proxy connection and revocation signal together.
const time = z.int().nonnegative().nullable();
const clock = z.strictObject({
  expiresAt: time,
  retryAt: time,
  pending: z.boolean(),
});
const read = z.strictObject({
  native: clock,
  proxy: clock.optional(),
  force: z.boolean(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
const action = z.enum(['reuse', 'join', 'refresh']);
const readResult = z.strictObject({ native: action, proxy: action.optional() });

// The host reduces the environment and thread config to flags before a
// request can be constructed. No model names, paths or account data.
const route = z.strictObject({
  cursor: z.boolean(),
  ollama: z.boolean(),
  codex: z.boolean(),
  gateway: z.enum(['ai-credits', 'org-gateway']).nullable(),
  unresolved: z.boolean(),
  proxy: z.boolean(),
  foreignEnvironment: z.boolean(),
  providerOverride: z.boolean(),
  mock: z.boolean(),
  daemonChat: z.boolean(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
const routeResult = z.strictObject({
  routeProfile: z.enum([
    'codex-native',
    'account-proxy',
    'ai-credits',
    'org-gateway',
    'cursor',
    'ollama',
    'foreign',
    'unknown',
  ]),
  persistentUnavailable: z.literal(true).optional(),
});

const consumer = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9:_-]*$/);
export const CODEX_SPEED_MAX_CONSUMERS = 64;
const consumers = z.array(consumer).max(CODEX_SPEED_MAX_CONSUMERS);
// The sender page owns the lifetime of this continuation. It disappears
// on navigation and survives daemon reconnection without orphaned timers.
const setActive = z.strictObject({
  previous: consumers,
  consumerId: consumer,
  active: z.boolean(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
const activeResult = z.strictObject({ consumers, refresh: z.boolean() });

export const CORE_CODEX_SPEED_QUERIES = defineCanopyQueryRegistry('core', {
  'core.agent.codexSpeed.read': defineCanopyQuery({
    ...contract,
    params: read,
    result: readResult,
  }),
  'core.agent.codexSpeed.readRoute': defineCanopyQuery({
    ...contract,
    params: route,
    result: routeResult,
  }),
});
export const CORE_CODEX_SPEED_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.agent.codexSpeed.setActive': defineCanopyInstruction({
      ...contract,
      params: setActive,
      result: activeResult,
    }),
  },
);

export type CodexSpeedRead = z.output<typeof read>;
export type CodexSpeedReadPlan = z.output<typeof readResult>;
export type CodexSpeedRouteObservation = z.output<typeof route>;
export type CodexSpeedRouteDecision = z.output<typeof routeResult>;
export type CodexSpeedConsumerChange = z.output<typeof setActive>;
export type CodexSpeedConsumerState = z.output<typeof activeResult>;

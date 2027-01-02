import { z } from 'zod';
import {
  AGENT_SECRET_NAME_PATTERN,
  AGENT_SECRET_VALUE_MAX_LENGTH,
} from '../../../agent-secrets/names';
import { boundedRecord } from '../../bounded-record';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const AGENT_SECRET_HOST_GRANT = 'core.agent.secretRequest.host' as const;
const common = {
  plane: 'core',
  domain: 'agent',
  version: 1,
  placement: 'core-only',
  idempotency: 'none',
  requiredGrants: [AGENT_SECRET_HOST_GRANT],
  error: inherentOperationErrorSchema(['core.agent.secretRequest.unavailable']),
} as const;

const name = z.string().regex(AGENT_SECRET_NAME_PATTERN);
const names = z
  .array(name)
  .max(10)
  .refine((items) => new Set(items).size === items.length);
export const agentSecretEnteredValuesSchema = boundedRecord(
  z.record(
    name,
    z
      .string()
      .min(1)
      .max(AGENT_SECRET_VALUE_MAX_LENGTH)
      .refine((value) => value.trim().length > 0)
      .meta({ writeOnly: true }),
  ),
  10,
  'Too many secret values.',
);
const scopeId = z.string().min(1).max(512);
const scope = z.strictObject({
  projectId: scopeId,
  worktreeId: scopeId,
  chatId: scopeId,
});
const binding = z.strictObject({ handle: z.uuid(), scope });
const receipt = z.strictObject({ handle: z.uuid() });
const empty = z.strictObject({});
const fields = z
  .array(z.strictObject({ name, required: z.boolean(), held: z.boolean() }))
  .min(1)
  .max(10)
  .refine(
    (items) => new Set(items.map((item) => item.name)).size === items.length,
  );
const skipped = z.strictObject({ name, state: z.literal('skipped') });
const provided = z.strictObject({
  name,
  state: z.literal('provided'),
  source: z.enum(['entered', 'chat']),
});
const outcome = z.strictObject({
  action: z.literal('provide'),
  secrets: z
    .array(z.discriminatedUnion('state', [skipped, provided]))
    .min(1)
    .max(10),
});
const delivery = binding.extend({ ticket: z.uuid() });

export const AGENT_SECRET_GUARD_ENTRIES_MAX = 16_384;

export const CORE_AGENT_SECRET_GUARD_SCHEDULES_REVISION = 2;

const guardPath = z.string().min(1).max(32_768);
const guardSnapshot = z.strictObject({
  epoch: z.uuid(),
  revision: z.number().int().min(0),
  readable: z.boolean(),
  values: z
    .array(
      z.strictObject({
        name,
        value: z
          .string()
          .min(1)
          .max(AGENT_SECRET_VALUE_MAX_LENGTH)
          .meta({ writeOnly: true }),
      }),
    )
    .max(AGENT_SECRET_GUARD_ENTRIES_MAX),
  blocked: z
    .array(
      z.strictObject({
        projectId: scopeId,
        worktreeId: scopeId,
        path: guardPath.optional(),
      }),
    )
    .max(AGENT_SECRET_GUARD_ENTRIES_MAX),
  codex: z
    .strictObject({
      scope,
      launchId: z.uuid(),
      indices: z
        .array(
          z
            .number()
            .int()
            .min(0)
            .max(AGENT_SECRET_GUARD_ENTRIES_MAX - 1),
        )
        .min(1)
        .max(AGENT_SECRET_GUARD_ENTRIES_MAX),
    })
    .optional(),
  files: z.array(guardPath).max(AGENT_SECRET_GUARD_ENTRIES_MAX),
});
export type AgentSecretGuardSnapshot = z.output<typeof guardSnapshot>;

export const CORE_AGENT_SECRET_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.secretRequest.open': defineCanopyInstruction({
      ...common,
      params: z.strictObject({ scope, fields, sessionOnly: z.boolean() }),
      result: receipt,
    }),
    'core.agent.secretRequest.submit': defineCanopyInstruction({
      ...common,
      params: binding.extend({ entered: names, useHeld: names, held: names }),
      result: z.strictObject({ ticket: z.uuid() }),
    }),
    'core.agent.secretRequest.take': defineCanopyInstruction({
      ...common,
      params: delivery,
      result: z.strictObject({ sessionOnly: z.boolean() }),
    }),
    'core.agent.secretRequest.commit': defineCanopyInstruction({
      ...common,
      params: delivery,
      result: outcome,
    }),
    'core.agent.secretRequest.decline': defineCanopyInstruction({
      ...common,
      params: binding,
      result: z.strictObject({
        action: z.literal('decline'),
        secrets: z.array(skipped).min(1).max(10),
      }),
    }),
    'core.agent.secretRequest.close': defineCanopyInstruction({
      ...common,
      params: binding,
      result: empty,
    }),
    'core.agent.managedSecrets.attach': defineCanopyInstruction({
      ...common,
      params: z.strictObject({ scope }),
      result: receipt,
    }),
    'core.agent.managedSecrets.restart': defineCanopyInstruction({
      ...common,
      params: binding,
      result: z.strictObject({ restart: z.literal(true) }),
    }),
    'core.agent.secretGuard.sync': defineCanopyInstruction({
      ...common,
      params: guardSnapshot,
      result: empty,
    }),
  });

export const CORE_AGENT_SECRET_OPERATIONS: readonly string[] = Object.keys(
  CORE_AGENT_SECRET_INSTRUCTION_DEFINITIONS,
);

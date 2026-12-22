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
/**
 * Entered values as the desktop's storage adapter accepts them. They never
 * cross the wire: `submit` carries only their names (`entered`), and the
 * values stay in the opening desktop process until native storage holds them.
 */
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
// The host keeps this capability private. A form sees only its local question ID.
// Neither a renderer nor a tool supplies the caller or the lease.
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
    // Single-use storage clearance. This result never reaches the form or agent.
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
  });

export const CORE_AGENT_SECRET_OPERATIONS: readonly string[] = Object.keys(
  CORE_AGENT_SECRET_INSTRUCTION_DEFINITIONS,
);

import { z } from 'zod';
import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CORE_CATALOG_PLUGIN_WRITE_GRANTS } from './plugin-write-operations';

import {
  CodexPluginCommandSchema,
  CodexPluginOutcomeSchema,
} from './codex-install';
export type { CodexPluginCommand, CodexPluginOutcome } from './codex-install';

export const PLUGIN_MUTATION_WAIT_MS = 10 * 60_000;
export const PLUGIN_MUTATION_HOLD_MS = 60_000;

export const PLUGIN_MUTATION_TICKET_LOST = {
  kind: 'unavailable',
  code: 'core.catalog.plugin.mutation.ticketLost',
  message:
    "Couldn't start the plugin change because the session ended. Try again.",
  retry: { kind: 'after_refresh', resource: 'core.catalog.plugin.mutation' },
} as const;

const admission = z.strictObject({
  action: z.enum(['acquire', 'renew', 'release']),
  ticket: z.uuid(),
  codexHost: z.literal(true).optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
const params = z.union([
  admission,
  admission.extend({
    action: z.literal('codex'),
    command: CodexPluginCommandSchema,
  }),
]);
const result = z.strictObject({
  held: z.boolean(),
  codexHost: z.literal(true).optional(),
  outcome: CodexPluginOutcomeSchema.optional(),
});
export type PluginMutationResult = z.output<typeof result>;
export type PluginMutationRequest = z.output<typeof params>;

export const CORE_CATALOG_PLUGIN_MUTATION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.plugin.mutation': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 2,
      placement: 'core-only',
      requiredGrants: [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      idempotency: 'inherent',
      params,
      result,
      error: inherentOperationErrorSchema([
        'core.catalog.plugin.mutation.daemonUnreachable',
        'core.catalog.plugin.mutation.dataRootMismatch',
        'core.catalog.plugin.mutation.waitTimeout',
        'core.catalog.plugin.mutation.waiterCap',
        PLUGIN_MUTATION_TICKET_LOST.code,
        'core.catalog.plugin.mutation.duplicateTicket',
      ]),
    }),
  });

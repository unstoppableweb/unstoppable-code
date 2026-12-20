import { z } from 'zod';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CanopyErrorKindSchema } from '../../errors';
import {
  SkillHostReplySchema,
  SkillHostRequestSchema,
} from './skill-host-payloads';

export * from './skill-host-payloads';

// Reserved for the launching desktop's proven main peer. No principal
// receives this grant and neither registry is composed in PR3a.
const host = {
  plane: 'core',
  domain: 'catalog',
  // v2 (CAN-9911): adds the `approvePackagePublish` callback.
  version: 2,
  placement: 'core-only',
  requiredGrants: ['core.catalog.skillHost.peer'],
  error: z.strictObject({
    kind: CanopyErrorKindSchema,
    message: z.literal('Skill host unavailable'),
    code: z.literal('core.catalog.skillHost.unavailable').optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  }),
} as const;
const deadlineAt = z.iso.datetime({ offset: true }).max(64).optional();
const _meta = z.strictObject({ deadlineAt }).optional();

export const CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.skillHost.requests': defineCanopyStream({
      ...host,
      idempotency: 'inherent',
      params: z.strictObject({ cursor: z.null().optional(), _meta }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: z.null(),
      }),
      item: SkillHostRequestSchema,
      end: CanopyStreamEndSchema.extend({ error: host.error.nullable() }),
    }),
  });
export const CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skillHost.respond': defineCanopyInstruction({
      ...host,
      idempotency: 'none',
      params: z.strictObject({ reply: SkillHostReplySchema, _meta }),
      result: z.strictObject({}),
    }),
  });

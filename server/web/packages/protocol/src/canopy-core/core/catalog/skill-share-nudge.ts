import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

// Skill share nudges (CAN-9911): core-daemon solely owns the use counts
// (`<data>/skill-usage.json`) and the per-chat pending nudges.

/** Only the launching desktop's proven peer holds it. */
export const CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS = {
  host: 'core.catalog.skillShareNudge.host',
} as const;
// `unconfigured`: no gate from main yet (the daemon restarted).
const ERROR_CODES = [
  'core.catalog.skillShareNudge.failed',
  'core.catalog.skillShareNudge.unconfigured',
] as const;
export const CORE_CATALOG_SKILL_SHARE_NUDGE_MAX_PENDING = 1024;

const IdSchema = z.string().min(1).max(256);
const NameSchema = z
  .string()
  .max(4096)
  .refine((value) => value.trim().length > 0);
const OriginSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});
const TargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('skill'),
    sourceId: NameSchema,
    name: NameSchema,
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    marketplaceId: NameSchema,
    pluginName: NameSchema,
  }),
]);
/** Main's id for the asking window; a shown nudge stays that window's. */
const WindowIdSchema = z
  .int()
  .min(0)
  .max(2 ** 31 - 1);
/** One agent session's id, so another session's clear never drops it. */
const SessionIdSchema = z.string().min(1).max(128);
const EmptyResultSchema = z.strictObject({});

/** Every chat with a pending nudge: on open, then after each change. */
const EventSchema = z.strictObject({
  pendingOrigins: z
    .array(OriginSchema)
    .max(CORE_CATALOG_SKILL_SHARE_NUDGE_MAX_PENDING),
  changed: OriginSchema.nullable(),
});
export type CatalogSkillShareNudgeEvent = z.output<typeof EventSchema>;

const errorSchema = inherentOperationErrorSchema(ERROR_CODES);

const common = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS.host],
  error: errorSchema,
} as const;

export const CORE_CATALOG_SKILL_SHARE_NUDGE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.skillShareNudge.getPending': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        origin: OriginSchema,
        windowId: WindowIdSchema,
      }),
      result: z.strictObject({
        pending: z
          .strictObject({
            id: IdSchema,
            target: TargetSchema,
            state: z.enum(['pending', 'shown']),
          })
          .nullable(),
      }),
    }),
  });

// Counts and one-time resolutions are never replayed after a lost reply.
export const CORE_CATALOG_SKILL_SHARE_NUDGE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skillShareNudge.resolve': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        origin: OriginSchema,
        windowId: WindowIdSchema,
        pendingId: IdSchema,
        target: TargetSchema,
        resolution: z.enum(['shown', 'dismissed', 'shared', 'ineligible']),
      }),
      result: z.strictObject({ resolved: z.boolean() }),
    }),
    'core.catalog.skillShareNudge.recordUse': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: z.strictObject({
        origin: OriginSchema,
        target: TargetSchema,
        sessionId: SessionIdSchema,
      }),
      result: EmptyResultSchema,
    }),
    'core.catalog.skillShareNudge.clear': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        origin: OriginSchema,
        sessionId: SessionIdSchema,
      }),
      result: EmptyResultSchema,
    }),
    'core.catalog.skillShareNudge.configure': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      // `reset` drops every pending nudge once per main start: its sessions are gone.
      params: z.strictObject({ allowed: z.boolean(), reset: z.boolean() }),
      result: EmptyResultSchema,
    }),
  });

export const CORE_CATALOG_SKILL_SHARE_NUDGE_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.skillShareNudge.events': defineCanopyStream({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: EventSchema,
      end: CanopyStreamEndSchema.extend({ error: errorSchema.nullable() }),
    }),
  });

export const CORE_CATALOG_SKILL_SHARE_NUDGE_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_SKILL_SHARE_NUDGE_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_SHARE_NUDGE_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_SHARE_NUDGE_STREAM_DEFINITIONS),
];

// Moved from @canopy/desktop-shared/lib/skill-share-nudge (CAN-9911), which
// re-exports them for the renderer and Electron main.
/** Installed identity, not display text. Renaming/reinstalling/recreating it can change its lifetime count. */
export type SkillShareTarget =
  | { kind: 'skill'; sourceId: string; name: string }
  | { kind: 'plugin'; marketplaceId: string; pluginName: string };

export const SKILL_SHARE_NUDGE_USE_THRESHOLD = 3;

export type SkillShareNudgeResolution =
  | 'shown'
  | 'dismissed'
  | 'shared'
  | 'ineligible';
export interface SkillShareNudgeOrigin {
  projectId: string;
  worktreeId: string;
  chatId: string;
}
export interface PendingSkillShareNudge {
  id: string;
  target: SkillShareTarget;
  state: 'pending' | 'shown';
}
export interface ResolveSkillShareNudgeRequest extends SkillShareNudgeOrigin {
  pendingId: string;
  target: SkillShareTarget;
  resolution: SkillShareNudgeResolution;
}

export function shareTargetKey(target: SkillShareTarget): string {
  return target.kind === 'skill'
    ? JSON.stringify(['skill', target.sourceId, target.name])
    : JSON.stringify(['plugin', target.marketplaceId, target.pluginName]);
}

export function isShareTarget(value: unknown): value is SkillShareTarget {
  if (!value || typeof value !== 'object') return false;
  const nonempty = (field: unknown): field is string =>
    typeof field === 'string' &&
    field.trim().length > 0 &&
    field.length <= 4096;
  return (
    'kind' in value &&
    ((value.kind === 'skill' &&
      'sourceId' in value &&
      'name' in value &&
      nonempty(value.sourceId) &&
      nonempty(value.name)) ||
      (value.kind === 'plugin' &&
        'marketplaceId' in value &&
        'pluginName' in value &&
        nonempty(value.marketplaceId) &&
        nonempty(value.pluginName)))
  );
}

export function isShareTargetKey(key: string): boolean {
  try {
    const fields: unknown = JSON.parse(key);
    if (!Array.isArray(fields) || fields.length !== 3) return false;
    const kind: unknown = fields[0];
    const source: unknown = fields[1];
    const name: unknown = fields[2];
    const target: unknown =
      kind === 'skill'
        ? { kind, sourceId: source, name }
        : { kind, marketplaceId: source, pluginName: name };
    return isShareTarget(target) && shareTargetKey(target) === key;
  } catch {
    return false;
  }
}

export function isSkillShareNudgeResolution(
  value: unknown,
): value is SkillShareNudgeResolution {
  return (
    value === 'shown' ||
    value === 'dismissed' ||
    value === 'shared' ||
    value === 'ineligible'
  );
}

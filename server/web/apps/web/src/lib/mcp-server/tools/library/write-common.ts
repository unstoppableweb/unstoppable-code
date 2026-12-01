import { z } from 'zod';
import {
  organizationOwnerFilter,
  resolveOrganizationTarget,
} from '../../organization-target';
import { safeDisplayName } from '../../display-name';
import { toolError, type ToolError } from '../../tool-errors';
import type {
  ResolvedConfirmationTarget,
  ServerAuthorizedToolContext,
} from '../../types';
import { SkillParseError } from '@/lib/skills/skill-parser';
import { AgentParseError } from '@/lib/agents/agent-parser';
import { PipelineParseError } from '@/lib/pipelines/pipeline-parser';
import {
  CollectionParseError,
  isStoredCustomSkillItem,
  parseSharedCollection,
} from '@/lib/collections/collection-parser';
import { prisma } from '@/lib/prisma';
import { LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE } from '@/lib/shared-resources/library-create-receipt';
import { AutomationParseError } from '@/lib/automations/automation-parser';
import {
  CHAT_FORM_AUTOMATION_RETIRED_CODE,
  CHAT_FORM_AUTOMATION_RETIRED_TOOL_MESSAGE,
} from '@/lib/automations/chat-form-guard';
import { SHARED_SKILL_SECRET_DETECTED_CODE } from '@canopy/protocol/skills';
import { idempotencyKeySchema, organizationIdSchema } from '../org/common';
import type { ResolvedOrganization } from '../org/common';
import { readOrganizationTeam } from '../org/team-write-common';
import { libraryKindSchema, type LibraryKind } from './common';
import type { LibraryItemDetail } from './read-adapter';

export const LIBRARY_PACKAGE_WRITE_PRECONDITION_MESSAGE =
  "This library item has supporting files, which this tool can't keep. Update it where its files can be edited.";

/** Explicit owner choice; no organization or share scope is accepted in content. */
export const libraryOwnerTargetSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('user') }),
  z.strictObject({
    type: z.literal('organization'),
    organizationId: organizationIdSchema,
  }),
  z.strictObject({
    type: z.literal('team'),
    organizationId: organizationIdSchema,
    teamId: organizationIdSchema,
  }),
]);

export type LibraryOwnerTarget = z.infer<typeof libraryOwnerTargetSchema>;

/** The typed content fields surfaced by the two Library write tools. */
export const libraryWriteContentFields = {
  rawSkill: z.string().max(1_048_576).optional(),
  agentJson: z
    .string()
    .max(1_048_576)
    .describe('JSON-encoded Agent definition document.')
    .optional(),
  rawPipeline: z.string().max(1_048_576).optional(),
  name: z.string().max(1_048_576).optional(),
  refJson: z
    .string()
    .max(1_048_576)
    .describe('JSON-encoded portable plugin reference.')
    .optional(),
  description: z.string().max(1_048_576).nullable().optional(),
  rawCollection: z.string().max(1_048_576).optional(),
  automationJson: z
    .string()
    .max(1_048_576)
    .describe('JSON-encoded automation definition document.')
    .optional(),
};

export const libraryWriteContentFieldsSchema = z.strictObject(
  libraryWriteContentFields,
);
export type LibraryWriteContentFields = z.infer<
  typeof libraryWriteContentFieldsSchema
>;

export type LibraryServiceContent =
  | { kind: 'skill'; rawSkill: string }
  | { kind: 'agent'; agent: Record<string, unknown> }
  | { kind: 'pipeline'; rawPipeline: string }
  | {
      kind: 'plugin';
      name: string;
      ref: Record<string, unknown>;
      description?: string | null;
    }
  | { kind: 'collection'; rawCollection: string }
  | { kind: 'automation'; automation: Record<string, unknown> };

const CONTENT_FIELDS: readonly (keyof LibraryWriteContentFields)[] = [
  'rawSkill',
  'agentJson',
  'rawPipeline',
  'name',
  'refJson',
  'description',
  'rawCollection',
  'automationJson',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Select exactly the content fields supported by a kind. The selected shape is
 * rebuilt before it reaches a service, so content cannot smuggle owner fields.
 */
export function parseLibraryServiceContent(
  kind: LibraryKind,
  fields: LibraryWriteContentFields,
): LibraryServiceContent | null {
  const present = CONTENT_FIELDS.filter((field) => fields[field] !== undefined);
  const isOnly = (...allowed: (keyof LibraryWriteContentFields)[]) =>
    present.every((field) => allowed.includes(field)) &&
    allowed
      .filter((field) => field !== 'description')
      .every((field) => present.includes(field));

  switch (kind) {
    case 'skill':
      return isOnly('rawSkill') && typeof fields.rawSkill === 'string'
        ? { kind, rawSkill: fields.rawSkill }
        : null;
    case 'agent': {
      if (!isOnly('agentJson') || fields.agentJson === undefined) return null;
      const agent = parseJsonRecord(fields.agentJson);
      return agent === null ? null : { kind, agent };
    }
    case 'pipeline':
      return isOnly('rawPipeline') && typeof fields.rawPipeline === 'string'
        ? { kind, rawPipeline: fields.rawPipeline }
        : null;
    case 'plugin':
      if (
        !isOnly('name', 'refJson', 'description') ||
        typeof fields.name !== 'string' ||
        fields.refJson === undefined
      ) {
        return null;
      }
      const ref = parseJsonRecord(fields.refJson);
      return ref === null
        ? null
        : {
            kind,
            name: fields.name,
            ref,
            ...(fields.description === undefined
              ? {}
              : { description: fields.description }),
          };
    case 'collection':
      return isOnly('rawCollection') && typeof fields.rawCollection === 'string'
        ? { kind, rawCollection: fields.rawCollection }
        : null;
    case 'automation': {
      if (!isOnly('automationJson') || fields.automationJson === undefined) {
        return null;
      }
      const automation = parseJsonRecord(fields.automationJson);
      return automation === null ? null : { kind, automation };
    }
  }
}

export type LibraryServiceOwner =
  | { shareScope: 'private' }
  | { shareScope: 'organization'; organizationId: string }
  | { shareScope: 'team'; organizationId: string; teamId: string };

type OwnerResolution =
  | {
      ok: true;
      owner: LibraryServiceOwner;
      resolvedTargets: ResolvedConfirmationTarget[];
    }
  | { ok: false; error: ToolError };

function notFound(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('not_found', 'The library item was not found.'),
  };
}

function organizationPolicyFailure(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'internal_error',
      'The library owner could not be authorized.',
    ),
  };
}

function organizationTarget(organization: {
  externalId: string;
  name: string;
}): ResolvedConfirmationTarget {
  const displayName = safeDisplayName(organization.name);
  return {
    resourceKind: 'organization',
    displayName: displayName.length > 0 ? displayName : 'this organization',
  };
}

function teamTarget(name: string): ResolvedConfirmationTarget {
  const displayName = safeDisplayName(name);
  return {
    resourceKind: 'team',
    displayName: displayName.length > 0 ? displayName : 'this team',
  };
}

async function resolveOrganizationForLibraryWrite(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  options: {
    access?: 'write' | 'destructive';
  } = {},
): Promise<
  | { ok: true; organization: ResolvedOrganization }
  | { ok: false; error: ToolError }
> {
  try {
    const resolved = await resolveOrganizationTarget(context, organizationId, {
      access: options.access ?? 'write',
      minRole: null,
    });
    if (!resolved.ok) return resolved;
    if (resolved.organization.personal) return notFound();
    return { ok: true, organization: resolved.organization };
  } catch {
    return organizationPolicyFailure();
  }
}

/** Resolve a create target through live connection organization policy. */
export async function resolveLibraryCreateOwner(
  context: ServerAuthorizedToolContext,
  owner: LibraryOwnerTarget,
): Promise<OwnerResolution> {
  if (owner.type === 'user') {
    return {
      ok: true,
      owner: { shareScope: 'private' },
      resolvedTargets: [],
    };
  }

  const resolved = await resolveOrganizationForLibraryWrite(
    context,
    owner.organizationId,
  );
  if (!resolved.ok) return resolved;

  if (owner.type === 'organization') {
    return {
      ok: true,
      owner: {
        shareScope: 'organization',
        organizationId: resolved.organization.externalId,
      },
      resolvedTargets: [organizationTarget(resolved.organization)],
    };
  }

  const team = await readOrganizationTeam(resolved.organization, owner.teamId);
  if (!team.ok) return team;
  return {
    ok: true,
    owner: {
      shareScope: 'team',
      organizationId: resolved.organization.externalId,
      teamId: team.team.teamId,
    },
    resolvedTargets: [
      organizationTarget(resolved.organization),
      teamTarget(team.team.name),
    ],
  };
}

/** Resolve live connection policy for an existing organization-owned item. */
export async function resolveLibraryExistingOwner(
  context: ServerAuthorizedToolContext,
  owner: LibraryItemDetail['owner'],
  options: {
    access?: 'write' | 'destructive';
  } = {},
): Promise<OwnerResolution> {
  if (owner.type === 'user') {
    return {
      ok: true,
      owner: { shareScope: 'private' },
      resolvedTargets: [],
    };
  }
  if (owner.organizationId === null) return notFound();

  const resolved = await resolveOrganizationForLibraryWrite(
    context,
    owner.organizationId,
    options,
  );
  if (!resolved.ok) return resolved;

  if (owner.type === 'organization') {
    if (owner.id !== resolved.organization.externalId) return notFound();
    return {
      ok: true,
      owner: {
        shareScope: 'organization',
        organizationId: resolved.organization.externalId,
      },
      resolvedTargets: [organizationTarget(resolved.organization)],
    };
  }

  const team = await readOrganizationTeam(resolved.organization, owner.id);
  if (!team.ok) return team;
  return {
    ok: true,
    owner: {
      shareScope: 'team',
      organizationId: resolved.organization.externalId,
      teamId: team.team.teamId,
    },
    resolvedTargets: [
      organizationTarget(resolved.organization),
      teamTarget(team.team.name),
    ],
  };
}

/** Build the safe owner fields expected by existing service request parsers. */
export function libraryCreateRequestBody(
  content: LibraryServiceContent,
  owner: LibraryServiceOwner,
): string {
  switch (content.kind) {
    case 'skill':
      return JSON.stringify({ ...owner, rawSkill: content.rawSkill });
    case 'agent':
      return JSON.stringify({ ...owner, agent: content.agent });
    case 'pipeline':
      return JSON.stringify({ ...owner, rawPipeline: content.rawPipeline });
    case 'plugin':
      return JSON.stringify({ ...owner, ...pluginFields(content) });
    case 'collection':
      return JSON.stringify({ ...owner, rawCollection: content.rawCollection });
    case 'automation':
      return JSON.stringify({ ...owner, automation: content.automation });
  }
}

/** Updates replace content only; every service keeps the stored owner. */
export function libraryUpdateRequestBody(
  content: LibraryServiceContent,
): string {
  switch (content.kind) {
    case 'skill':
      return JSON.stringify({ rawSkill: content.rawSkill });
    case 'agent':
      return JSON.stringify({ agent: content.agent });
    case 'pipeline':
      return JSON.stringify({ rawPipeline: content.rawPipeline });
    case 'plugin':
      return JSON.stringify(pluginFields(content));
    case 'collection':
      return JSON.stringify({ rawCollection: content.rawCollection });
    case 'automation':
      return JSON.stringify({ automation: content.automation });
  }
}

function pluginFields(
  content: Extract<LibraryServiceContent, { kind: 'plugin' }>,
): {
  name: string;
  ref: Record<string, unknown>;
  description?: string | null;
} {
  return {
    name: content.name,
    ref: content.ref,
    ...(content.description === undefined
      ? {}
      : { description: content.description }),
  };
}

export function libraryKindResource(kind: LibraryKind): string {
  switch (kind) {
    case 'skill':
      return 'library_skill';
    case 'agent':
      return 'library_agent';
    case 'pipeline':
      return 'library_pipeline';
    case 'plugin':
      return 'library_plugin';
    case 'collection':
      return 'library_collection';
    case 'automation':
      return 'library_automation';
  }
}

/**
 * Checks the current record directly by external ID, without applying the
 * caller's read policy. Reconciliation uses this to distinguish a deleted row
 * from an existing row that a policy-filtered library read would hide.
 */
export async function libraryItemExists(
  kind: LibraryKind,
  externalId: string,
): Promise<boolean> {
  switch (kind) {
    case 'skill':
      return (
        (await prisma.customSkill.findUnique({
          where: { externalId },
          select: { id: true },
        })) !== null
      );
    case 'agent':
      return (
        (await prisma.customAgent.findUnique({
          where: { externalId },
          select: { id: true },
        })) !== null
      );
    case 'pipeline':
      return (
        (await prisma.pipeline.findUnique({
          where: { externalId },
          select: { id: true },
        })) !== null
      );
    case 'plugin':
      return (
        (await prisma.sharedPlugin.findUnique({
          where: { externalId },
          select: { id: true },
        })) !== null
      );
    case 'collection':
      return (
        (await prisma.skillCollection.findUnique({
          where: { externalId },
          select: { id: true },
        })) !== null
      );
    case 'automation':
      return (
        (await prisma.automation.findUnique({
          where: { externalId },
          select: { id: true },
        })) !== null
      );
  }
}

export async function libraryItemHasPackage(
  kind: LibraryKind,
  externalId: string,
): Promise<boolean> {
  switch (kind) {
    case 'skill': {
      const item = await prisma.customSkill.findUnique({
        where: { externalId },
        select: { packageLink: { select: { packageId: true } } },
      });
      return item !== null && item.packageLink !== null;
    }
    case 'agent': {
      const item = await prisma.customAgent.findUnique({
        where: { externalId },
        select: { packageLink: { select: { packageId: true } } },
      });
      return item !== null && item.packageLink !== null;
    }
    case 'pipeline': {
      const item = await prisma.pipeline.findUnique({
        where: { externalId },
        select: { packageLink: { select: { packageId: true } } },
      });
      return item !== null && item.packageLink !== null;
    }
    case 'plugin':
      return false;
    case 'collection': {
      const item = await prisma.skillCollection.findUnique({
        where: { externalId },
        select: { packageLink: { select: { packageId: true } } },
      });
      return item !== null && item.packageLink !== null;
    }
    case 'automation': {
      const item = await prisma.automation.findUnique({
        where: { externalId },
        select: { packageLink: { select: { packageId: true } } },
      });
      return item !== null && item.packageLink !== null;
    }
  }
}

/**
 * A share refused because a custom skill looks like it holds a secret
 * (CAN-7226): the service's own message plus the skill, file and rule, never
 * the matched text.
 */
export function sharedSkillSecretRefusal(error: object): ToolError | null {
  if (!('status' in error) || error.status !== 422) return null;
  if (!('body' in error) || !isRecord(error.body)) return null;
  const body = error.body;
  if (body.code !== SHARED_SKILL_SECRET_DETECTED_CODE) return null;
  const skillName = typeof body.skillName === 'string' ? body.skillName : '';
  const file = typeof body.file === 'string' ? body.file : '';
  const rule = typeof body.rule === 'string' ? body.rule : '';
  const message =
    typeof body.error === 'string'
      ? body.error
      : 'A custom skill looks like it contains a secret.';
  return toolError('invalid_argument', message, {
    details: {
      code: SHARED_SKILL_SECRET_DETECTED_CODE,
      skill_name: skillName,
      file,
      rule,
    },
  });
}

export function libraryWriteError(error: unknown): ToolError {
  if (
    error instanceof SkillParseError ||
    error instanceof AgentParseError ||
    error instanceof PipelineParseError ||
    error instanceof CollectionParseError ||
    error instanceof AutomationParseError ||
    error instanceof SyntaxError
  ) {
    return toolError(
      'invalid_argument',
      'The library item content is invalid.',
    );
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof error.status === 'number'
  ) {
    const secret = sharedSkillSecretRefusal(error);
    if (secret !== null) return secret;
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The library item content is invalid.',
      );
    }
    if (error.status === 403) {
      return toolError('role_required', 'You cannot change this library item.');
    }
    if (error.status === 404)
      return toolError('not_found', 'The library item was not found.');
    if (error.status === 409) {
      if (
        'message' in error &&
        error.message === LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE
      ) {
        return toolError(
          'failed_precondition',
          LIBRARY_PACKAGE_WRITE_PRECONDITION_MESSAGE,
        );
      }
      // The chat-form guard (CAN-6455): retrying can't help, the content
      // must change.
      if (
        'body' in error &&
        isRecord(error.body) &&
        error.body.code === CHAT_FORM_AUTOMATION_RETIRED_CODE
      ) {
        return toolError(
          'failed_precondition',
          CHAT_FORM_AUTOMATION_RETIRED_TOOL_MESSAGE,
        );
      }
      return toolError(
        'conflict',
        'The library item changed before this call completed.',
      );
    }
  }
  return toolError('internal_error', 'The library item could not be changed.');
}

/** Maps dependency conflicts without returning service or database details. */
export function libraryRemoveError(error: unknown): ToolError {
  if (isRecord(error) && (error.status === 409 || error.code === 'P2003')) {
    return toolError(
      'failed_precondition',
      'This library item cannot be removed while other items use it.',
    );
  }
  return libraryWriteError(error);
}

export function libraryItemTarget(name: string): ResolvedConfirmationTarget {
  const displayName = safeDisplayName(name);
  return {
    resourceKind: 'library_item',
    displayName: displayName.length > 0 ? displayName : 'this library item',
  };
}

export function libraryItemName(
  kind: LibraryKind,
  fields: LibraryWriteContentFields,
): string {
  if (kind === 'plugin') return fields.name ?? kind;
  if (kind === 'agent') {
    const agent =
      fields.agentJson === undefined ? null : parseJsonRecord(fields.agentJson);
    const name = agent?.name;
    return typeof name === 'string' ? name : kind;
  }
  if (kind === 'automation') {
    const automation =
      fields.automationJson === undefined
        ? null
        : parseJsonRecord(fields.automationJson);
    const name = automation?.name;
    return typeof name === 'string' ? name : kind;
  }

  const raw =
    kind === 'skill'
      ? fields.rawSkill
      : kind === 'pipeline'
        ? fields.rawPipeline
        : kind === 'collection'
          ? fields.rawCollection
          : undefined;
  if (raw !== undefined) {
    const match = /^\s*(?:---\s*\n)?name:\s*['"]?([^\r\n'"]+)/m.exec(raw);
    if (match?.[1] !== undefined) return match[1].trim();
  }
  return kind;
}

export { idempotencyKeySchema, libraryKindSchema };

/**
 * A collection copies the name and hash of each stored custom skill it
 * references, and the service checks those skills against the person's
 * memberships only. Each referenced skill's owner organization must also be
 * open to this connection, or the reference is reported as not found.
 */
export async function collectionSkillReferenceError(
  context: ServerAuthorizedToolContext,
  rawCollection: string,
): Promise<ToolError | null> {
  let skillIds: string[];
  try {
    skillIds = parseSharedCollection(rawCollection)
      .document.items.filter(isStoredCustomSkillItem)
      .map((item) => item.skillId);
  } catch {
    // The service reports the parse error with its own message.
    return null;
  }
  if (skillIds.length === 0) return null;
  const skills = await prisma.customSkill.findMany({
    where: { externalId: { in: skillIds } },
    select: {
      externalId: true,
      ownerOrganization: { select: { externalId: true } },
      ownerOrganizationTeam: {
        select: { organization: { select: { externalId: true } } },
      },
    },
  });
  const ownerOrganization = organizationOwnerFilter(context, 'read');
  for (const skill of skills) {
    const organizationId =
      skill.ownerOrganization?.externalId ??
      skill.ownerOrganizationTeam?.organization.externalId;
    if (
      organizationId !== undefined &&
      (await ownerOrganization(organizationId)) === null
    ) {
      return toolError(
        'invalid_argument',
        `Custom skill not found: ${skill.externalId}`,
      );
    }
  }
  return null;
}

import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
} from '../../definitions';
import { CanopyJsonValueSchema } from '../../errors';
import {
  CanopyEventNameSchema,
  CanopyOperationNameSchema,
  CanopyStreamNameSchema,
} from '../../names';
import { inherentOperationErrorSchema } from '../shared';

const id = z.string().min(1).max(512);
const json = CanopyJsonValueSchema;
const protocolVersions = z.array(z.number().int().min(1)).min(1);
const extensionMap = z.object({}).catchall(json);

export const CANOPY_RUNTIME_PROFILES = [
  'core',
  'worker',
  'core+worker',
] as const;

export const CANOPY_AGENT_CUSTODY_MODES = [
  'desktop',
  'daemon',
  'shared',
] as const;
export type CanopyAgentCustodyMode =
  (typeof CANOPY_AGENT_CUSTODY_MODES)[number];
export type CanopyAgentCustodySide = Exclude<CanopyAgentCustodyMode, 'shared'>;

export const CoreRuntimeDescriptorSchema = z
  .object({
    runtimeId: id,
    hostId: id,
    authorityId: z.string().nullable(),
    profile: z.enum(CANOPY_RUNTIME_PROFILES),
    daemonEpoch: id,
    protocolVersions,
    state: z.enum(['starting', 'ready', 'degraded', 'stopping']),
    agentCustody: z.string().optional(),
  })
  .catchall(json);
export type CoreRuntimeDescriptor = z.output<
  typeof CoreRuntimeDescriptorSchema
>;

export const CANOPY_ALLOWLIST_MAX_NAMES = 8192;

function effectiveAllowlist(
  nameSchema: z.ZodType<string>,
): z.ZodType<string[]> {
  return z
    .array(
      z
        .string()
        .max(256)
        .regex(/^(core|worker)(\.[a-z][A-Za-z0-9]*){2,}$/)
        .refine((name) => nameSchema.safeParse(name).success),
    )
    .max(CANOPY_ALLOWLIST_MAX_NAMES)
    .refine((names) => new Set(names).size === names.length, 'Duplicate name')
    .meta({ uniqueItems: true });
}

export const CORE_RUNTIME_INITIALIZE_MAX_PROTOCOL_VERSIONS = 32;
export const CORE_RUNTIME_INITIALIZE_MAX_CAPABILITIES = 256;

export const CoreRuntimeInitializeParamsSchema = z.strictObject({
  client: z
    .object({
      name: z.string(),
      version: z.string(),
      protocolVersions: protocolVersions.max(
        CORE_RUNTIME_INITIALIZE_MAX_PROTOCOL_VERSIONS,
      ),
      capabilities: z
        .array(z.string())
        .max(CORE_RUNTIME_INITIALIZE_MAX_CAPABILITIES),
    })
    .catchall(json),
});

export const CoreRuntimeInitializeResultSchema = z
  .object({
    runtime: CoreRuntimeDescriptorSchema.extend({
      buildVersion: z.string().min(1).max(512),
    }),
    selectedProtocolVersion: z.number().int().min(1),
    capabilities: z
      .object({
        operations: effectiveAllowlist(CanopyOperationNameSchema),
        events: effectiveAllowlist(CanopyEventNameSchema),
        streams: effectiveAllowlist(CanopyStreamNameSchema),
      })
      .catchall(json),
    limits: extensionMap,
    authentication: z
      .object({ required: z.boolean(), methods: z.array(extensionMap) })
      .catchall(json),
  })
  .catchall(json);
export type CoreRuntimeInitializeResult = z.output<
  typeof CoreRuntimeInitializeResultSchema
>;

export const CoreRuntimeHealthGetParamsSchema = z.strictObject({});
export const CoreRuntimeHealthGetResultSchema = z
  .object({
    runtime: CoreRuntimeDescriptorSchema,
    checks: z.array(
      z
        .object({
          name: z.string(),
          status: z.enum(['pass', 'warn', 'fail']),
          message: z.string().nullable(),
        })
        .catchall(json),
    ),
  })
  .catchall(json);

export const CoreRuntimeManifestGetParamsSchema = z.strictObject({
  includeUnavailable: z.boolean().optional(),
});
export const CoreRuntimeManifestOperationSchema = z
  .object({
    name: z.string(),
    kind: z.enum(['query', 'instruction', 'stream']),
    version: z.number().int().min(1),
    placement: z.enum(['core-only', 'worker-only', 'target-selectable']),
    requiredGrants: z.array(z.string()),
    available: z.boolean(),
    details: z.array(z.string()).optional(),
  })
  .catchall(json);
export type CoreRuntimeManifestOperation = z.output<
  typeof CoreRuntimeManifestOperationSchema
>;
export const CoreRuntimeManifestGetResultSchema = z
  .object({
    runtime: CoreRuntimeDescriptorSchema,
    operations: z.array(CoreRuntimeManifestOperationSchema),
    generatedAt: z.iso.datetime({ offset: true }),
  })
  .catchall(json);
export type CoreRuntimeManifestGetResult = z.output<
  typeof CoreRuntimeManifestGetResultSchema
>;

export const CoreRuntimeEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const CoreRuntimeEventsOpenResultSchema = z
  .object({
    subscriptionId: id,
    acceptedCursor: CanopyStreamCursorSchema.nullable(),
  })
  .catchall(json);
export const CoreRuntimeEventsItemSchema = z
  .object({
    event: z.enum(['ready', 'degraded', 'worker_changed', 'stopping']),
    runtime: CoreRuntimeDescriptorSchema,
    details: extensionMap,
  })
  .catchall(json);

export const CoreRuntimeErrorSchema = inherentOperationErrorSchema([
  'core.runtime.invalidState',
  'core.runtime.revisionConflict',
  'core.runtime.notFound',
]);
export const CoreRuntimeHealthErrorSchema = inherentOperationErrorSchema([
  'core.runtime.health.invalidState',
  'core.runtime.health.revisionConflict',
  'core.runtime.health.notFound',
]);
export const CoreRuntimeManifestErrorSchema = inherentOperationErrorSchema([
  'core.runtime.manifest.invalidState',
  'core.runtime.manifest.revisionConflict',
  'core.runtime.manifest.notFound',
]);
export const CoreRuntimeEventsErrorSchema = inherentOperationErrorSchema([
  'core.runtime.invalidState',
  'core.runtime.revisionConflict',
  'core.runtime.notFound',
  'core.runtime.snapshotRequired',
]);
export const CoreRuntimeEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CoreRuntimeEventsErrorSchema.nullable(),
});

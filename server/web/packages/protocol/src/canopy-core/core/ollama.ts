import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import { CanopyErrorPayloadSchema } from '../errors';
import { inherentOperationErrorSchema } from './shared';

export const CORE_OLLAMA_GRANT = 'core.ollama.server' as const;

export const CORE_OLLAMA_ERROR_CODES = [
  'core.ollama.serverUnavailable',
  'core.ollama.portNotReserved',
  'core.ollama.failed',
] as const;
export const CORE_OLLAMA_MODEL_IN_USE_CODE = 'core.ollama.modelInUse' as const;
export type CoreOllamaErrorCode =
  | (typeof CORE_OLLAMA_ERROR_CODES)[number]
  | typeof CORE_OLLAMA_MODEL_IN_USE_CODE;

const PORT = z.number().int().min(1).max(65_535);
const SHORT = z.string().max(4_096);
const MODEL_NAME = z.string().min(1).max(1_024);
const PATH = z.string().max(32_768);

const ENVIRONMENT_VALUE = z
  .string()
  .max(32_767)
  .regex(/^[^\0\r\n]*$/);

export const CoreOllamaDiscoverySchema = z.strictObject({
  searchPath: ENVIRONMENT_VALUE,
  executable: ENVIRONMENT_VALUE.nullable(),
  binaryPath: ENVIRONMENT_VALUE.nullable(),
});
export type CoreOllamaDiscovery = z.output<typeof CoreOllamaDiscoverySchema>;

export const CoreOllamaConnectionModeSchema = z.enum(['managed', 'manual']);

export const CoreOllamaServerStatusSchema = z.enum([
  'stopped',
  'starting',
  'running-managed',
  'running-external',
  'error',
]);

export const CoreOllamaInstallationSourceSchema = z.enum([
  'persisted',
  'environment',
  'auto-detected',
  'browse',
  'installed',
  'not-found',
]);

export const CoreOllamaInstallationStatusSchema = z.strictObject({
  platform: z.string().min(1).max(64),
  ready: z.boolean(),
  path: PATH.nullable(),
  version: SHORT.nullable(),
  source: CoreOllamaInstallationSourceSchema,
  checkedAt: z.string().max(64),
  automaticInstallSupported: z.boolean(),
  error: z.string().optional(),
});

const ShowMessageSchema = z.strictObject({
  role: z.string(),
  content: z.string(),
  thinking: z.string().optional(),
  toolName: z.string().optional(),
});

export const CoreOllamaModelEntrySchema = z.strictObject({
  id: z.string(),
  rawModelId: z.string(),
  label: z.string(),
  sizeBytes: z.number().optional(),
  modifiedAt: z.string().optional(),
  digest: z.string().optional(),
  expiresAt: z.string().optional(),
  sizeVramBytes: z.number().optional(),
  details: z
    .strictObject({
      parentModel: z.string().optional(),
      format: z.string().optional(),
      family: z.string().optional(),
      families: z.array(z.string()).optional(),
      parameterSize: z.string().optional(),
      quantizationLevel: z.string().optional(),
    })
    .optional(),
  show: z
    .strictObject({
      capabilities: z.array(z.string()).optional(),
      license: z.string().optional(),
      parameters: z.string().optional(),
      template: z.string().optional(),
      system: z.string().optional(),
      messages: z.array(ShowMessageSchema).optional(),
      modelInfoJson: z.string().optional(),
      projectorInfoJson: z.string().optional(),
      rawJson: z.string().optional(),
    })
    .optional(),
});
export type CoreOllamaModelEntry = z.output<typeof CoreOllamaModelEntrySchema>;

export const CoreOllamaStateSchema = z.strictObject({
  port: PORT,
  status: CoreOllamaServerStatusSchema,
  models: z.array(CoreOllamaModelEntrySchema),
  mode: CoreOllamaConnectionModeSchema,
  installation: CoreOllamaInstallationStatusSchema,
  serverVersion: z.string().optional(),
  refreshedAt: z.string().optional(),
  error: z.string().optional(),
});
export type CoreOllamaState = z.output<typeof CoreOllamaStateSchema>;

export const CoreOllamaSnapshotSchema = z.strictObject({
  state: CoreOllamaStateSchema,
  installedModels: z.array(CoreOllamaModelEntrySchema).nullable(),
  managedProcesses: z
    .array(
      z.strictObject({
        pid: z.number().int().positive(),
        port: PORT,
      }),
    )
    .max(16)
    .optional(),
});
export type CoreOllamaSnapshot = z.output<typeof CoreOllamaSnapshotSchema>;

export type CoreOllamaInstallationStatus = z.output<
  typeof CoreOllamaInstallationStatusSchema
>;

export const CoreOllamaPullProgressSchema = z.strictObject({
  model: z.string(),
  status: z.string(),
  completed: z.number().optional(),
  total: z.number().optional(),
  digest: z.string().optional(),
  done: z.boolean(),
  error: z.string().optional(),
});

export type CoreOllamaPullProgress = z.output<
  typeof CoreOllamaPullProgressSchema
>;

export const CoreOllamaInstallProgressSchema = z.strictObject({
  phase: z.enum([
    'starting',
    'downloading',
    'verifying',
    'installing',
    'detecting',
    'success',
    'failure',
  ]),
  message: z.string(),
  downloadedBytes: z.number().optional(),
  totalBytes: z.number().optional(),
  path: z.string().optional(),
  version: z.string().optional(),
  error: z.string().optional(),
});

export type CoreOllamaInstallProgress = z.output<
  typeof CoreOllamaInstallProgressSchema
>;

export const CoreOllamaConnectionTestResultSchema = z.strictObject({
  ok: z.boolean(),
  host: z.literal('127.0.0.1'),
  port: PORT,
  checkedAt: z.string(),
  latencyMs: z.number(),
  version: z.string().optional(),
  installedModelIds: z.array(z.string()).optional(),
  error: z.string().optional(),
});

export type CoreOllamaConnectionTestResult = z.output<
  typeof CoreOllamaConnectionTestResultSchema
>;

export const CoreOllamaEnsureReasonSchema = z.enum([
  'chat',
  'helper',
  'pipeline',
  'settings-refresh',
  'pull',
  'delete',
]);

const ConnectionMethodSchema = z.enum(['local']);
export const CoreOllamaEventsItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('status'),
    snapshot: CoreOllamaSnapshotSchema,
  }),
  z.strictObject({
    kind: z.literal('pullProgress'),
    progress: CoreOllamaPullProgressSchema,
  }),
  z.strictObject({
    kind: z.literal('installProgress'),
    progress: CoreOllamaInstallProgressSchema,
  }),
  z.strictObject({ kind: z.literal('modelRegistryUpdated') }),
  z.strictObject({
    kind: z.literal('connectionObserved'),
    connectionMethod: ConnectionMethodSchema,
    fingerprint: z.string().max(512).nullable(),
    via: z.enum(['read', 'in_app']),
    baselineOnly: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('connectionFailed'),
    connectionMethod: ConnectionMethodSchema,
    failureReason: z.enum([
      'timeout',
      'cancelled',
      'network',
      'authentication',
      'runtime_unavailable',
      'storage',
      'other',
    ]),
  }),
  z.strictObject({
    kind: z.literal('managedProcess'),
    port: PORT,
    pid: z.number().int().positive().nullable(),
    running: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('providerModelsChanged'),
    removedModel: MODEL_NAME.optional(),
  }),
]);
export type CoreOllamaEventsItem = z.output<typeof CoreOllamaEventsItemSchema>;

const ollamaError = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_OLLAMA_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});
const ollamaRemoveError = ollamaError.extend({
  code: z
    .enum([...CORE_OLLAMA_ERROR_CODES, CORE_OLLAMA_MODEL_IN_USE_CODE])
    .optional(),
});

export const CORE_OLLAMA_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.ollama.state.get': defineCanopyQuery({
    plane: 'core',
    domain: 'ollama',
    version: 1,
    placement: 'core-only',
    requiredGrants: [CORE_OLLAMA_GRANT],
    idempotency: 'inherent',
    params: z.strictObject({
      discovery: CoreOllamaDiscoverySchema.optional(),
      _meta: CanopyQueryRequestMetadataSchema.optional(),
    }),
    result: CoreOllamaSnapshotSchema,
    error: inherentOperationErrorSchema(['core.ollama.failed']),
  }),
  'core.ollama.connection.test': defineCanopyQuery({
    plane: 'core',
    domain: 'ollama',
    version: 1,
    placement: 'core-only',
    requiredGrants: [CORE_OLLAMA_GRANT],
    idempotency: 'inherent',
    params: z.strictObject({
      port: PORT.optional(),
      background: z.boolean(),
      includeInstalledModels: z.boolean(),
      _meta: CanopyQueryRequestMetadataSchema.optional(),
    }),
    result: CoreOllamaConnectionTestResultSchema,
    error: inherentOperationErrorSchema(['core.ollama.failed']),
  }),
});

export const CORE_OLLAMA_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.ollama.models.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        allowStart: z.boolean(),
        reservedPort: PORT.nullable(),
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    'core.ollama.model.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        model: MODEL_NAME,
        reservedPort: PORT.nullable(),
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    'core.ollama.model.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        model: MODEL_NAME,
        reservedPort: PORT.nullable(),
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaRemoveError,
    }),
    'core.ollama.configuration.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        mode: CoreOllamaConnectionModeSchema,
        port: PORT,
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    'core.ollama.executablePath.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        path: PATH.min(1),
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    'core.ollama.installation.detect': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        force: z.boolean(),
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    'core.ollama.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    'core.ollama.server.prepare': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        ensureRunning: CoreOllamaEnsureReasonSchema.nullable(),
        api: z.enum(['anthropic', 'responses']).nullable(),
        installedModel: MODEL_NAME.nullable(),
        reservedPort: PORT.nullable(),
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    'core.ollama.environment.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    'core.ollama.shutdown': defineCanopyInstruction({
      plane: 'core',
      domain: 'ollama',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        reason: z.literal('app-quit'),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({}),
      error: ollamaError,
    }),
  });

export const CoreOllamaEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const CoreOllamaEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
const ollamaStreamError = inherentOperationErrorSchema(['core.ollama.failed']);
export const CoreOllamaEventsEndSchema = CanopyStreamEndSchema.extend({
  error: ollamaStreamError.nullable(),
});

export const CORE_OLLAMA_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.ollama.events': defineCanopyStream({
      plane: 'core',
      domain: 'ollama',
      version: 2,
      placement: 'core-only',
      requiredGrants: [CORE_OLLAMA_GRANT],
      idempotency: 'inherent',
      params: CoreOllamaEventsParamsSchema,
      openResult: CoreOllamaEventsOpenResultSchema,
      item: CoreOllamaEventsItemSchema,
      end: CoreOllamaEventsEndSchema,
      error: ollamaStreamError,
    }),
  },
);

export const CORE_OLLAMA_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_OLLAMA_QUERY_DEFINITIONS),
  ...Object.keys(CORE_OLLAMA_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_OLLAMA_STREAM_DEFINITIONS),
];

export type CoreOllamaQueryName = keyof typeof CORE_OLLAMA_QUERY_DEFINITIONS;
export type CoreOllamaInstructionName =
  keyof typeof CORE_OLLAMA_INSTRUCTION_DEFINITIONS;
export type CoreOllamaQueryParams<K extends CoreOllamaQueryName> = z.output<
  (typeof CORE_OLLAMA_QUERY_DEFINITIONS)[K]['params']
>;
export type CoreOllamaQueryResult<K extends CoreOllamaQueryName> = z.output<
  (typeof CORE_OLLAMA_QUERY_DEFINITIONS)[K]['result']
>;
export type CoreOllamaInstructionParams<K extends CoreOllamaInstructionName> =
  z.input<(typeof CORE_OLLAMA_INSTRUCTION_DEFINITIONS)[K]['params']>;
export type CoreOllamaInstructionResult<K extends CoreOllamaInstructionName> =
  z.output<(typeof CORE_OLLAMA_INSTRUCTION_DEFINITIONS)[K]['result']>;

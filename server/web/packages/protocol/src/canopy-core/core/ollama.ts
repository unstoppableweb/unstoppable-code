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

// ---------------------------------------------------------------------------
// The local Ollama server on the core (CAN-9909 P1).
//
// The core daemon is the one writer of the managed `ollama serve` process,
// its port and the per-port model cache (`<data>/ollama-model-cache.json`).
// It writes the three Ollama preferences (connection mode, port, executable
// path) through its own preferences document. Electron main keeps the
// open-file dialog, the window broadcasts and the build's Ollama gate, and
// reads the state through these operations and the `core.ollama.events`
// stream. The daemon decides an install and a model delete (CAN-9905) and
// announces `providerModelsChanged`; main ends its own Ollama sessions on it.
// Nothing here calls back into main.
//
// Operations that may start `ollama serve` or search the login `PATH` take
// main's child environment in `_execution` (CAN-5496): the server starts with
// the environment main's in-process server started with. The daemon never
// keeps it past the call.
// ---------------------------------------------------------------------------

/** Only Electron main's own session holds this; windows and other peers never do. */
export const CORE_OLLAMA_GRANT = 'core.ollama.server' as const;

/** Every refusal code the Ollama operations use. */
export const CORE_OLLAMA_ERROR_CODES = [
  // The server could not be reached or started; main rethrows its
  // `OllamaServerUnavailableError` with the same message.
  'core.ollama.serverUnavailable',
  // A start-capable call arrived without main's reservation of the exact
  // managed port (CAN-7679); nothing started. Main reads the state, reserves
  // the port it names and sends the call once more.
  'core.ollama.portNotReserved',
  // Any other failure the in-process service raised; the message is the
  // service's own user-facing copy.
  'core.ollama.failed',
] as const;
/**
 * `core.ollama.model.remove` only (CAN-9905): saved settings still use the
 * model; `details.blockedByPreferences` names each use. Nothing was deleted.
 */
export const CORE_OLLAMA_MODEL_IN_USE_CODE = 'core.ollama.modelInUse' as const;
export type CoreOllamaErrorCode =
  | (typeof CORE_OLLAMA_ERROR_CODES)[number]
  | typeof CORE_OLLAMA_MODEL_IN_USE_CODE;

const PORT = z.number().int().min(1).max(65_535);
const SHORT = z.string().max(4_096);
const MODEL_NAME = z.string().min(1).max(1_024);
const PATH = z.string().max(32_768);

/** An environment value: bounded (Windows' 32,767 cap), no NUL or line breaks. */
const ENVIRONMENT_VALUE = z
  .string()
  .max(32_767)
  .regex(/^[^\0\r\n]*$/);

/**
 * Where Electron main's own process would look for the Ollama executable
 * (CAN-9909 P1 Run 6): its login-shell `PATH` and its own `OLLAMA_EXECUTABLE`
 * and `<BRAND>_OLLAMA_BINARY_PATH`, read per call from main's process, never
 * from saved user environment settings. The daemon searches these after its
 * own environment; only Electron main's proven peer can send them.
 */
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

/**
 * The state plus the installed-model read main's billing readiness and
 * Ollama-only default use: `null` until the service has initialized.
 */
export const CoreOllamaSnapshotSchema = z.strictObject({
  state: CoreOllamaStateSchema,
  installedModels: z.array(CoreOllamaModelEntrySchema).nullable(),
  /**
   * Optional and additive: every managed `ollama serve` the core started
   * whose exit it has not seen, with its loopback port. Main reconciles its
   * Remote Control deny registry (CAN-7679) from these when it reads the
   * state, so `managedProcess` facts missed while `core.ollama.events` was
   * detached neither leave a live server unguarded nor keep a dead one held.
   */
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

/** Why a caller asks the core to start the managed server. */
export const CoreOllamaEnsureReasonSchema = z.enum([
  'chat',
  'helper',
  'pipeline',
  'settings-refresh',
  'pull',
  'delete',
]);

/**
 * Provider-connection analytics the service observed, which main feeds to its
 * own provider-connection events. The fingerprint is an opaque digest of the
 * server's setup; it never leaves main's memory.
 */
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
  // The managed server's loopback port and process, which main's Remote
  // Control deny registry holds while the server runs (CAN-7679).
  z.strictObject({
    kind: z.literal('managedProcess'),
    port: PORT,
    pid: z.number().int().positive().nullable(),
    running: z.boolean(),
  }),
  // The models Ollama sessions may run changed (CAN-9905): main ends the
  // sessions on `removedModel` (sent before the delete), or every Ollama
  // session when it is absent (an install moved the executable).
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
  // Initializes the service on first use (preferences, model cache,
  // installation detection); never starts the server.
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
  // A read-only probe of 127.0.0.1:<port>; never changes the state.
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

// Every write is idempotency `none`: a lost reply is never replayed, and the
// next `state.get` or status event shows whether it landed.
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
        // The managed port Electron main reserved in its Remote Control deny
        // registry before sending (CAN-7679); the daemon starts a managed
        // server only on exactly this port, and refuses with nothing started
        // when it is null or another port.
        reservedPort: PORT.nullable(),
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    // Pulls a model; progress arrives as `pullProgress` events.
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
    // The path main's open-file dialog returned; the core resolves it (a
    // macOS .app, Windows' ollama.exe) and announces providerModelsChanged
    // when it is now the installation (CAN-9909).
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
    // Downloads and installs Ollama (macOS, Windows); progress arrives as
    // `installProgress` events.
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
    // A launch's precondition: optionally starts the managed server, checks
    // the server's API for the harness and that the model is installed.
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
        // The managed port Electron main reserved in its Remote Control deny
        // registry before sending (CAN-7679); the daemon starts a managed
        // server only on exactly this port, and refuses with nothing started
        // when it is null or another port.
        reservedPort: PORT.nullable(),
        discovery: CoreOllamaDiscoverySchema.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreOllamaStateSchema,
      error: ollamaError,
    }),
    // The user's environment changed: detect again and stop a managed server
    // so the next start takes the new environment.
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
    // App quit stops the managed server, as main's in-process service did.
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
    // Live only: status, progress, analytics and managed-process changes from
    // the time the stream opened. A reattach reads `state.get` again.
    'core.ollama.events': defineCanopyStream({
      plane: 'core',
      domain: 'ollama',
      // 2: the `providerModelsChanged` item (CAN-9905).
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

/** Every operation the daemon serves for Ollama. */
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

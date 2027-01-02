import { z } from 'zod';
import { boundedRecord } from '../bounded-record';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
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
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyRetryDirectiveSchema,
} from '../errors';

const ID = z.string().min(1).max(512);
const STORED_TERMINAL_ID = z.string();

export const WORKER_TERMINAL_GRANTS = {
  read: 'worker.terminal.read',
  write: 'worker.terminal.write',
} as const;

export const WORKER_TERMINAL_STATES = [
  'starting',
  'running',
  'exited',
  'killed',
  'released',
] as const;

export type WorkerTerminalState = (typeof WORKER_TERMINAL_STATES)[number];

export const WORKER_TERMINAL_PROFILE_IDS = [
  'default',
  'zsh',
  'bash',
  'cmd',
  'powershell',
  'git-bash',
] as const;

export const WORKER_TERMINAL_ERROR_CODES = [
  'worker.terminal.invalidState',
  'worker.terminal.revisionConflict',
  'worker.terminal.notFound',
] as const;

export type WorkerTerminalErrorCode =
  (typeof WORKER_TERMINAL_ERROR_CODES)[number];

const PROFILE_ID = z.enum(WORKER_TERMINAL_PROFILE_IDS).nullable();
const INITIAL_COMMAND = z.string().min(1).max(4000).nullable();

export const WORKER_TERMINAL_RECORD_SCHEMA_REVISION = 2;

export const WORKER_TERMINAL_RECORD_APPLY_SCHEMA_REVISION = 2;

export const WORKER_TERMINAL_RECORD_PRESENTATION_SCHEMA_REVISION = 3;

export const WORKER_TERMINAL_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'worker.terminal.create': WORKER_TERMINAL_RECORD_SCHEMA_REVISION,
  'worker.terminal.restore': WORKER_TERMINAL_RECORD_SCHEMA_REVISION,
  'worker.terminal.kill': WORKER_TERMINAL_RECORD_SCHEMA_REVISION,
  'worker.terminal.release': WORKER_TERMINAL_RECORD_SCHEMA_REVISION,
  'worker.terminal.record.apply':
    WORKER_TERMINAL_RECORD_PRESENTATION_SCHEMA_REVISION,
};

export function fitsWorkerTerminalId(terminalId: string): boolean {
  return ID.safeParse(terminalId).success;
}

const REVISION = z.literal(WORKER_TERMINAL_RECORD_SCHEMA_REVISION).optional();

export const WorkerTerminalExitSignalSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,63}$/);

export const WORKER_TERMINAL_RECORD_LEGACY_LAYOUTS = [
  'workspaces',
  'app-workspaces',
] as const;

export type WorkerTerminalRecordLegacyLayout =
  (typeof WORKER_TERMINAL_RECORD_LEGACY_LAYOUTS)[number];

export const WorkerTerminalRecordClientSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  legacyLayout: z.enum(WORKER_TERMINAL_RECORD_LEGACY_LAYOUTS),
  lifetimeId: z.string().min(1).max(512).optional(),
  incarnation: z.string().min(1).max(512).nullable(),
  generation: z.number().int().min(1).optional(),
});

export type WorkerTerminalRecordClient = z.output<
  typeof WorkerTerminalRecordClientSchema
>;

const TERMINAL_KINDS = [
  'shell',
  'script',
  'claude-code',
  'claude-worker',
] as const;
const HOST_PATH = z.string().min(1).max(4096);

export const WORKER_TERMINAL_RECORD_COMMAND_MAX_CHARS = 64 * 1024;

export const WorkerTerminalRecordSessionSchema = z.strictObject({
  id: ID,
  projectId: ID,
  worktreeId: ID,
  shell: HOST_PATH,
  shellBasename: z.string().max(4096),
  cwd: HOST_PATH,
  createdAt: z.number().finite(),
  running: z.boolean().optional(),
  processName: z.string().max(4096).nullable().optional(),
  initialCommand: z
    .string()
    .max(WORKER_TERMINAL_RECORD_COMMAND_MAX_CHARS)
    .optional(),
  kind: z.enum(TERMINAL_KINDS).optional(),
  focusOnSpawn: z.boolean().optional(),
  title: z.string().max(WORKER_TERMINAL_RECORD_COMMAND_MAX_CHARS).optional(),
  chatId: ID.optional(),
  sessionKey: ID.optional(),
});

export const WorkerTerminalRecordStoredSessionSchema = z.object({
  id: STORED_TERMINAL_ID,
  projectId: z.string(),
  worktreeId: z.string(),
  shell: z.string(),
  shellBasename: z.string(),
  cwd: z.string(),
  createdAt: z.number().finite(),
  running: z.boolean().optional(),
  processName: z.string().nullable().optional(),
  initialCommand: z.string().optional(),
  kind: z.enum(TERMINAL_KINDS).optional(),
  focusOnSpawn: z.boolean().optional(),
  title: z.string().optional(),
  chatId: z.string().optional(),
  sessionKey: z.string().optional(),
});

export type WorkerTerminalRecordStoredSession = z.output<
  typeof WorkerTerminalRecordStoredSessionSchema
>;

export type WorkerTerminalRecordSession = z.output<
  typeof WorkerTerminalRecordSessionSchema
>;

export const WorkerTerminalRecordAttributionSchema =
  WorkerTerminalRecordSessionSchema.omit({
    id: true,
    projectId: true,
    worktreeId: true,
    running: true,
    processName: true,
  });

export type WorkerTerminalRecordAttribution = z.output<
  typeof WorkerTerminalRecordAttributionSchema
>;

const TerminalFields = {
  terminalId: ID,
  scope: CanopyWorkspaceScopeSchema,
  state: z.enum(WORKER_TERMINAL_STATES),
  cwdRootId: ID,
  cwdRelativePath: z.string(),
  cols: z.number().int().min(1),
  rows: z.number().int().min(1),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  outputOffset: z.number().int().min(0),
};

export const WorkerTerminalSchema = z
  .object(TerminalFields)
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminal = z.output<typeof WorkerTerminalSchema>;

export const WORKER_TERMINAL_MAX_ARGS = 4096;
export const WORKER_TERMINAL_RECORD_MAX_TERMINALS = 4096;

export const WorkerTerminalCreateParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  cwdRootId: ID.optional(),
  cwdRelativePath: z.string(),
  shell: z.string().nullable().optional(),
  args: z.array(z.string()).max(WORKER_TERMINAL_MAX_ARGS).optional(),
  env: z.object({}).catchall(CanopyJsonValueSchema).optional(),
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
  kind: z.enum(['interactive', 'auth', 'managed', 'preset']),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
  profileId: PROFILE_ID.optional(),
  initialCommand: INITIAL_COMMAND.optional(),
  wake: z.boolean().optional(),
  revision: REVISION,
  client: WorkerTerminalRecordClientSchema.optional(),
  session: WorkerTerminalRecordAttributionSchema.optional(),
});

export type WorkerTerminalCreateParams = z.output<
  typeof WorkerTerminalCreateParamsSchema
>;

function namesRootUnlessWaking(params: {
  readonly cwdRootId?: string;
  readonly wake?: boolean;
}): boolean {
  return params.wake === true || params.cwdRootId !== undefined;
}

const ROOT_UNLESS_WAKING = {
  path: ['cwdRootId'],
  message: 'A create names its root unless it wakes',
};

const ROOT_UNLESS_WAKING_SCHEMA = {
  if: {
    not: { properties: { wake: { const: true } }, required: ['wake'] },
  },
  then: { required: ['cwdRootId'] },
};

export const WorkerTerminalCreateResultSchema = z
  .object({
    ...TerminalFields,
    profileId: PROFILE_ID,
    initialCommand: INITIAL_COMMAND,
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalCreateResult = z.output<
  typeof WorkerTerminalCreateResultSchema
>;

const TerminalTarget = {
  scope: CanopyWorkspaceScopeSchema.optional(),
  terminalId: ID,
};

export const WorkerTerminalGetParamsSchema = z.strictObject({
  ...TerminalTarget,
});

export type WorkerTerminalGetParams = z.output<
  typeof WorkerTerminalGetParamsSchema
>;

export const WorkerTerminalListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  states: z.array(z.enum(WORKER_TERMINAL_STATES)).max(32).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  pageSize: z.number().int().min(1).max(500).default(100),
});

export type WorkerTerminalListParams = z.output<
  typeof WorkerTerminalListParamsSchema
>;

export const WorkerTerminalListResultSchema = z
  .object({
    items: z.array(WorkerTerminalSchema),
    nextCursor: z.string().max(2048).nullable(),
    revision: z.number().int().min(0),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalListResult = z.output<
  typeof WorkerTerminalListResultSchema
>;

export const WorkerTerminalKillParamsSchema = z.strictObject({
  ...TerminalTarget,
  signal: z
    .string()
    .regex(/^SIG[A-Z0-9]+$/)
    .optional(),
  graceMs: z.number().int().min(0).max(60_000).optional(),
  revision: REVISION,
  exitSignal: WorkerTerminalExitSignalSchema.optional(),
});

export type WorkerTerminalKillParams = z.output<
  typeof WorkerTerminalKillParamsSchema
>;

export const WorkerTerminalReleaseParamsSchema = z.strictObject({
  ...TerminalTarget,
  revision: REVISION,
  exitSignal: WorkerTerminalExitSignalSchema.optional(),
});

export type WorkerTerminalReleaseParams = z.output<
  typeof WorkerTerminalReleaseParamsSchema
>;

export const WorkerTerminalReleaseResultSchema = z
  .object({ released: z.boolean() })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalReleaseResult = z.output<
  typeof WorkerTerminalReleaseResultSchema
>;

export const WORKER_TERMINAL_ENCODINGS = ['utf8', 'base64'] as const;

export type WorkerTerminalEncoding = (typeof WORKER_TERMINAL_ENCODINGS)[number];

export const WORKER_TERMINAL_LOST_SIGNAL = 'connection-lost';

export const WORKER_TERMINAL_WRITE_MAX_BYTES = 1024 * 1024;

export const WorkerTerminalAttachParamsSchema = z.strictObject({
  ...TerminalTarget,
  fromOffset: z.number().int().min(0),
  maxReplayBytes: z.number().int().min(0).max(1_048_576).optional(),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export type WorkerTerminalAttachParams = z.output<
  typeof WorkerTerminalAttachParamsSchema
>;

export const WorkerTerminalAttachOpenResultSchema = z
  .object({
    subscriptionId: ID,
    acceptedCursor: CanopyStreamCursorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

export const WorkerTerminalExitSchema = z
  .object({
    code: z.number().int().nullable(),
    signal: z.string().max(256).nullable(),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalExit = z.output<typeof WorkerTerminalExitSchema>;

export const WorkerTerminalAttachItemSchema = z
  .object({
    terminalId: ID,
    fromOffset: z.number().int().min(0),
    toOffset: z.number().int().min(0),
    data: z.string(),
    encoding: z.enum(WORKER_TERMINAL_ENCODINGS),
    truncatedBefore: z.boolean(),
    exit: WorkerTerminalExitSchema.nullable(),
    running: z
      .strictObject({
        running: z.boolean(),
        processName: z.string().max(4096).nullable(),
        interruptedByUser: z.boolean().optional(),
      })
      .optional(),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalAttachItem = z.output<
  typeof WorkerTerminalAttachItemSchema
>;

export const WorkerTerminalAttachErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([...WORKER_TERMINAL_ERROR_CODES, 'worker.terminal.snapshotRequired'])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WorkerTerminalAttachEndSchema = CanopyStreamEndSchema.extend({
  error: WorkerTerminalAttachErrorSchema.nullable(),
});

export const WorkerTerminalWriteParamsSchema = z.strictObject({
  ...TerminalTarget,
  input: z.string().max(WORKER_TERMINAL_WRITE_MAX_BYTES),
  encoding: z.enum(WORKER_TERMINAL_ENCODINGS),
});

export type WorkerTerminalWriteParams = z.output<
  typeof WorkerTerminalWriteParamsSchema
>;

export const WorkerTerminalWriteResultSchema = z
  .object({
    acceptedBytes: z.number().int().min(0),
    outputOffset: z.number().int().min(0),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalWriteResult = z.output<
  typeof WorkerTerminalWriteResultSchema
>;

export const WorkerTerminalResizeParamsSchema = z.strictObject({
  ...TerminalTarget,
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
});

export type WorkerTerminalResizeParams = z.output<
  typeof WorkerTerminalResizeParamsSchema
>;

export const WorkerTerminalRestoreSnapshotSchema = z.strictObject({
  cwdRootId: ID,
  cwdRelativePath: z.string().max(4096),
  shell: z.string().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(64),
  initialCommand: INITIAL_COMMAND.optional(),
  env: z.object({}).catchall(CanopyJsonValueSchema),
  scrollback: z.string().max(WORKER_TERMINAL_WRITE_MAX_BYTES),
});

export type WorkerTerminalRestoreSnapshot = z.output<
  typeof WorkerTerminalRestoreSnapshotSchema
>;

export const WorkerTerminalRestoreParamsSchema = z.strictObject({
  ...TerminalTarget,
  restoreMode: z.enum(['reattach_if_live', 'recreate_if_exited']),
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
  snapshot: WorkerTerminalRestoreSnapshotSchema.optional(),
  revision: REVISION,
  client: WorkerTerminalRecordClientSchema.optional(),
  session: WorkerTerminalRecordAttributionSchema.optional(),
  historyFrom: z.literal('record').optional(),
});

export type WorkerTerminalRestoreParams = z.output<
  typeof WorkerTerminalRestoreParamsSchema
>;

export const WorkerTerminalRestoreResultSchema = z
  .object({
    terminalId: ID,
    state: z.enum(['running', 'exited']),
    restored: z.boolean(),
    recreated: z.boolean(),
    outputOffset: z.number().int().min(0),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalRestoreResult = z.output<
  typeof WorkerTerminalRestoreResultSchema
>;

const CODE = z.enum(WORKER_TERMINAL_ERROR_CODES).optional();

export const WorkerTerminalErrorSchema = CanopyErrorPayloadSchema.extend({
  code: CODE,
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WorkerTerminalWriteErrorSchema = CanopyErrorPayloadSchema.extend({
  code: CODE,
  retry: z.discriminatedUnion('kind', [
    CanopyRetryDirectiveSchema.options[0],
    CanopyRetryDirectiveSchema.options[1],
    CanopyRetryDirectiveSchema.options[3],
  ]),
});

export const WorkerTerminalCreateErrorSchema = CanopyErrorPayloadSchema.extend({
  code: CODE,
  retry: CanopyKeyedRetryDirectiveSchema,
});

const BASE = {
  plane: 'worker',
  domain: 'terminal',
  version: 1,
  placement: 'target-selectable',
} as const;

export const WORKER_TERMINAL_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.terminal.get': defineCanopyQuery({
      ...BASE,
      params: WorkerTerminalGetParamsSchema,
      result: WorkerTerminalSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.read],
    }),
    'worker.terminal.list': defineCanopyQuery({
      ...BASE,
      params: WorkerTerminalListParamsSchema,
      result: WorkerTerminalListResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.read],
    }),
  },
);

export const WORKER_TERMINAL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.terminal.create': defineCanopyInstruction({
      ...BASE,
      params: WorkerTerminalCreateParamsSchema.omit({
        revision: true,
        client: true,
        session: true,
      })
        .refine(namesRootUnlessWaking, ROOT_UNLESS_WAKING)
        .meta(ROOT_UNLESS_WAKING_SCHEMA),
      result: WorkerTerminalCreateResultSchema,
      error: WorkerTerminalCreateErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.kill': defineCanopyInstruction({
      ...BASE,
      params: WorkerTerminalKillParamsSchema.omit({
        revision: true,
        exitSignal: true,
      }),
      result: WorkerTerminalSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.release': defineCanopyInstruction({
      ...BASE,
      params: WorkerTerminalReleaseParamsSchema.omit({
        revision: true,
        exitSignal: true,
      }),
      result: WorkerTerminalReleaseResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.write': defineCanopyInstruction({
      ...BASE,
      params: WorkerTerminalWriteParamsSchema,
      result: WorkerTerminalWriteResultSchema,
      error: WorkerTerminalWriteErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.resize': defineCanopyInstruction({
      ...BASE,
      params: WorkerTerminalResizeParamsSchema,
      result: WorkerTerminalSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
  });

export const WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.terminal.restore': defineCanopyInstruction({
      ...BASE,
      params: WorkerTerminalRestoreParamsSchema.omit({
        revision: true,
        client: true,
        session: true,
        historyFrom: true,
      }),
      result: WorkerTerminalRestoreResultSchema,
      error: WorkerTerminalCreateErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
  });

export const WORKER_TERMINAL_RECORD_LIFECYCLE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.terminal.create': defineCanopyInstruction({
      ...BASE,
      params: z.union([
        WORKER_TERMINAL_INSTRUCTION_DEFINITIONS['worker.terminal.create']
          .params,
        WorkerTerminalCreateParamsSchema.required({ revision: true })
          .refine(namesRootUnlessWaking, ROOT_UNLESS_WAKING)
          .meta(ROOT_UNLESS_WAKING_SCHEMA),
      ]),
      result: WorkerTerminalCreateResultSchema,
      error: WorkerTerminalCreateErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.kill': defineCanopyInstruction({
      ...BASE,
      params: z.union([
        WORKER_TERMINAL_INSTRUCTION_DEFINITIONS['worker.terminal.kill'].params,
        WorkerTerminalKillParamsSchema.required({ revision: true }),
      ]),
      result: WorkerTerminalSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.release': defineCanopyInstruction({
      ...BASE,
      params: z.union([
        WORKER_TERMINAL_INSTRUCTION_DEFINITIONS['worker.terminal.release']
          .params,
        WorkerTerminalReleaseParamsSchema.required({ revision: true }),
      ]),
      result: WorkerTerminalReleaseResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.restore': defineCanopyInstruction({
      ...BASE,
      params: z.union([
        WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS[
          'worker.terminal.restore'
        ].params,
        WorkerTerminalRestoreParamsSchema.required({ revision: true })
          .refine(
            (params): boolean =>
              params.historyFrom !== 'record' || params.client !== undefined,
            {
              path: ['client'],
              message: 'Record history requires a terminal record client',
            },
          )
          .refine(
            (params): boolean =>
              params.historyFrom !== 'record' ||
              params.snapshot === undefined ||
              params.snapshot.scrollback === '',
            {
              path: ['snapshot', 'scrollback'],
              message: 'Record history requires empty snapshot scrollback',
            },
          )
          .meta({
            if: {
              properties: { historyFrom: { const: 'record' } },
              required: ['historyFrom'],
            },
            then: {
              required: ['client'],
              properties: {
                snapshot: { properties: { scrollback: { const: '' } } },
              },
            },
          }),
      ]),
      result: WorkerTerminalRestoreResultSchema,
      error: WorkerTerminalCreateErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
  });

export const WORKER_TERMINAL_RECORD_HISTORY_MAX_BYTES = 4 * 1024 * 1024;
export const WORKER_TERMINAL_RECORD_TEXT_MAX_CHARS = 1024 * 1024;
export const WORKER_TERMINAL_RECORD_MAX_OPS = 512;
export const WORKER_TERMINAL_RECORD_WATERMARK_KEY_MAX_LENGTH = 1024;
const SCROLLBACK_MAX_LINES = 5000;
const CUSTOM_NAME_MAX_LENGTH = 64;
function hasMoreKeysThan(value: object, limit: number): boolean {
  let keys = 0;
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    keys += 1;
    if (keys > limit) return true;
  }
  return false;
}

function terminalNames(
  valueSchema: z.ZodString,
  maxEntries?: number,
): z.ZodType<Record<string, string>> {
  const shape = z.toJSONSchema(z.record(STORED_TERMINAL_ID, valueSchema));
  return z
    .unknown()
    .transform((value, ctx): Record<string, string> => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Expected terminal names dictionary',
        });
        return z.NEVER;
      }
      if (maxEntries !== undefined && hasMoreKeysThan(value, maxEntries)) {
        ctx.addIssue({
          code: 'custom',
          message: `At most ${String(maxEntries)} terminal names`,
        });
        return z.NEVER;
      }
      const entries: [string, string][] = [];
      for (const [key, entry] of Object.entries(value)) {
        const name = valueSchema.safeParse(entry);
        if (!STORED_TERMINAL_ID.safeParse(key).success || !name.success) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'Invalid terminal name',
          });
          return z.NEVER;
        }
        entries.push([key, name.data]);
      }
      return Object.fromEntries(entries);
    })
    .meta({
      type: shape.type,
      propertyNames: shape.propertyNames,
      additionalProperties: shape.additionalProperties,
      ...(maxEntries === undefined ? {} : { maxProperties: maxEntries }),
    });
}
const NAMES = terminalNames(
  z.string().max(CUSTOM_NAME_MAX_LENGTH),
  WORKER_TERMINAL_RECORD_MAX_TERMINALS,
);

export const WorkerTerminalRecordBindingSchema = z.strictObject({
  key: ID,
  groupId: ID,
  members: z
    .array(z.strictObject({ key: ID, terminalId: STORED_TERMINAL_ID }))
    .max(SCROLLBACK_MAX_LINES),
});

export type WorkerTerminalRecordBinding = z.output<
  typeof WorkerTerminalRecordBindingSchema
>;

const EXIT_CODE = z.number().int().nullable();
const EXIT_SIGNAL = z.string().max(256).nullable();

const EXISTING_TERMINAL_OPS = [
  z.strictObject({
    op: z.literal('output.append'),
    terminalId: STORED_TERMINAL_ID,
    text: z.string().max(WORKER_TERMINAL_RECORD_TEXT_MAX_CHARS),
  }),
  z.strictObject({
    op: z.literal('output.replace'),
    terminalId: STORED_TERMINAL_ID,
    lines: z
      .array(z.string().max(WORKER_TERMINAL_RECORD_TEXT_MAX_CHARS))
      .max(SCROLLBACK_MAX_LINES),
  }),
  z.strictObject({
    op: z.literal('exit'),
    terminalId: STORED_TERMINAL_ID,
    exitCode: EXIT_CODE,
    signal: EXIT_SIGNAL,
  }),
  z.strictObject({ op: z.literal('forget'), terminalId: STORED_TERMINAL_ID }),
  z.strictObject({
    op: z.literal('rename'),
    terminalId: STORED_TERMINAL_ID,
    name: z.string().max(CUSTOM_NAME_MAX_LENGTH).nullable(),
  }),
  z.strictObject({
    op: z.literal('layout.save'),
    servedIds: z
      .array(STORED_TERMINAL_ID)
      .max(WORKER_TERMINAL_RECORD_MAX_TERMINALS),
    referencedIds: z
      .array(STORED_TERMINAL_ID)
      .max(WORKER_TERMINAL_RECORD_MAX_TERMINALS),
    bindings: z
      .array(WorkerTerminalRecordBindingSchema)
      .max(WORKER_TERMINAL_RECORD_MAX_TERMINALS),
    terminalCustomNames: NAMES,
  }),
] as const;

export const WorkerTerminalRecordOpSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('session.upsert'),
    session: WorkerTerminalRecordSessionSchema,
  }),
  ...EXISTING_TERMINAL_OPS,
]);

const WorkerTerminalRecordStoredIdOpSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('session.upsert'),
    session: WorkerTerminalRecordSessionSchema.extend({
      id: z.string().min(1),
    }),
  }),
  ...EXISTING_TERMINAL_OPS,
]);

export const WorkerTerminalRecordPresentationSchema = z.object({
  version: z.literal(1),
  lineage: z.string().min(1).max(512),
  drawerCollapsed: z.boolean(),
  groups: z.array(
    z.object({
      bindingKey: z.string(),
      paneOrder: z.array(STORED_TERMINAL_ID),
      focusedTerminalId: STORED_TERMINAL_ID,
      splitSizes: z.array(z.number()),
    }),
  ),
  activeGroupId: z.string().nullable(),
  groupOrdinals: z.record(z.string(), z.number()),
  nextGroupOrdinal: z.number(),
  groupCustomNames: z.record(z.string(), z.string()),
});

const WorkerTerminalRecordPresentationWriteSchema = z.object({
  version: z.literal(1),
  lineage: z.string().min(1).max(512),
  drawerCollapsed: z.boolean(),
  groups: z
    .array(
      z.object({
        bindingKey: z.string(),
        paneOrder: z
          .array(STORED_TERMINAL_ID)
          .max(WORKER_TERMINAL_RECORD_MAX_TERMINALS),
        focusedTerminalId: STORED_TERMINAL_ID,
        splitSizes: z
          .array(z.number())
          .max(WORKER_TERMINAL_RECORD_MAX_TERMINALS),
      }),
    )
    .max(WORKER_TERMINAL_RECORD_MAX_TERMINALS),
  activeGroupId: z.string().nullable(),
  groupOrdinals: boundedRecord(
    z.record(z.string(), z.number()),
    WORKER_TERMINAL_RECORD_MAX_TERMINALS,
  ),
  nextGroupOrdinal: z.number(),
  groupCustomNames: boundedRecord(
    z.record(z.string(), z.string()),
    WORKER_TERMINAL_RECORD_MAX_TERMINALS,
  ),
});

export type WorkerTerminalRecordPresentation = z.output<
  typeof WorkerTerminalRecordPresentationSchema
>;

const WorkerTerminalRecordPresentationOpSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('session.upsert'),
    session: WorkerTerminalRecordSessionSchema.extend({
      id: z.string().min(1),
    }),
  }),
  ...EXISTING_TERMINAL_OPS,
  z.strictObject({
    op: z.literal('presentation.replace'),
    presentation: WorkerTerminalRecordPresentationWriteSchema,
  }),
  z.strictObject({
    op: z.literal('presentation.collapse'),
    drawerCollapsed: z.boolean(),
  }),
]);

export type WorkerTerminalRecordOp = z.output<
  typeof WorkerTerminalRecordPresentationOpSchema
>;

export const WorkerTerminalRecordOpenParamsSchema = z.strictObject({
  client: WorkerTerminalRecordClientSchema,
});

export type WorkerTerminalRecordOpenParams = z.output<
  typeof WorkerTerminalRecordOpenParamsSchema
>;

export const WORKER_TERMINAL_RECORD_IMPORT_SOURCES = [
  'none',
  'v1',
  'v2',
  'damaged',
  'newer',
  'fenced',
] as const;

export const WorkerTerminalRecordEntrySchema = z
  .object({
    session: WorkerTerminalRecordStoredSessionSchema,
    exitCode: EXIT_CODE,
    signal: EXIT_SIGNAL,
    historyBytes: z.number().int().min(0),
    historyRevision: z.number().int().min(0),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalRecordEntry = z.output<
  typeof WorkerTerminalRecordEntrySchema
>;

export const WorkerTerminalRecordOpenResultSchema = z
  .object({
    generation: z.number().int().min(1),
    lineage: ID,
    revision: z.number().int().min(0),
    bindings: z.array(
      z.object({
        key: z.string(),
        groupId: z.string(),
        members: z.array(
          z.object({ key: z.string(), terminalId: STORED_TERMINAL_ID }),
        ),
      }),
    ),
    terminalCustomNames: terminalNames(z.string()),
    terminals: z.array(WorkerTerminalRecordEntrySchema),
    presentation: WorkerTerminalRecordPresentationSchema.optional(),
    import: z
      .object({
        from: z.enum(WORKER_TERMINAL_RECORD_IMPORT_SOURCES),
        sourceSha256: z.string().max(128).nullable(),
        pending: z.boolean().optional(),
      })
      .catchall(CanopyJsonValueSchema),
    producerWatermarks: z
      .record(
        z.string().min(1).max(WORKER_TERMINAL_RECORD_WATERMARK_KEY_MAX_LENGTH),
        z.number().int().min(0),
      )
      .optional(),
    snapshotProducerWatermarks: z
      .record(
        z.string().min(1).max(WORKER_TERMINAL_RECORD_WATERMARK_KEY_MAX_LENGTH),
        z.number().int().min(0),
      )
      .optional(),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalRecordOpenResult = z.output<
  typeof WorkerTerminalRecordOpenResultSchema
>;

export const WorkerTerminalRecordHistoryReadParamsSchema = z.strictObject({
  client: WorkerTerminalRecordClientSchema,
  terminalId: STORED_TERMINAL_ID,
  occurrence: z.number().int().min(0).max(4096).optional(),
  historyRevision: z.number().int().min(0).optional(),
  cursor: z.string().min(1).max(64).optional(),
  maxBytes: z
    .number()
    .int()
    .min(1024)
    .max(WORKER_TERMINAL_RECORD_HISTORY_MAX_BYTES)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export type WorkerTerminalRecordHistoryReadParams = z.output<
  typeof WorkerTerminalRecordHistoryReadParamsSchema
>;

export const WorkerTerminalRecordHistoryReadResultSchema = z
  .object({
    text: z.string(),
    nextCursor: z.string().max(64).nullable(),
    historyRevision: z.number().int().min(0),
    restarted: z.boolean(),
    producerWatermarks: z
      .record(
        z.string().min(1).max(WORKER_TERMINAL_RECORD_WATERMARK_KEY_MAX_LENGTH),
        z.number().int().min(0),
      )
      .optional(),
    snapshotProducerWatermarks: z
      .record(
        z.string().min(1).max(WORKER_TERMINAL_RECORD_WATERMARK_KEY_MAX_LENGTH),
        z.number().int().min(0),
      )
      .optional(),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalRecordHistoryReadResult = z.output<
  typeof WorkerTerminalRecordHistoryReadResultSchema
>;

const RecordApplyFields = {
  client: WorkerTerminalRecordClientSchema,
  producer: z.strictObject({ id: ID, runId: ID }),
  seq: z.number().int().min(1),
  generation: z.number().int().min(1).optional(),
  sealed: z.strictObject({ reason: WorkerTerminalExitSignalSchema }).optional(),
};

export const WorkerTerminalRecordApplyParamsSchema = z.union([
  z.strictObject({
    ...RecordApplyFields,
    ops: z
      .array(WorkerTerminalRecordOpSchema)
      .max(WORKER_TERMINAL_RECORD_MAX_OPS),
  }),
  z.strictObject({
    ...RecordApplyFields,
    revision: z.literal(WORKER_TERMINAL_RECORD_APPLY_SCHEMA_REVISION),
    ops: z
      .array(WorkerTerminalRecordStoredIdOpSchema)
      .max(WORKER_TERMINAL_RECORD_MAX_OPS),
  }),
  z.strictObject({
    ...RecordApplyFields,
    revision: z.literal(WORKER_TERMINAL_RECORD_PRESENTATION_SCHEMA_REVISION),
    ops: z
      .array(WorkerTerminalRecordPresentationOpSchema)
      .max(WORKER_TERMINAL_RECORD_MAX_OPS),
  }),
]);

export type WorkerTerminalRecordApplyParams = z.output<
  typeof WorkerTerminalRecordApplyParamsSchema
>;

export const WorkerTerminalRecordApplyResultSchema = z
  .object({
    outcome: z.enum(['applied', 'duplicate', 'dropped']),
    revision: z.number().int().min(0),
    generation: z.number().int().min(1),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalRecordApplyResult = z.output<
  typeof WorkerTerminalRecordApplyResultSchema
>;

export const WorkerTerminalRecordShutdownParamsSchema = z.strictObject({
  signal: z.enum(['app-quit', 'fatal-exit']),
});

export type WorkerTerminalRecordShutdownParams = z.output<
  typeof WorkerTerminalRecordShutdownParamsSchema
>;

export const WorkerTerminalRecordShutdownResultSchema = z
  .object({ stamped: z.number().int().min(0) })
  .catchall(CanopyJsonValueSchema);

export const WorkerTerminalRecordRetireParamsSchema = z
  .strictObject({
    projectId: ID,
    lifetimeIds: z
      .array(z.string().min(1).max(512))
      .max(WORKER_TERMINAL_RECORD_MAX_TERMINALS)
      .optional(),
    worktreeIds: z
      .array(ID)
      .max(WORKER_TERMINAL_RECORD_MAX_TERMINALS)
      .optional(),
    worktreeId: ID.optional(),
    projectWide: z.literal(true).optional(),
    incarnation: z.string().min(1).max(512).nullable().optional(),
    generation: z.number().int().min(1).optional(),
    requestedAt: z.number().int().min(0).optional(),
  })
  .refine(
    (params) =>
      params.generation !== undefined ||
      (params.lifetimeIds?.length ?? 0) > 0 ||
      params.requestedAt !== undefined,
    {
      message:
        'Retirement requires a generation, non-empty lifetimeIds, or requestedAt.',
    },
  )
  .refine(
    (params) =>
      params.projectWide === undefined ||
      (params.requestedAt !== undefined && params.worktreeId === undefined),
    {
      message:
        'A project-wide retirement requires requestedAt and names no worktreeId.',
    },
  );

export type WorkerTerminalRecordRetireParams = z.output<
  typeof WorkerTerminalRecordRetireParamsSchema
>;

export const WorkerTerminalRecordRetireResultSchema = z
  .object({ retired: z.number().int().min(0) })
  .catchall(CanopyJsonValueSchema);

const RECORD = { ...BASE, placement: 'worker-only' } as const;

export const WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.terminal.record.history.read': defineCanopyQuery({
      ...RECORD,
      params: WorkerTerminalRecordHistoryReadParamsSchema,
      result: WorkerTerminalRecordHistoryReadResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.read],
    }),
  });

export const WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.terminal.record.open': defineCanopyInstruction({
      ...RECORD,
      params: WorkerTerminalRecordOpenParamsSchema,
      result: WorkerTerminalRecordOpenResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.record.apply': defineCanopyInstruction({
      ...RECORD,
      params: WorkerTerminalRecordApplyParamsSchema,
      result: WorkerTerminalRecordApplyResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.record.shutdown': defineCanopyInstruction({
      ...RECORD,
      params: WorkerTerminalRecordShutdownParamsSchema,
      result: WorkerTerminalRecordShutdownResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
    'worker.terminal.record.retire': defineCanopyInstruction({
      ...RECORD,
      params: WorkerTerminalRecordRetireParamsSchema,
      result: WorkerTerminalRecordRetireResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
  });

export const WORKER_TERMINAL_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'worker',
  {
    'worker.terminal.attach': defineCanopyStream({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.read],
      params: WorkerTerminalAttachParamsSchema,
      openResult: WorkerTerminalAttachOpenResultSchema,
      item: WorkerTerminalAttachItemSchema,
      end: WorkerTerminalAttachEndSchema,
      error: WorkerTerminalAttachErrorSchema,
    }),
  },
);

export const WORKER_TERMINAL_EVENTS_MAX_RECENT_EXITS = 256;

export const WORKER_TERMINAL_EVENTS_MAX_TERMINALS = 256;

export const WorkerTerminalEventsParamsSchema = z.strictObject({
  scope: z
    .strictObject({
      workspaceId: CanopyWorkspaceScopeSchema.shape.workspaceId,
      worktreeId: CanopyWorkspaceScopeSchema.shape.worktreeId,
    })
    .optional(),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export type WorkerTerminalEventsParams = z.output<
  typeof WorkerTerminalEventsParamsSchema
>;

export const WorkerTerminalEventsOpenResultSchema = z
  .object({
    subscriptionId: ID,
    acceptedCursor: CanopyStreamCursorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

const EVENTS_KIND = z.enum(['interactive', 'managed']);
const PROCESS_NAME = z.string().max(4096).nullable();
const OFFSET = z.number().int().min(0);
const AT = z.number().finite();

const EventsExitFields = {
  terminalId: ID,
  scope: CanopyWorkspaceScopeSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().max(256).nullable(),
  outputOffset: OFFSET,
  confirmed: z.boolean(),
};

export const WorkerTerminalEventsTerminalSchema = z
  .object({
    terminalId: ID,
    scope: CanopyWorkspaceScopeSchema,
    kind: EVENTS_KIND,
    running: z.boolean(),
    processName: PROCESS_NAME,
    outputOffset: OFFSET,
    firstOutputAt: AT.optional(),
    createdAt: AT,
  })
  .catchall(CanopyJsonValueSchema);

export const WorkerTerminalEventsExitSchema = z
  .object(EventsExitFields)
  .catchall(CanopyJsonValueSchema);

export type WorkerTerminalEventsExit = z.output<
  typeof WorkerTerminalEventsExitSchema
>;

export const WorkerTerminalEventsItemSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('snapshot'),
      terminals: z
        .array(WorkerTerminalEventsTerminalSchema)
        .max(WORKER_TERMINAL_EVENTS_MAX_TERMINALS),
      recentExits: z
        .array(WorkerTerminalEventsExitSchema)
        .max(WORKER_TERMINAL_EVENTS_MAX_RECENT_EXITS),
      revision: z.number().int().min(0),
    })
    .catchall(CanopyJsonValueSchema),
  z
    .object({
      type: z.literal('added'),
      terminalId: ID,
      scope: CanopyWorkspaceScopeSchema,
      kind: EVENTS_KIND,
      createdAt: AT,
    })
    .catchall(CanopyJsonValueSchema),
  z
    .object({
      type: z.literal('running'),
      terminalId: ID,
      running: z.boolean(),
      processName: PROCESS_NAME,
      interruptedByUser: z.boolean().optional(),
    })
    .catchall(CanopyJsonValueSchema),
  z
    .object({ type: z.literal('firstOutput'), terminalId: ID, at: AT })
    .catchall(CanopyJsonValueSchema),
  z
    .object({ type: z.literal('output'), terminalId: ID, outputOffset: OFFSET })
    .catchall(CanopyJsonValueSchema),
  z
    .object({ type: z.literal('exit'), ...EventsExitFields })
    .catchall(CanopyJsonValueSchema),
  z
    .object({
      type: z.literal('interruptHint'),
      terminalId: ID,
      repeated: z.boolean().optional(),
    })
    .catchall(CanopyJsonValueSchema),
]);

export type WorkerTerminalEventsItem = z.output<
  typeof WorkerTerminalEventsItemSchema
>;

export const WorkerTerminalEventsErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(['worker.terminal.snapshotRequired']).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WorkerTerminalEventsEndSchema = CanopyStreamEndSchema.extend({
  error: WorkerTerminalEventsErrorSchema.nullable(),
});

export const WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('worker', {
    'worker.terminal.events': defineCanopyStream({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.read],
      params: WorkerTerminalEventsParamsSchema,
      openResult: WorkerTerminalEventsOpenResultSchema,
      item: WorkerTerminalEventsItemSchema,
      end: WorkerTerminalEventsEndSchema,
      error: WorkerTerminalEventsErrorSchema,
    }),
  });

export const WorkerTerminalKeepaliveParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  idleMs: z.number().int().min(0).max(86_400_000),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export type WorkerTerminalKeepaliveParams = z.output<
  typeof WorkerTerminalKeepaliveParamsSchema
>;

export const WorkerTerminalKeepaliveResultSchema = z.strictObject({
  sandboxId: z.string(),
  sandboxKey: z.string(),
  sandboxStatus: z.string(),
  running: z.boolean(),
  honoured: z.boolean(),
  extended: z.boolean(),
  reason: z
    .enum([
      'CLIENT_IDLE',
      'SANDBOX_NOT_RUNNING',
      'SESSION_CAP_REACHED',
      'SESSION_ANCHOR_MISSING',
    ])
    .optional(),
  expiresAt: z.string().nullable(),
  sessionCapAt: z.string().nullable(),
  activityWindowMs: z.number().finite(),
});

export type WorkerTerminalKeepaliveResult = z.output<
  typeof WorkerTerminalKeepaliveResultSchema
>;

export const WORKER_TERMINAL_KEEPALIVE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.terminal.keepalive': defineCanopyInstruction({
      ...BASE,
      params: WorkerTerminalKeepaliveParamsSchema,
      result: WorkerTerminalKeepaliveResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.write],
    }),
  });

export const WORKER_TERMINAL_PROFILE_SHELL_KINDS = [
  'bash',
  'zsh',
  'fish',
  'powershell',
  'cmd',
  'custom',
] as const;

export type WorkerTerminalProfileId =
  (typeof WORKER_TERMINAL_PROFILE_IDS)[number];

export type WorkerTerminalProfileShellKind =
  (typeof WORKER_TERMINAL_PROFILE_SHELL_KINDS)[number];

export const WorkerTerminalProfileListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export type WorkerTerminalProfileListParams = z.output<
  typeof WorkerTerminalProfileListParamsSchema
>;

export const WorkerTerminalProfileSchema = z.strictObject({
  profileId: z.enum(WORKER_TERMINAL_PROFILE_IDS),
  label: z.string().max(256),
  shellKind: z.enum(WORKER_TERMINAL_PROFILE_SHELL_KINDS),
  isDefault: z.boolean(),
  supportsLogin: z.boolean(),
  supportsRestore: z.boolean(),
});

export type WorkerTerminalProfile = z.output<
  typeof WorkerTerminalProfileSchema
>;

export const WorkerTerminalProfileListResultSchema = z.strictObject({
  profiles: z.array(WorkerTerminalProfileSchema),
});

export type WorkerTerminalProfileListResult = z.output<
  typeof WorkerTerminalProfileListResultSchema
>;

export const WORKER_TERMINAL_PROFILE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.terminal.profile.list': defineCanopyQuery({
      ...BASE,
      params: WorkerTerminalProfileListParamsSchema,
      result: WorkerTerminalProfileListResultSchema,
      error: WorkerTerminalErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_TERMINAL_GRANTS.read],
    }),
  });

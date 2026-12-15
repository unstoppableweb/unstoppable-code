import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  CORE_MODEL_HARNESS_OVERRIDES_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_HARNESS_OVERRIDES_QUERY_DEFINITIONS,
  CORE_MODEL_HARNESS_OVERRIDES_VERSION,
  CoreModelHarnessSchema,
  type CoreModelHarness,
  type CoreModelHarnessOverrides,
  type CoreModelHarnessOverridesGetResult,
} from '@canopy/protocol/canopy-core';
import { isSyntacticallyValidModelId } from '@canopy/protocol/models';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { damagedCopiesOf, pruneDamagedCopies } from '../damaged-copies';

// ---------------------------------------------------------------------------
// The one writer of `<data>/model-harness-overrides.json` (CAN-9905), served
// by the core daemon as `core.model.harnessOverrides.{get,replace}`.
//
// The store keeps the file format the desktop store has always written
// (`{ version: 1, overrides }`, keys sorted, two-space JSON, owner-only
// permissions) and checks entries only for shape: a model id mapped to a
// known harness. The assignment policy, which needs the live model catalog,
// stays with the caller.
//
// Every replace is a compare-and-swap on the SHA-256 of the file's bytes,
// read again under this process's write queue right before the write. So a
// write from another process (the desktop CLI keeps its own direct writer)
// is never overwritten unseen: the caller gets `conflict`, reads again and
// recomputes. A damaged file is set aside (`.corrupt-<stamp>.bak`, newest
// copies kept) only by a replace that saw it; `get` never writes.
// ---------------------------------------------------------------------------

export const MODEL_HARNESS_OVERRIDES_FILE_NAME = 'model-harness-overrides.json';

/** The errno codes a refusal may report; any other code is `UNKNOWN`. */
const REPORTED_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EISDIR',
  'ENOTDIR',
  'EBUSY',
  'EAGAIN',
  'ELOOP',
  'ENAMETOOLONG',
  'EROFS',
  'ENOSPC',
  'EEXIST',
  'EXDEV',
  'ETIMEDOUT',
  'ESTALE',
  'ENOENT',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  // Not `instanceof Error`: fs errors can come from another realm.
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === 'string' ? code : undefined;
}

function reportedErrorCode(error: unknown): string {
  const code = errorCode(error);
  return code !== undefined && REPORTED_ERROR_CODES.has(code)
    ? code
    : 'UNKNOWN';
}

/** The file could not be read or a damaged file could not be set aside. */
export class ModelHarnessOverridesFileUnreadableError extends Error {
  constructor(
    readonly code: string,
    readonly stage: 'read' | 'repair' | 'write',
  ) {
    super(
      stage === 'read'
        ? `The saved model harness overrides could not be read (${code}), so they were left unchanged`
        : stage === 'repair'
          ? `The damaged model harness overrides file could not be set aside (${code}), so it was left unchanged`
          : `The model harness overrides could not be saved (${code})`,
    );
    this.name = 'ModelHarnessOverridesFileUnreadableError';
  }
}

/** The file is from a newer app version; it is never written over. */
export class ModelHarnessOverridesFileNewerError extends Error {
  constructor(readonly version: number) {
    super(
      `Model harness overrides version ${String(version)} is newer than this application supports`,
    );
    this.name = 'ModelHarnessOverridesFileNewerError';
  }
}

/** The file changed since the caller read it. */
export class ModelHarnessOverridesFileConflictError extends Error {
  constructor() {
    super(
      'The model harness overrides changed since they were read. Read them again and retry.',
    );
    this.name = 'ModelHarnessOverridesFileConflictError';
  }
}

function isHarness(value: unknown): value is CoreModelHarness {
  return CoreModelHarnessSchema.safeParse(value).success;
}

/** The document bytes, as the desktop store has always written them. */
export function serializeModelHarnessOverrides(
  overrides: Readonly<Record<string, CoreModelHarness>>,
): string {
  return `${JSON.stringify(
    {
      version: CORE_MODEL_HARNESS_OVERRIDES_VERSION,
      overrides: Object.fromEntries(
        Object.entries(overrides).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      ),
    },
    null,
    2,
  )}\n`;
}

export function hashModelHarnessOverridesBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

type FileState =
  | { kind: 'absent' }
  | {
      kind: 'ok';
      hash: string;
      overrides: CoreModelHarnessOverrides;
      cleanup: boolean;
    }
  | { kind: 'damaged'; hash: string }
  | { kind: 'newer'; version: number };

/** Reads the file without writing anything. */
export async function readModelHarnessOverridesFile(
  filePath: string,
): Promise<FileState> {
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'absent' };
    throw new ModelHarnessOverridesFileUnreadableError(
      reportedErrorCode(error),
      'read',
    );
  }
  const hash = hashModelHarnessOverridesBytes(bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { kind: 'damaged', hash };
  }
  if (
    isRecord(parsed) &&
    typeof parsed.version === 'number' &&
    Number.isInteger(parsed.version) &&
    parsed.version > CORE_MODEL_HARNESS_OVERRIDES_VERSION
  ) {
    return { kind: 'newer', version: parsed.version };
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== CORE_MODEL_HARNESS_OVERRIDES_VERSION ||
    !isRecord(parsed.overrides)
  ) {
    return { kind: 'damaged', hash };
  }
  const overrides: CoreModelHarnessOverrides = {};
  let cleanup = false;
  for (const [modelId, harness] of Object.entries(parsed.overrides)) {
    if (isSyntacticallyValidModelId(modelId) && isHarness(harness)) {
      overrides[modelId] = harness;
    } else {
      cleanup = true;
    }
  }
  return { kind: 'ok', hash, overrides, cleanup };
}

/** The host platform's folder flush (`@canopy/core-platform/directory-flush`). */
export interface ModelHarnessOverridesDiskPlatform {
  flushDirectory(directory: string): Promise<unknown>;
}

/** Windows refuses a rename while another process briefly holds the file. */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 5;

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (
        attempt >= RENAME_ATTEMPTS ||
        code === undefined ||
        !RENAME_RETRY_CODES.has(code)
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

export interface ModelHarnessOverrideFileStore {
  get(): Promise<CoreModelHarnessOverridesGetResult>;
  replace(
    expectedHash: string,
    overrides: Readonly<Record<string, CoreModelHarness>>,
  ): Promise<{ hash: string }>;
}

export function createModelHarnessOverrideFileStore(options: {
  readonly filePath: string;
  readonly platform: ModelHarnessOverridesDiskPlatform;
  readonly now?: () => Date;
}): ModelHarnessOverrideFileStore {
  const { filePath, platform } = options;
  const now = options.now ?? ((): Date => new Date());
  let queue: Promise<void> = Promise.resolve();

  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  /** Sets a damaged file aside, keeping the newest damaged copies. */
  const setAside = async (): Promise<void> => {
    try {
      const stamp = now().toISOString().replace(/[:.]/g, '-');
      await renameWithRetry(filePath, `${filePath}.corrupt-${stamp}.bak`);
      await pruneDamagedCopies(
        damagedCopiesOf(filePath, '.corrupt-', { suffix: '.bak' }),
      );
    } catch (error) {
      throw new ModelHarnessOverridesFileUnreadableError(
        reportedErrorCode(error),
        'repair',
      );
    }
  };

  /** A synced temporary file renamed over the file, then the folder flushed. */
  const writeAtomically = async (text: string): Promise<void> => {
    const directory = dirname(filePath);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(
        directory,
        `.${basename(filePath)}-${randomUUID()}.tmp`,
      );
      try {
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(text, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await renameWithRetry(temporary, filePath);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      await platform.flushDirectory(directory);
    } catch (error) {
      throw new ModelHarnessOverridesFileUnreadableError(
        reportedErrorCode(error),
        'write',
      );
    }
  };

  return {
    // Reads wait behind this process's pending writes, so a read never sees
    // the file from before a replace the caller already gave up on.
    get: () =>
      serialized(async (): Promise<CoreModelHarnessOverridesGetResult> => {
        const state = await readModelHarnessOverridesFile(filePath);
        switch (state.kind) {
          case 'absent':
            return {
              state: 'ok',
              hash: 'absent',
              overrides: {},
              cleanup: false,
            };
          case 'damaged':
            // Reads as no overrides; the next replace sets the file aside.
            return {
              state: 'ok',
              hash: state.hash,
              overrides: {},
              cleanup: true,
            };
          case 'newer':
            return { state: 'unsupportedVersion', version: state.version };
          case 'ok':
            return {
              state: 'ok',
              hash: state.hash,
              overrides: state.overrides,
              cleanup: state.cleanup,
            };
        }
      }),
    replace: (expectedHash, overrides) =>
      serialized(async () => {
        const state = await readModelHarnessOverridesFile(filePath);
        if (state.kind === 'newer')
          throw new ModelHarnessOverridesFileNewerError(state.version);
        const currentHash = state.kind === 'absent' ? 'absent' : state.hash;
        if (currentHash !== expectedHash)
          throw new ModelHarnessOverridesFileConflictError();
        if (state.kind === 'damaged') await setAside();
        const text = serializeModelHarnessOverrides(overrides);
        await writeAtomically(text);
        return { hash: hashModelHarnessOverridesBytes(text) };
      }),
  };
}

/** The overrides store's refusals as the operation errors both modules use. */
export function asOperationError(error: unknown): unknown {
  if (error instanceof ModelHarnessOverridesFileConflictError)
    return new CanopyOperationError({
      kind: 'conflict',
      code: 'core.model.harnessOverrides.conflict',
      message: error.message,
      retry: { kind: 'never' },
    });
  if (error instanceof ModelHarnessOverridesFileNewerError)
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.model.harnessOverrides.unsupportedVersion',
      message: error.message,
      retry: { kind: 'never' },
    });
  if (error instanceof ModelHarnessOverridesFileUnreadableError)
    return new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.model.harnessOverrides.unreadable',
      message: error.message,
      retry: { kind: 'never' },
    });
  return error;
}

async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw asOperationError(error);
  }
}

/**
 * `core.model.harnessOverrides.{get,replace}` over one data root's file. Pass
 * the `store` the assignments module uses, so both share one write queue.
 */
export function createCoreModelHarnessOverridesModule(options: {
  readonly dataRoot: string;
  readonly platform: ModelHarnessOverridesDiskPlatform;
  readonly now?: () => Date;
  readonly store?: ModelHarnessOverrideFileStore;
}): RuntimeModule {
  const store =
    options.store ??
    createModelHarnessOverrideFileStore({
      filePath: join(options.dataRoot, MODEL_HARNESS_OVERRIDES_FILE_NAME),
      platform: options.platform,
      ...(options.now && { now: options.now }),
    });
  return defineRuntimeModule({
    name: 'core.model.harnessOverrides',
    plane: 'core',
    definitions: {
      queries: CORE_MODEL_HARNESS_OVERRIDES_QUERY_DEFINITIONS,
      instructions: CORE_MODEL_HARNESS_OVERRIDES_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.model.harnessOverrides.get': () => refusing(() => store.get()),
      },
      instructions: {
        'core.model.harnessOverrides.replace': ({ expectedHash, overrides }) =>
          refusing(() => store.replace(expectedHash, overrides)),
      },
      streams: {},
    },
  });
}

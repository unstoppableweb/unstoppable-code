import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  CORE_MODEL_HARNESS_OVERRIDES_VERSION,
  CoreModelHarnessSchema,
  type CoreModelHarness,
  type CoreModelHarnessOverrides,
  type CoreModelHarnessOverridesGetResult,
} from '@canopy/protocol/canopy-core';
import { isSyntacticallyValidModelId } from '@canopy/protocol/models';
import { CanopyOperationError } from '../../runtime/errors';
import { damagedCopiesOf, pruneDamagedCopies } from '../damaged-copies';

export const MODEL_HARNESS_OVERRIDES_FILE_NAME = 'model-harness-overrides.json';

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
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === 'string' ? code : undefined;
}

function reportedErrorCode(error: unknown): string {
  const code = errorCode(error);
  return code !== undefined && REPORTED_ERROR_CODES.has(code)
    ? code
    : 'UNKNOWN';
}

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

export class ModelHarnessOverridesFileNewerError extends Error {
  constructor(readonly version: number) {
    super(
      `Model harness overrides version ${String(version)} is newer than this application supports`,
    );
    this.name = 'ModelHarnessOverridesFileNewerError';
  }
}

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

export interface ModelHarnessOverridesDiskPlatform {
  flushDirectory(directory: string): Promise<unknown>;
}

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

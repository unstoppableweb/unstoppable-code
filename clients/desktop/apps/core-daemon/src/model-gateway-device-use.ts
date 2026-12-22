import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CANOPY_NOT_ADMITTED_CODE,
  CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS,
  CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_INSTRUCTION_DEFINITIONS,
  LOCAL_MODEL_GATEWAY_READ,
  CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_QUERY_DEFINITIONS,
  MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createLocalModelGatewayQueries } from './local-model-gateway';
import type { WriteLatch } from './write-latch';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return UUID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

async function writeFileAtomically(
  filePath: string,
  content: string,
  beforeRename: () => void,
): Promise<void> {
  const directory = dirname(filePath);
  await mkdir(directory, { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    // A lease that ended while the temporary file was written, or during a
    // Windows sharing-violation backoff, must not replace the stored choice.
    beforeRename();
    await renameWithRetry(temporary, filePath, { beforeRetry: beforeRename });
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    const dirHandle = await open(directory, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Directory fsync is best-effort on platforms/filesystems that reject it.
  }
}

export const MODEL_GATEWAY_DEVICE_USE_FILENAME =
  'model-gateway-device-use.json';

/** Maximum file size admitted when reading `<data>/model-gateway-device-use.json`. */
const MAX_MODEL_GATEWAY_DEVICE_USE_FILE_BYTES = 128 * 1024;

/**
 * Grants issued only to the launching desktop's proven peer when the daemon
 * serves the device opt-outs and local gateway configuration. Never
 * granted to ordinary same-user peers, renderer windows, or remote clients.
 */
export const DAEMON_MODEL_GATEWAY_DEVICE_USE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [
  CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.read,
  CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.write,
  LOCAL_MODEL_GATEWAY_READ,
];

interface DeviceUseFile {
  version: 1;
  offOrganizationIds: string[];
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function notAdmittedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: CANOPY_NOT_ADMITTED_CODE,
    message: 'Core daemon is stopping.',
    retry: { kind: 'never' },
  });
}

function unavailableError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.modelGatewayDeviceUse.unavailable',
    message,
    retry: { kind: 'never' },
  });
}

function saveFailedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.modelGatewayDeviceUse.saveFailed',
    message: 'Could not save device AI gateway choice.',
    retry: { kind: 'same_request' },
  });
}

function limitExceededError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.config.modelGatewayDeviceUse.limitExceeded',
    message: 'Maximum number of device AI gateway opt-outs exceeded.',
    retry: { kind: 'never' },
  });
}

function parseDeviceUse(value: unknown): Set<string> {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== 1 ||
    !('offOrganizationIds' in value) ||
    !Array.isArray(value.offOrganizationIds)
  ) {
    return new Set();
  }
  const ids = new Set<string>();
  for (const entry of value.offOrganizationIds) {
    const id = normalizeUuid(entry);
    if (!id) continue;
    ids.add(id);
    if (ids.size > MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS) {
      throw unavailableError(
        'Device AI gateway choice file exceeds maximum entries.',
      );
    }
  }
  return ids;
}

async function assertNotSymlinkOrNonRegular(
  filePath: string,
): Promise<boolean> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw unavailableError(
        'Device AI gateway choice file is not a regular file.',
      );
    }
    if (info.size > MAX_MODEL_GATEWAY_DEVICE_USE_FILE_BYTES) {
      throw unavailableError(
        'Device AI gateway choice file exceeds maximum size.',
      );
    }
    return true;
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (errorCode(error) === 'ENOENT') return false;
    throw unavailableError('Could not inspect device AI gateway choice file.');
  }
}

async function readStoredOptOuts(filePath: string): Promise<Set<string>> {
  const exists = await assertNotSymlinkOrNonRegular(filePath);
  if (!exists) return new Set();

  const noFollow: unknown = Reflect.get(fsConstants, 'O_NOFOLLOW');
  const flags =
    fsConstants.O_RDONLY | (typeof noFollow === 'number' ? noFollow : 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return new Set();
    if (code === 'ELOOP') {
      throw unavailableError(
        'Device AI gateway choice file is not a regular file.',
      );
    }
    throw unavailableError('Could not open device AI gateway choice file.');
  }

  let raw: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw unavailableError(
        'Device AI gateway choice file is not a regular file.',
      );
    }
    if (info.size > MAX_MODEL_GATEWAY_DEVICE_USE_FILE_BYTES) {
      throw unavailableError(
        'Device AI gateway choice file exceeds maximum size.',
      );
    }
    // Read at most one byte past the limit, so a file that grows after the
    // size check is still refused rather than read whole.
    const buffer = Buffer.alloc(MAX_MODEL_GATEWAY_DEVICE_USE_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_MODEL_GATEWAY_DEVICE_USE_FILE_BYTES) {
      throw unavailableError(
        'Device AI gateway choice file exceeds maximum size.',
      );
    }
    raw = buffer.toString('utf8', 0, length);
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw unavailableError('Could not read device AI gateway choice file.');
  } finally {
    await handle.close();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Matches CAN-7657: a malformed file defaults to gateway on.
    return new Set();
  }
  return parseDeviceUse(parsed);
}

async function writeStoredOptOuts(
  filePath: string,
  offOrganizationIds: string[],
  beforeRename: () => void,
): Promise<void> {
  // Refuse replacing a symlink or non-regular file.
  await assertNotSymlinkOrNonRegular(filePath);
  const file: DeviceUseFile = {
    version: 1,
    offOrganizationIds,
  };
  try {
    await writeFileAtomically(
      filePath,
      `${JSON.stringify(file, null, 2)}\n`,
      beforeRename,
    );
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw saveFailedError();
  }
}

export interface CreateDaemonModelGatewayDeviceUseModuleOptions {
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly latch?: Pick<WriteLatch, 'admit'>;
  readonly isStopped?: () => boolean;
}

/**
 * The device-use module, and the daemon's in-process view of the same
 * opt-outs (CAN-10600): `read` answers what `get` would, and `onChange` fires
 * after each `set` that changed them, once the file is written.
 */
export interface DaemonModelGatewayDeviceUse {
  readonly module: RuntimeModule;
  /** Throws, as `get` does, when the file can't be read or the daemon stops. */
  read(): Promise<ReadonlySet<string>>;
  onChange(listener: () => void): () => void;
}

/**
 * Sole owner of `<data>/model-gateway-device-use.json` inside core-daemon
 * (CAN-9913 / CAN-7657). Serves `core.config.modelGatewayDeviceUse.get` and
 * `core.config.modelGatewayDeviceUse.set` to the launching desktop's proven
 * peer.
 */
export function createDaemonModelGatewayDeviceUseModule(
  options: CreateDaemonModelGatewayDeviceUseModuleOptions,
): RuntimeModule {
  return createDaemonModelGatewayDeviceUse(options).module;
}

export function createDaemonModelGatewayDeviceUse(
  options: CreateDaemonModelGatewayDeviceUseModuleOptions,
): DaemonModelGatewayDeviceUse {
  const filePath = join(options.dataRoot, MODEL_GATEWAY_DEVICE_USE_FILENAME);
  let stopped = false;
  let cache: Set<string> | null = null;
  let queue: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();

  const assertNotStopped = (): void => {
    if (stopped || options.isStopped?.() === true) throw notAdmittedError();
  };

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const task = queue.then(work);
    queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  };

  const loadLocked = async (): Promise<Set<string>> => {
    if (cache !== null) return cache;
    const loaded = await readStoredOptOuts(filePath);
    cache = loaded;
    return loaded;
  };

  const runtimeModule = defineRuntimeModule({
    name: 'core.config.modelGatewayDeviceUse',
    plane: 'core',
    services: [
      {
        name: 'core.config.modelGatewayDeviceUse',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_QUERY_DEFINITIONS,
      instructions:
        CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        ...createLocalModelGatewayQueries(
          options.secureDataRoot,
          assertNotStopped,
        ),
        'core.config.modelGatewayDeviceUse.get': () => {
          assertNotStopped();
          return enqueue(async () => {
            assertNotStopped();
            const current = await loadLocked();
            return { offOrganizationIds: [...current].sort() };
          });
        },
      },
      instructions: {
        'core.config.modelGatewayDeviceUse.set': (params, context) => {
          assertNotStopped();
          options.latch?.admit('client');
          const id = normalizeUuid(params.organizationId);
          if (id === null) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid organization',
              retry: { kind: 'never' },
            });
          }
          // The transport aborts the signal when the caller's lease ends; a
          // write queued behind another must not start, or commit, after it.
          const deadlineAt: unknown = Reflect.get(
            context.metadata,
            'deadlineAt',
          );
          const deadline =
            typeof deadlineAt === 'string' ? Date.parse(deadlineAt) : NaN;
          const assertLeaseLive = (): void => {
            if (
              context.signal.aborted ||
              (Number.isFinite(deadline) && Date.now() >= deadline)
            ) {
              throw notAdmittedError();
            }
            assertNotStopped();
          };
          return enqueue(async () => {
            assertLeaseLive();
            options.latch?.admit('client');
            const current = await loadLocked();
            if (current.has(id) !== params.used) {
              return {
                changed: false,
                offOrganizationIds: [...current].sort(),
              };
            }
            const next = new Set(current);
            if (params.used) next.delete(id);
            else next.add(id);
            if (next.size > MAX_MODEL_GATEWAY_DEVICE_OPT_OUTS) {
              throw limitExceededError();
            }
            const offOrganizationIds = [...next].sort();
            await writeStoredOptOuts(
              filePath,
              offOrganizationIds,
              assertLeaseLive,
            );
            cache = next;
            for (const listener of [...listeners]) {
              try {
                const result: unknown = listener();
                if (result instanceof Promise) result.catch(() => undefined);
              } catch {
                // A listener's failure, thrown or rejected, never fails the
                // saved choice.
              }
            }
            return { changed: true, offOrganizationIds };
          });
        },
      },
      streams: {},
    },
  });

  return {
    module: runtimeModule,
    read: async () => {
      assertNotStopped();
      return enqueue(async () => {
        assertNotStopped();
        return new Set(await loadLocked());
      });
    },
    onChange: (listener) => {
      const entry = (): void => listener();
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
  };
}

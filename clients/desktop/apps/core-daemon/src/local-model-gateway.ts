import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
} from '@canopy/core-runtime';
import { projectLocalGatewayConfig } from '@canopy/core-runtime/node';
import {
  localGatewayReadSchema,
  type LocalGatewayRead as Device,
  type CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS,
  type LocalGatewayChoiceParams,
  type LocalGatewayChoiceResult,
} from '@canopy/protocol/canopy-core';

const MAX_BYTES = 4 * 1024 * 1024;

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.localModelGateway.unavailable',
    message: 'Device gateway settings are unavailable.',
    retry: { kind: 'never' },
  });
}

export async function readDeviceGateway(
  secureDataRoot: string,
): Promise<Device | null> {
  const path = join(secureDataRoot, 'local-model-gateway.json');
  try {
    const entry = await lstat(path).catch((error: unknown) => {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return null;
      throw unavailable();
    });
    if (!entry) return null;
    if (!entry.isFile() || entry.size > MAX_BYTES) throw unavailable();
    const handle = await open(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const file = await handle.stat();
      if (
        !file.isFile() ||
        file.size > MAX_BYTES ||
        file.dev !== entry.dev ||
        file.ino !== entry.ino
      )
        throw unavailable();
      const bytes = Buffer.alloc(file.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          length,
          bytes.length - length,
          length,
        );
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== file.size) throw unavailable();
      return localGatewayReadSchema.parse(
        JSON.parse(bytes.toString('utf8', 0, length)),
      );
    } finally {
      await handle.close();
    }
  } catch {
    throw unavailable();
  }
}

function migrationChoice(
  device: Device | null,
  { accountId, hosted }: LocalGatewayChoiceParams,
): LocalGatewayChoiceResult {
  const local = device && projectLocalGatewayConfig(device);
  const none = { needsHosted: false, choice: null };
  if (
    !accountId ||
    !local?.baseUrl ||
    device?.keptAccountGateway?.[accountId] === local.revision
  )
    return none;
  if (hosted === undefined) return { needsHosted: true, choice: null };
  // Both URLs have already passed the same normalization.
  if (!hosted || hosted.baseUrl === local.baseUrl) return none;
  return {
    needsHosted: false,
    choice: {
      deviceBaseUrl: local.baseUrl,
      deviceDisplayName: local.displayName,
      accountBaseUrl: hosted.baseUrl,
      accountDisplayName: hosted.displayName,
      accountRevision: hosted.revision,
    },
  };
}

export function createLocalModelGatewayQueries(
  secureDataRoot: string | undefined,
  assertNotStopped: () => void,
): CanopyDispatcherHandlerMap<
  typeof CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS
> {
  const read = async (): Promise<Device | null> => {
    assertNotStopped();
    if (!secureDataRoot) throw unavailable();
    const device = await readDeviceGateway(secureDataRoot);
    assertNotStopped();
    return device;
  };
  return {
    'core.config.localModelGateway.get': async ({
      provisionalOrganizationId,
    }) => {
      const device = await read();
      return {
        organizationId: device?.organizationId ?? provisionalOrganizationId,
        gateway: device && projectLocalGatewayConfig(device),
        gatewayKind: device?.config?.kind ?? null,
      };
    },
    'core.config.localModelGateway.migrationChoice': async (params) =>
      migrationChoice(await read(), params),
  };
}

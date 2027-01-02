import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
} from '@canopy/core-runtime';
import { projectLocalGatewayConfig } from '@canopy/core-runtime/node';
import type { ModelGatewayCustody } from '@canopy/core-runtime/node/vault';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  localGatewayReadSchema,
  type LocalGatewayRead as Device,
  type CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS,
  type LocalGatewayChoiceParams,
  type LocalGatewayChoiceResult,
} from '@canopy/protocol/canopy-core';
import { readDeviceWithLegacyFallback } from './device-gateway-legacy-fallback';

const MAX_BYTES = 4 * 1024 * 1024;

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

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
      if (isMissing(error)) return null;
      throw unavailable();
    });
    if (!entry) return null;
    if (!entry.isFile() || entry.size > MAX_BYTES) throw unavailable();
    const handle = await open(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    ).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!handle) return null;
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

interface DeviceChoice {
  readonly local: ReturnType<typeof projectLocalGatewayConfig>;
  readonly keptAccountRevision: string | null;
}

function migrationChoice(
  device: DeviceChoice,
  { accountId, hosted }: LocalGatewayChoiceParams,
): LocalGatewayChoiceResult {
  const { local } = device;
  const none = { needsHosted: false, choice: null };
  if (
    !accountId ||
    !local?.baseUrl ||
    device.keptAccountRevision === local.revision
  )
    return none;
  if (hosted === undefined) return { needsHosted: true, choice: null };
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

export type LocalModelGatewayCustodyRead = Pick<
  ModelGatewayCustody,
  'readDevice'
>;

export function createLocalModelGatewayQueries(
  secureDataRoot: string | undefined,
  assertNotStopped: () => void,
  custody?: LocalModelGatewayCustodyRead,
): CanopyDispatcherHandlerMap<
  typeof CORE_CONFIG_LOCAL_MODEL_GATEWAY_QUERY_DEFINITIONS
> {
  const readFile = async (): Promise<Device | null> => {
    if (!secureDataRoot) throw unavailable();
    return readDeviceGateway(secureDataRoot);
  };
  const read = async (accountId?: string): Promise<DeviceChoice> => {
    assertNotStopped();
    const read = await readDeviceWithLegacyFallback(
      async () => {
        const answer = custody
          ? await custody.readDevice(
              accountId === undefined ? undefined : { accountId },
            )
          : ({ kind: 'notServed' } as const);
        assertNotStopped();
        return answer;
      },
      async () => {
        const answer = await readFile();
        assertNotStopped();
        return answer;
      },
    );
    if (read.source === 'custody') {
      const { held } = read;
      if (held.kind !== 'ok') throw unavailable();
      const local = held.gateway && {
        ...held.gateway,
        baseUrl: normalizeModelGatewayBaseUrl(held.gateway.baseUrl),
      };
      return { local, keptAccountRevision: held.keptAccountRevision ?? null };
    }
    const device = read.file;
    return {
      local: device && projectLocalGatewayConfig(device),
      keptAccountRevision:
        (accountId === undefined
          ? undefined
          : device?.keptAccountGateway?.[accountId]) ?? null,
    };
  };
  return {
    'core.config.localModelGateway.migrationChoice': async (params) =>
      migrationChoice(await read(params.accountId ?? undefined), params),
  };
}

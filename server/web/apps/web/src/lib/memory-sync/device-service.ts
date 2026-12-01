import {
  MEMORY_SYNC_LIMITS,
  type MemoryDeviceRegisterRequest,
  type MemoryDeviceRegisterResponse,
} from '@canopy/protocol/memory-sync';
import { prisma } from '@/lib/prisma';
import { registerMemorySyncDevice } from './device-store';
import {
  MEMORY_SYNC_MINIMUM_PROTOCOL_VERSION,
  memorySyncError,
} from './errors';
import {
  memoryAccountPolicy,
  readMemorySyncSettings,
} from './settings-service';

/*
 * Device registration (CAN-5184, contract section 8.3). A device registers
 * once per launch; the label is the API key's name, as the Ledger's device
 * label is, falling back to the label the device sent. The device store
 * holds an account to `devicesPerAccount` devices under an account lock; a
 * device already registered always re-registers.
 */

export interface MemorySyncDeviceCaller {
  readonly id: number;
  readonly apiKeyId: number;
  readonly organizationIds: readonly number[];
}

async function deviceLabel(apiKeyId: number, sent: string): Promise<string> {
  const key = await prisma.userApiKey.findUnique({
    where: { id: apiKeyId },
    select: { name: true },
  });
  const name = key?.name.trim() ?? '';
  return (name.length > 0 ? name : sent).slice(
    0,
    MEMORY_SYNC_LIMITS.deviceLabelMaxChars,
  );
}

export async function registerMemorySyncDeviceForCaller(input: {
  readonly caller: MemorySyncDeviceCaller;
  readonly request: MemoryDeviceRegisterRequest;
  readonly now?: Date;
}): Promise<MemoryDeviceRegisterResponse> {
  const { caller, request } = input;
  const now = input.now ?? new Date();
  if (request.protocolVersion < MEMORY_SYNC_MINIMUM_PROTOCOL_VERSION) {
    throw memorySyncError('memory_unsupported_protocol', {
      minimumProtocolVersion: MEMORY_SYNC_MINIMUM_PROTOCOL_VERSION,
    });
  }
  const registered = await registerMemorySyncDevice({
    userId: caller.id,
    device: request.device,
    protocolVersion: request.protocolVersion,
    label: await deviceLabel(caller.apiKeyId, request.device.label),
    now,
  });
  if (!registered.ok && registered.code === 'memory_quota_exceeded') {
    throw memorySyncError(registered.code, {
      message: 'This account syncs memory on the most devices it can.',
    });
  }
  if (!registered.ok) {
    // A lower installation generation: this copy of the app was replaced.
    throw memorySyncError(registered.code, { retry: 'never' });
  }
  const [settings, policy] = await Promise.all([
    readMemorySyncSettings(caller.id),
    memoryAccountPolicy({ organizationIds: caller.organizationIds }),
  ]);
  return {
    deviceSessionId: registered.deviceSessionId,
    minimumProtocolVersion: MEMORY_SYNC_MINIMUM_PROTOCOL_VERSION,
    serverTime: now.toISOString(),
    ingestEnabled: true,
    settings,
    policy,
  };
}

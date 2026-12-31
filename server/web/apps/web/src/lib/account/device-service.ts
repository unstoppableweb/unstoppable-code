import { prisma } from '@/lib/prisma';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';

export type DevicePlatform = 'IOS' | 'ANDROID';

export interface RegisterDeviceInput {
  token: string;
  platform: DevicePlatform;
}

export interface UnregisterDeviceInput {
  token: string;
}

export interface RegisterDeviceResult {
  registered: true;
}

export class DeviceServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DeviceServiceError';
  }
}

export async function hasMobileActivation(userId: number): Promise<boolean> {
  const device = await prisma.deviceToken.findFirst({
    where: { userId, platform: { in: ['IOS', 'ANDROID'] } },
    select: { id: true },
  });
  return device !== null;
}

export async function hasMobileActivationForPromo(
  userId: number,
): Promise<boolean> {
  try {
    return await hasMobileActivation(userId);
  } catch {
    return false;
  }
}

export async function registerUserDevice(
  user: CurrentAccountUser,
  input: RegisterDeviceInput,
): Promise<RegisterDeviceResult> {
  await prisma.deviceToken.upsert({
    where: { token: input.token },
    create: {
      token: input.token,
      platform: input.platform,
      userId: user.id,
    },
    update: {
      userId: user.id,
      platform: input.platform,
      lastSeenAt: new Date(),
    },
  });
  return { registered: true };
}

export async function unregisterUserDevice(
  user: CurrentAccountUser,
  input: UnregisterDeviceInput,
): Promise<void> {
  await prisma.deviceToken.deleteMany({
    where: { token: input.token, userId: user.id },
  });
}

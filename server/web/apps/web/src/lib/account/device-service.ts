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

/**
 * Whether this account has activated the mobile app by registering a push
 * token. This signal is intentionally revocable: signing out or pruning a dead
 * token can make the promotion eligible again.
 *
 * Throws on a database failure. Callers that render a page must use
 * {@link hasMobileActivationForPromo} instead; this strict form is for the API
 * route, where the caller needs to distinguish "no token" from "lookup broke".
 */
export async function hasMobileActivation(userId: number): Promise<boolean> {
  const device = await prisma.deviceToken.findFirst({
    where: { userId, platform: { in: ['IOS', 'ANDROID'] } },
    select: { id: true },
  });
  return device !== null;
}

/**
 * Fail-soft {@link hasMobileActivation} for promotion suppression.
 *
 * Page renders fold this lookup into a `Promise.all` alongside flag and billing
 * I/O. Without this wrapper a transient Prisma error would reject that whole
 * `Promise.all` and fail the entire route — turning an optional promotional
 * signal into an availability dependency for every authenticated page. The
 * worst case here is an extra dismissible promotion, which is strictly better
 * than a failed render, so every failure resolves `false`.
 */
export async function hasMobileActivationForPromo(
  userId: number,
): Promise<boolean> {
  try {
    return await hasMobileActivation(userId);
  } catch {
    // Suppression is optional; never let it take down the page.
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

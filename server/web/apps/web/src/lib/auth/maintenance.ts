import { flushAuthEmailDeliveries } from './email-otp-delivery';
import { retryCredentialGuestMerges } from './guest-merge-retry';
import { retryCredentialSignupCompletions } from './signup-completion';
import { prisma } from '@/lib/prisma';

export async function runEmailAuthMaintenance(): Promise<void> {
  await flushAuthEmailDeliveries();
  await retryCredentialSignupCompletions();
  await retryCredentialGuestMerges();
  await prisma.authSecurityWindow.deleteMany({
    where: { expiresAt: { lte: new Date() } },
  });
}

import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const claimSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('sandbox'),
    attempt: z.string().uuid(),
    // A worktree mint (REG-3022 A5) names the sandbox revision it may create
    // (`worktree:<id>:r<revision>`); a Cowork project mint carries none.
    revision: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal('session'),
    attempt: z.string().uuid(),
    chatId: z.number().int().positive(),
    key: z.string().min(1),
  }),
  // A worktree's git control session (REG-3022 A4b): recorded on the
  // worktree row before the Core start, so a lost response or a purge can
  // find the session by its idempotency key.
  z.object({
    kind: z.literal('worktree-git-session'),
    attempt: z.string().uuid(),
    key: z.string().min(1),
  }),
]);
type ProvisioningClaim = z.infer<typeof claimSchema>;

/** The array is both the purge barrier and the durable recovery queue. */
export function createCloudProvisioningClaim(
  identity:
    | { kind: 'sandbox'; revision?: number }
    | { kind: 'session'; chatId: number; key: string }
    | { kind: 'worktree-git-session'; key: string },
): string {
  return JSON.stringify({ ...identity, attempt: randomUUID() });
}
export function parseCloudProvisioningClaim(
  token: string,
): ProvisioningClaim | null {
  try {
    const value: unknown = JSON.parse(token);
    const parsed = claimSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    // Legacy UUID claims carry no ownership proof. Never guess their identity.
    return null;
  }
}
export function sameCloudProvisioningIdentity(
  first: string,
  second: string,
): boolean {
  const a = parseCloudProvisioningClaim(first);
  const b = parseCloudProvisioningClaim(second);
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'sandbox') return true;
  if (a.kind === 'session') {
    return b.kind === 'session' && a.chatId === b.chatId && a.key === b.key;
  }
  return b.kind === 'worktree-git-session' && a.key === b.key;
}

/**
 * The idempotency key of a worktree git control session intent, or null for
 * any other (or unreadable) claim.
 */
export function readWorktreeGitSessionClaimKey(token: string): string | null {
  const claim = parseCloudProvisioningClaim(token);
  return claim?.kind === 'worktree-git-session' ? claim.key : null;
}

/** Whether `token` is a worktree git control session intent (any key). */
export function isWorktreeGitSessionClaim(token: string): boolean {
  return readWorktreeGitSessionClaimKey(token) !== null;
}

/**
 * The worktree sandbox revision a sandbox claim was admitted for, or null for
 * any other claim, a Cowork mint (no revision) or an unreadable token.
 */
export function readSandboxClaimRevision(token: string): number | null {
  const claim = parseCloudProvisioningClaim(token);
  return claim?.kind === 'sandbox' && claim.revision !== undefined
    ? claim.revision
    : null;
}

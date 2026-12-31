import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const KEY_BYTES = 32;

export interface TerminalBrowserTokenTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface TerminalBrowserTokenClaims extends TerminalBrowserTokenTarget {
  readonly issuedAt: number;
}

export interface TerminalBrowserTokens {
  mint(target: TerminalBrowserTokenTarget): string;
  verify(token: string): TerminalBrowserTokenClaims | null;
}

function encode(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function decode(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  return Buffer.from(value, 'base64url').toString('utf8');
}

export function createTerminalBrowserTokens(
  key: Buffer = randomBytes(KEY_BYTES),
): TerminalBrowserTokens {
  const sign = (body: string): Buffer =>
    createHmac('sha256', key).update(body).digest();
  return {
    mint: ({ projectId, worktreeId }): string => {
      const issuedAt = Math.floor(performance.now());
      const body = `${encode(projectId)}.${encode(worktreeId)}.${issuedAt.toString(36)}`;
      return `${body}.${sign(body).toString('base64url')}`;
    },
    verify: (token): TerminalBrowserTokenClaims | null => {
      const parts = token.split('.');
      if (parts.length !== 4) return null;
      const [project, worktree, issued, signature] = parts;
      if (!project || !worktree || !issued || !signature) return null;
      const expected = sign(`${project}.${worktree}.${issued}`);
      const given = Buffer.from(signature, 'base64url');
      if (given.length !== expected.length || !timingSafeEqual(given, expected))
        return null;
      const projectId = decode(project);
      const worktreeId = decode(worktree);
      const issuedAt = /^[0-9a-z]{1,12}$/.test(issued)
        ? Number.parseInt(issued, 36)
        : Number.NaN;
      return projectId && worktreeId && Number.isSafeInteger(issuedAt)
        ? { projectId, worktreeId, issuedAt }
        : null;
    },
  };
}

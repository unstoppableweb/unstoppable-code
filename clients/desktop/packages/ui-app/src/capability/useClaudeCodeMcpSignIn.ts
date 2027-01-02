'use client';

import { recordSurfacedError } from '@canopy/ui-shared/lib/surfaced-error-port';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  CLAUDE_CODE_MCP_SIGN_IN_FAILURES,
  type ClaudeCodeMcpSignInFailure,
} from './mcpConnectionCopy';

export interface ClaudeCodeMcpSignInOptions {
  readonly serverName: string;
  readonly onSignIn: (
    signInId: string,
  ) => Promise<'signed_in' | 'cancelled' | ClaudeCodeMcpSignInFailure>;
  readonly onCancelSignIn: (signInId: string) => Promise<void>;
  readonly onSettled?: (status: 'signed_in' | 'cancelled') => void;
  readonly keepAs?: string;
}

export interface ClaudeCodeMcpSignIn {
  readonly pending: boolean;
  readonly signedIn: boolean;
  readonly failure: string | null;
  readonly start: () => void;
  readonly cancel: () => void;
}

interface Attempt {
  readonly signInId: string | null;
  readonly signedIn: boolean;
  readonly failure: string | null;
}

const NO_ATTEMPT: Attempt = { signInId: null, signedIn: false, failure: null };
const attempts = new Map<string, Attempt>();
const keptFor = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readAttempt(key: string): Attempt {
  return attempts.get(key) ?? NO_ATTEMPT;
}

function writeAttempt(key: string, next: Partial<Attempt> | null): void {
  if (next === null) attempts.delete(key);
  else attempts.set(key, { ...NO_ATTEMPT, ...next });
  for (const listener of listeners) listener();
}

function shareSignIn(serverName: string, from: string): void {
  for (const [key, name] of keptFor)
    if (name === serverName && key !== from)
      writeAttempt(key, { signedIn: true });
}

function recordFailure(error: unknown): void {
  recordSurfacedError({
    chokePoint: 'notice',
    surface: 'inline',
    identifier: 'claude-code-mcp-sign-in',
    error,
  });
}

export function useClaudeCodeMcpSignIn(
  options: ClaudeCodeMcpSignInOptions,
): ClaudeCodeMcpSignIn {
  const [ownKey] = useState(() => crypto.randomUUID());
  const key = options.keepAs ?? ownKey;
  const attempt = useSyncExternalStore(
    subscribe,
    () => readAttempt(key),
    () => NO_ATTEMPT,
  );
  const latest = useRef(options);
  const { keepAs, serverName } = options;

  useEffect(() => {
    latest.current = options;
  }, [options]);

  useEffect(
    () => (): void => {
      const { signInId } = readAttempt(ownKey);
      writeAttempt(ownKey, null);
      if (signInId === null) return;
      void latest.current.onCancelSignIn(signInId).catch(recordFailure);
    },
    [ownKey],
  );

  useEffect(() => {
    if (keepAs !== undefined) keptFor.set(keepAs, serverName);
  }, [keepAs, serverName]);

  const run = async (): Promise<void> => {
    const id = crypto.randomUUID();
    writeAttempt(key, { signInId: id });
    let problem: string | null = null;
    let settled: 'signed_in' | 'cancelled' = 'signed_in';
    try {
      const status = await latest.current.onSignIn(id);
      if (status === 'signed_in') shareSignIn(serverName, key);
      if (status === 'signed_in' || status === 'cancelled') settled = status;
      else problem = CLAUDE_CODE_MCP_SIGN_IN_FAILURES[status];
    } catch (error) {
      recordFailure(error);
      problem = CLAUDE_CODE_MCP_SIGN_IN_FAILURES.failed;
    }
    if (readAttempt(key).signInId !== id) return;
    if (problem !== null) {
      writeAttempt(key, { failure: problem });
      return;
    }
    writeAttempt(key, settled === 'signed_in' ? { signedIn: true } : null);
    latest.current.onSettled?.(settled);
  };

  const stop = async (id: string): Promise<void> => {
    try {
      await latest.current.onCancelSignIn(id);
    } catch (error) {
      recordFailure(error);
      if (readAttempt(key).signInId === id)
        writeAttempt(key, {
          signInId: id,
          failure: "Couldn't stop the login. Try again.",
        });
    }
  };

  return {
    pending: attempt.signInId !== null,
    signedIn: attempt.signedIn,
    failure: attempt.failure,
    start: () => void run(),
    cancel: () => {
      if (attempt.signInId !== null) void stop(attempt.signInId);
    },
  };
}

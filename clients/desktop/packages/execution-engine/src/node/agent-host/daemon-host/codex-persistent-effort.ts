import { CORE_CHAT_TURN_LAUNCH_PERSISTENT_MESSAGES } from '@canopy/protocol/canopy-core';
import {
  CODEX_SPEED_CATALOG_TTL_MS,
  supportsCodexPersistentEffort,
} from '../../../lib/codex-speed-availability';
import {
  CODEX_ACCOUNT_MODELS_TIMEOUT_MS,
  listCodexAccountModels,
} from '../../codex-runtime/account-models';
import type { CodexSpawnProfileRequest } from '../../codex-runtime/profile';
import type { CodexRuntimeService } from '../../codex-runtime/runtime-service';
import { DaemonAgentTurnRefusedError } from './server';

export const DAEMON_CODEX_PERSISTENT_MESSAGE =
  CORE_CHAT_TURN_LAUNCH_PERSISTENT_MESSAGES.persistent_unconfirmed;

export interface CodexPersistentConfirmation {
  readonly assertCurrent: () => void;
  readonly release: () => void;
}

const refused = (): DaemonAgentTurnRefusedError =>
  new DaemonAgentTurnRefusedError(DAEMON_CODEX_PERSISTENT_MESSAGE);

async function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const limit = AbortSignal.any([
    signal,
    AbortSignal.timeout(CODEX_ACCOUNT_MODELS_TIMEOUT_MS),
  ]);
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(refused());
    if (limit.aborted) return stop();
    limit.addEventListener('abort', stop, { once: true });
    work
      .then(resolve, reject)
      .finally(() => limit.removeEventListener('abort', stop));
  });
}

export async function confirmCodexPersistentEffort(
  runtime: Pick<CodexRuntimeService, 'admin'>,
  turn: {
    readonly model: string;
    readonly native: boolean;
    readonly profile: CodexSpawnProfileRequest;
    readonly signal: AbortSignal;
  },
  now: () => number = Date.now,
): Promise<CodexPersistentConfirmation> {
  if (!turn.native) throw refused();
  const admin = runtime.admin();
  let accountChanged = false;
  const release = admin.onAccountUpdated(() => {
    accountChanged = true;
  }, turn.profile);
  try {
    const listed = await within(
      listCodexAccountModels(admin, turn.profile),
      turn.signal,
    );
    const fetchedAt = now();
    const assertCurrent = (): void => {
      const supported = supportsCodexPersistentEffort(
        {
          generation: 0,
          status: listed.models.length > 0 ? 'ready' : 'unknown',
          fetchedAt,
          expiresAt: fetchedAt + CODEX_SPEED_CATALOG_TTL_MS,
          truncated: listed.truncated,
          models: listed.models,
          denials: [],
        },
        {
          modelSelection: 'explicit',
          runtimeModel: turn.model,
          modelSource: 'codex-managed',
          harness: 'codex',
          routeProfile: 'codex-native',
        },
        now(),
      );
      if (accountChanged || !supported) throw refused();
    };
    assertCurrent();
    return { assertCurrent, release };
  } catch (error) {
    release();
    throw error instanceof DaemonAgentTurnRefusedError ? error : refused();
  }
}

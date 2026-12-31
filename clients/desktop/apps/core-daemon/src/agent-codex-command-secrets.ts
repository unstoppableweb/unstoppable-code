import { randomUUID } from 'node:crypto';
import {
  isCodexCommandSecretName,
  type ChatSecretPresenceScope,
} from '@canopy/core-runtime/node/agent/secrets';
import type { DaemonTurnSecrets } from './agent-secret-turn-guard';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import { daemonTurnPrompt } from './chat-turn-prompt-facts';
import { AGENT_SECRET_LAUNCH_TTL_MS } from '@canopy/core-runtime/node/agent/host-requests';
import { startsAsTyped, type DaemonTurnStarter } from './chat-turn-starter';

type Env = Readonly<Record<string, string>>;

function unavailable(): never {
  throw new Error('Saved secrets are unavailable.');
}

export async function openCodexCommandSecrets(
  { guard, app }: DaemonTurnSecrets,
  chat: ChatSecretPresenceScope,
  cwd: string,
  turn: { turnRunId: string; signal: AbortSignal },
  starter?: () => Promise<DaemonTurnStarter>,
): Promise<{ env: Env; signal: AbortSignal; close(): void } | null> {
  if (
    daemonTurnPrompt(turn.turnRunId)?.withoutSecrets ||
    isDaemonScopedRun(turn.turnRunId)
  )
    return null;
  if (!guard.isLoaded()) return unavailable();
  if (!guard.valuesToHide(chat, cwd).length) return null;
  if (!guard.covers(chat)) return unavailable();
  const nothingOfItsOwn = async (): Promise<null> =>
    (await guard.chatHasNoSavedSecrets(chat)) && guard.covers(chat)
      ? null
      : unavailable();
  if (
    daemonTurnPrompt(turn.turnRunId)?.fromDevice ||
    !guard.current() ||
    !app.supportsCodexAmbient?.()
  )
    return nothingOfItsOwn();
  const source = await starter?.();
  if (!source || source === 'unknown') return nothingOfItsOwn();
  if (!startsAsTyped(source)) return null;
  const launchId = randomUUID();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, turn.signal]);
  let deliver: (value: Env | null) => void = () => undefined;
  const pending = new Promise<Env | null>((resolve) => {
    deliver = resolve;
  });
  let attached = false;
  const close = (): void => controller.abort();
  const off = guard.watchCodex({
    chat,
    cwd,
    launchId,
    lost: close,
    give: (values) => {
      if (attached) return close();
      const env: Record<string, string> = {};
      for (const entry of values) {
        if (
          !isCodexCommandSecretName(entry.name) ||
          entry.value.includes('\0') ||
          Object.prototype.hasOwnProperty.call(env, entry.name)
        )
          return close();
        env[entry.name] = entry.value;
      }
      attached = true;
      deliver(env);
    },
  });
  const timer = setTimeout(close, 10_000);
  const cleanup = (): void => {
    clearTimeout(timer);
    off();
    deliver(null);
  };
  signal.addEventListener('abort', cleanup, { once: true });
  if (signal.aborted || !guard.current() || !guard.covers(chat)) {
    cleanup();
    return unavailable();
  }
  void app
    .call(
      chat,
      { op: 'ambient.codex', launchId },
      signal,
      AGENT_SECRET_LAUNCH_TTL_MS,
    )
    .then((answer) => {
      if (!attached && answer.outcome === 'done') deliver(null);
      else close();
    }, close);
  const env = await pending;
  clearTimeout(timer);
  if (signal.aborted) return unavailable();
  if (!env) {
    close();
    return null;
  }
  return { env, signal, close };
}

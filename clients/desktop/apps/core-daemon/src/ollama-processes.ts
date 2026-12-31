import { setTimeout as delay } from 'node:timers/promises';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { OllamaProcessControl } from '@canopy/core-runtime/node/ollama';
import { hostSupervision } from './agent-process-records';

const STOP_WAIT_MS = 5_000;
const STOP_POLL_MS = 100;

function sendSignal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (typeof error !== 'object' || error === null) throw error;
    if (Reflect.get(error, 'code') !== 'ESRCH') throw error;
  }
}

export function createDaemonOllamaProcesses(): OllamaProcessControl {
  const os = hostPlatformOperatingSystem();
  let services: ReturnType<typeof hostSupervision> | undefined;
  const supervision = (): ReturnType<typeof hostSupervision> =>
    (services ??= hostSupervision(os));
  const killTree = async (pid: number): Promise<void> => {
    await supervision().killProcessTree({ pid, mode: 'force' });
  };

  return {
    startIdentity: async (pid) => {
      const found = await supervision().inspectProcess({ pid });
      return found.state === 'running' ? found.startIdentity : null;
    },
    end: async ({ pid, startIdentity }) => {
      const holder = async (): Promise<'ours' | 'gone' | 'unconfirmed'> => {
        const found = await supervision().inspectProcess({ pid });
        if (found.state === 'unverifiable') return 'unconfirmed';
        return found.state === 'running' &&
          found.startIdentity === startIdentity
          ? 'ours'
          : 'gone';
      };
      const settle = async (): Promise<'ours' | 'gone' | 'unconfirmed'> => {
        const deadline = performance.now() + STOP_WAIT_MS;
        for (;;) {
          const state = await holder();
          if (state !== 'ours' || performance.now() >= deadline) return state;
          await delay(STOP_POLL_MS);
        }
      };
      let state = await holder();
      for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        if (state !== 'ours') break;
        if (os === 'win32') await killTree(pid);
        else sendSignal(pid, signal);
        state = await settle();
      }
      return state === 'gone';
    },
    killTree,
  };
}

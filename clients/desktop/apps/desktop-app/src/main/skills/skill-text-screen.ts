import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ResponderRefusedError } from './skill-host-responder-protocol';

const SCREEN_DEADLINE_MS = 15_000;
const MAX_ACTIVE_SCREENS = 4;

export type SkillTextScreen = (
  rawSkill: string,
  signal: AbortSignal,
) => Promise<void>;

function isAccepted(reply: unknown): boolean {
  return (
    typeof reply === 'object' &&
    reply !== null &&
    'ok' in reply &&
    reply.ok === true
  );
}

export function createSkillTextScreen(options: {
  readonly workerPath: string;
  readonly deadlineMs?: number;
}): SkillTextScreen {
  const { workerPath, deadlineMs = SCREEN_DEADLINE_MS } = options;
  const waiting: Array<() => void> = [];
  let active = 0;

  const pump = (): void => {
    while (active < MAX_ACTIVE_SCREENS) {
      const start = waiting.shift();
      if (!start) return;
      start();
    }
  };

  return (rawSkill, signal) =>
    new Promise((resolve, reject) => {
      let worker: Worker | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;

      const settle = (refusal?: 'denied' | 'expired'): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const index = waiting.indexOf(start);
        if (index >= 0) waiting.splice(index, 1);
        void worker?.terminate().catch(() => undefined);
        if (refusal) reject(new ResponderRefusedError(refusal));
        else resolve();
      };
      const onAbort = (): void => settle('expired');
      const start = (): void => {
        active += 1;
        timer = setTimeout(() => settle('denied'), deadlineMs);
        try {
          worker = new Worker(workerPath, {
            name: 'skill-text-screen',
            workerData: rawSkill,
            resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 1 },
          });
        } catch {
          active -= 1;
          settle('denied');
          return;
        }
        worker.once('message', (reply: unknown) =>
          settle(isAccepted(reply) ? undefined : 'denied'),
        );
        worker.once('messageerror', () => settle('denied'));
        worker.on('error', () => settle('denied'));
        worker.once('exit', () => {
          settle('denied');
          active -= 1;
          pump();
        });
      };

      if (signal.aborted) {
        settle('expired');
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      waiting.push(start);
      pump();
    });
}

export const screenSkillText = createSkillTextScreen({
  workerPath: join(__dirname, 'skill-text-screen-worker.js'),
});

import { createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type { DeltaJournalBoundary } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import { STEPS, openAt, scope } from './chat-r0-commit-workload';

const root = process.env.R0_WRITER_ROOT ?? '';
const socketPath = process.env.R0_WRITER_SOCKET ?? '';
const pauseStep = process.env.R0_PAUSE_STEP;
const pauseAt = process.env.R0_PAUSE_AT;
if (!root || !socketPath)
  throw new Error('R0 child writer: missing root or socket');

let current = '';
const repository = openAt(
  root,
  'format 4',
  async (point: DeltaJournalBoundary): Promise<void> => {
    if (current !== pauseStep || point !== pauseAt) return;
    process.stdout.write(`paused ${point}\n`);
    await new Promise<never>(() => undefined);
  },
);

let chain: Promise<void> = Promise.resolve();

function serve(socket: Socket): void {
  const lines = createInterface({ input: socket });
  lines.on('line', (line) => {
    const request: unknown = JSON.parse(line);
    const step =
      typeof request === 'object' && request !== null && 'step' in request
        ? request.step
        : undefined;
    if (typeof step !== 'number' || !STEPS[step])
      throw new Error(`R0 child writer: invalid request ${line}`);
    chain = chain.then(async (): Promise<void> => {
      const work = STEPS[step];
      current = work.id;
      const commit = await repository.transact(
        scope,
        work.mutations,
        work.options,
      );
      socket.write(
        `${JSON.stringify({ step, revision: commit.revision, applied: commit.applied })}\n`,
      );
    });
  });
}

createServer(serve).listen(socketPath, () => {
  process.stdout.write('ready\n');
});

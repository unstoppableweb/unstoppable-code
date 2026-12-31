import type { TerminalClient, TerminalShellSpawnArgs } from '@canopy/app-core';
import type { TerminalSession } from '@canopy/protocol/terminal';
import { beginTerminalPlacement } from '@canopy/app-state/terminal';

export type TerminalRunStage = 'hydrate' | 'spawn' | 'reveal' | 'write';

export class TerminalRunError extends Error {
  readonly stage: TerminalRunStage;
  readonly session: TerminalSession | null;
  declare readonly cause: unknown;

  constructor(
    stage: TerminalRunStage,
    session: TerminalSession | null,
    cause: unknown,
  ) {
    super(
      cause instanceof Error && cause.message
        ? cause.message
        : `Terminal ${stage} failed`,
    );
    this.name = 'TerminalRunError';
    this.stage = stage;
    this.session = session;
    this.cause = cause;
  }
}

export interface RunCommandInTerminalOptions {
  readonly client: Pick<TerminalClient, 'command'>;
  readonly spawn: Omit<TerminalShellSpawnArgs, 'relativeCwd'> & {
    readonly relativeCwd?: string | null;
  };
  readonly command: string;
  readonly hydrate?: () => Promise<void>;
  readonly reveal?: (session: TerminalSession) => void;
  readonly idempotencyKey?: string;
}

export function terminalSubmission(command: string): string {
  return `${command.replace(/[\r\n]+$/, '')}\n`;
}

export async function runCommandInTerminal({
  client,
  spawn,
  command,
  hydrate,
  reveal,
  idempotencyKey,
}: RunCommandInTerminalOptions): Promise<TerminalSession> {
  if (hydrate) {
    try {
      await hydrate();
    } catch (error) {
      throw new TerminalRunError('hydrate', null, error);
    }
  }
  const { relativeCwd, ...rest } = spawn;
  let session: TerminalSession;
  const endPlacement = beginTerminalPlacement(
    spawn.projectId,
    spawn.worktreeId,
  );
  try {
    try {
      session = await client.command('terminal.spawn', {
        ...rest,
        ...(relativeCwd ? { relativeCwd } : {}),
      });
    } catch (error) {
      throw new TerminalRunError('spawn', null, error);
    }
    if (reveal) {
      try {
        reveal(session);
      } catch (error) {
        throw new TerminalRunError('reveal', session, error);
      }
    }
  } finally {
    endPlacement();
  }
  try {
    await client.command('terminal.write', {
      terminalId: session.id,
      data: terminalSubmission(command),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  } catch (error) {
    throw new TerminalRunError('write', session, error);
  }
  return session;
}

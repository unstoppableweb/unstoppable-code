import type { PlatformProcessInspection } from '../../../platform/platform-services';

export interface AgentSettingsWriter {
  readonly process: {
    readonly pid: number;
    readonly startIdentity: string;
  } | null;
  readonly contained: boolean;
  readonly boot: string | null;
  readonly ended: boolean;
  readonly followsOthers: boolean;
}

export type StepCommands = 'nothing ran' | 'over' | 'running';

export interface WriterNow {
  readonly commands?: StepCommands;
  readonly boot: string | null;
  readonly isFolderGone: boolean;
  readonly inspect: (request: {
    readonly pid: number;
  }) => Promise<PlatformProcessInspection>;
}

async function isProcessGone(
  { process }: AgentSettingsWriter,
  inspect: WriterNow['inspect'],
): Promise<boolean> {
  if (!process) return false;
  const found = await inspect({ pid: process.pid });
  return (
    found.state === 'absent' ||
    (found.state === 'running' && found.startIdentity !== process.startIdentity)
  );
}

export async function waitsForRestart(
  writer: AgentSettingsWriter,
  inspect: WriterNow['inspect'],
): Promise<boolean> {
  return (
    (!writer.contained || !writer.process) &&
    (writer.ended || (await isProcessGone(writer, inspect)))
  );
}

export async function mayClose(
  writer: AgentSettingsWriter,
  { commands, boot, isFolderGone, inspect }: WriterNow,
): Promise<boolean> {
  if (commands === 'nothing ran' && !writer.followsOthers) return true;
  if (writer.boot !== null && boot !== null && writer.boot !== boot)
    return true;
  if (writer.contained && commands === 'over') return true;
  const isGone = await isProcessGone(writer, inspect);
  if (writer.contained && isGone) return true;
  return isFolderGone && (isGone || writer.ended || commands !== undefined);
}

export const joinWriters = (
  writer: AgentSettingsWriter,
  waiting: AgentSettingsWriter,
): AgentSettingsWriter => ({
  ...writer,
  contained: false,
  boot: writer.boot === waiting.boot ? writer.boot : null,
  followsOthers: true,
});

import { readdir, readFile } from 'node:fs/promises';

export interface LinuxProcessRow {
  readonly pid: number;
  readonly parentPid: number;
  readonly command: string;
}

const MAX_DIRECT_COMMAND_LENGTH = 65_536;

export async function listLinuxProcesses(
  readWithPs: (pidOutput: string) => Promise<readonly LinuxProcessRow[]>,
): Promise<LinuxProcessRow[]> {
  const rows: LinuxProcessRow[] = [];
  const uncertainPids: string[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const row = await readPlainProcess(entry).catch(() => undefined);
    if (row) rows.push(row);
    else uncertainPids.push(entry);
  }
  if (uncertainPids.length > 0) {
    rows.push(...(await readWithPs(uncertainPids.join('\n'))));
  }
  return rows.sort((left, right) => left.pid - right.pid);
}

async function readPlainProcess(
  pid: string,
): Promise<LinuxProcessRow | undefined> {
  const stat = await readFile(`/proc/${pid}/stat`, 'latin1');
  const commandLine = await readFile(`/proc/${pid}/cmdline`, 'latin1');
  const nameEnd = stat.lastIndexOf(')');
  const name = stat.slice(stat.indexOf('(') + 1, nameEnd);
  const [state, parentPid] = stat.slice(nameEnd + 2).split(' ');
  if (nameEnd < 0 || !/^\d+$/.test(parentPid ?? '')) return undefined;
  const row = { pid: Number(pid), parentPid: Number(parentPid) };

  if (commandLine === '') {
    if (!/^[ -~]+$/.test(name) || /^[ZXx]$/.test(state)) return undefined;
    return { ...row, command: `[${name}]` };
  }
  if (commandLine.length > MAX_DIRECT_COMMAND_LENGTH) return undefined;
  const text = commandLine.split('\0').join(' ');
  const command = text.trim();
  if (!command || !/^[ -~]+$/.test(text)) return undefined;
  return { ...row, command };
}

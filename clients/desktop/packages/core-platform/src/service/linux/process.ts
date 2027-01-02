import { readdir, readFile, readlink } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import type {
  ServiceProcesses,
  ServiceTreeUser,
} from '@canopy/core-runtime/node/service/backend';
import { errorCode } from '@canopy/core-runtime/node/service/layout';

type ProcessUnit =
  | { readonly kind: 'unit'; readonly name: string }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unread' };

function cgroupUnit(text: string): string | null {
  const lines = text.split('\n');
  for (const line of [
    lines.find((entry) => entry.startsWith('0::')),
    lines.find((entry) => entry.includes(':name=systemd:')),
  ]) {
    const unit = line?.slice(line.lastIndexOf('/') + 1).trim();
    if (unit !== undefined && unit !== '') return unit;
  }
  return null;
}

async function unitOfProcess(pid: number): Promise<ProcessUnit> {
  if (!Number.isInteger(pid) || pid <= 0) return { kind: 'unread' };
  let code: unknown;
  const text = await readFile(`/proc/${String(pid)}/cgroup`, 'utf8').catch(
    (error: unknown) => {
      code =
        typeof error === 'object' && error !== null
          ? Reflect.get(error, 'code')
          : undefined;
      return null;
    },
  );
  if (text !== null) {
    const name = cgroupUnit(text);
    return name === null ? { kind: 'unread' } : { kind: 'unit', name };
  }
  if (code !== 'ENOENT' && code !== 'ESRCH') return { kind: 'unread' };
  const procMounted = await readFile('/proc/self/cgroup', 'utf8').then(
    () => true,
    () => false,
  );
  return procMounted ? { kind: 'gone' } : { kind: 'unread' };
}

const GONE_CODES = new Set<unknown>(['ENOENT', 'ESRCH']);
const DENIED_CODES = new Set<unknown>(['EACCES', 'EPERM']);

async function processExecutable(
  pid: string,
  orCommand: boolean,
): Promise<string | null> {
  try {
    const executable = await readlink(`/proc/${pid}/exe`);
    return executable.replace(/ \(deleted\)$/, '');
  } catch (error) {
    const code = errorCode(error);
    if (!orCommand || GONE_CODES.has(code)) return null;
    if (!DENIED_CODES.has(code)) throw error;
  }
  try {
    const command = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    const program = command.split('\0')[0] ?? '';
    return isAbsolute(program) ? normalize(program) : null;
  } catch (error) {
    const code = errorCode(error);
    if (GONE_CODES.has(code) || DENIED_CODES.has(code)) return null;
    throw error;
  }
}

async function procExecutables(
  orCommand: boolean,
): Promise<readonly ServiceTreeUser[]> {
  const entries = await readdir('/proc').catch(() => []);
  const found: ServiceTreeUser[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const executable = await processExecutable(entry, orCommand);
    if (executable !== null) found.push({ pid: Number(entry), executable });
  }
  return found;
}

export const LINUX_PROCESSES: ServiceProcesses = {
  executables: () => procExecutables(false),
  executablesOrCommands: () => procExecutables(true),
  host: async (ref, pid) => {
    const unit = await unitOfProcess(pid);
    if (unit.kind !== 'unit') return unit.kind;
    return unit.name === ref.name ? 'service' : 'other';
  },
};

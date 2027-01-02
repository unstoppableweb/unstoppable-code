import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ServiceOs } from './backend';
import { hasServiceMembers, serviceFolderAt } from './install-tree';
import { errorCode, isServiceOwnEntryName } from './layout';
import type { ServiceMember } from './members';

export interface ServiceArchiveEntry {
  readonly path: string;
  readonly type: string;
  readonly mode?: number;
}

export type ServiceArchiveLister = (options: {
  readonly input: AsyncIterable<Uint8Array>;
  readonly strict: true;
  readonly filter: (path: string, entry: ServiceArchiveEntry) => boolean;
  readonly onEntry: (
    entry: ServiceArchiveEntry & { readonly body: ReadableStream<Uint8Array> },
  ) => Promise<void>;
}) => Promise<void>;

export class ServiceArchiveError extends Error {
  override readonly name = 'ServiceArchiveError';
}

function memberName(raw: string, directory: boolean): string | null {
  const name = directory && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (
    name === '' ||
    name.startsWith('/') ||
    /^[a-z]:/i.test(name) ||
    name.includes('\\') ||
    [...name].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    }) ||
    name.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    return null;
  return name;
}

function modeText(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

function modeRefusal(
  name: string,
  directory: boolean,
  mode: number,
  executable: boolean,
): string | null {
  if ((mode & 0o022) !== 0)
    return `The archive lets other accounts change ${name}.`;
  if ((mode & 0o7000) !== 0)
    return `The archive gives ${name} special permissions (mode ${modeText(mode)}).`;
  if ((directory || executable) && mode !== 0o755)
    return `The archive gives ${name} mode ${modeText(mode)}, and a release gives it 0755.`;
  if (!directory && (mode & 0o444) !== 0o444)
    return `The archive gives ${name} mode ${modeText(mode)}, so not every account can read it.`;
  return null;
}

function entryKindText(type: string): string {
  switch (type) {
    case 'Link':
      return 'a hard link';
    case 'SymbolicLink':
      return 'a symbolic link';
    case 'CharacterDevice':
    case 'BlockDevice':
      return 'a device';
    case 'FIFO':
      return 'a named pipe';
    default:
      return `an entry of type ${type}`;
  }
}

async function* bodyChunks(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) return;
      yield result.value;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function extractServiceArchive(options: {
  readonly archive: fs.FileHandle;
  readonly destination: string;
  readonly os: ServiceOs;
  readonly members: readonly ServiceMember[];
  readonly list: ServiceArchiveLister;
}): Promise<void> {
  const { destination, members } = options;
  const programs = new Set(
    members.filter(({ kind }) => kind === 'program').map(({ name }) => name),
  );
  const found: { refusal: string | null } = { refusal: null };
  const refuse = (reason: string): false => {
    found.refusal ??= reason;
    return false;
  };
  await options.list({
    input: options.archive.createReadStream({ start: 0, autoClose: false }),
    strict: true,
    filter: (raw, entry) => {
      if (found.refusal !== null) return false;
      const directory = entry.type === 'Directory';
      if (!directory && entry.type !== 'File')
        return refuse(
          `The archive's ${JSON.stringify(raw)} is ${entryKindText(entry.type)}, and a release holds only files and folders.`,
        );
      const name = memberName(raw, directory);
      if (name === null)
        return refuse(
          `The archive holds ${JSON.stringify(raw)}, a name that isn't safe to extract.`,
        );
      if (isServiceOwnEntryName(name.split('/')[0] ?? ''))
        return refuse(
          `The archive holds ${JSON.stringify(raw)}, a name the service keeps for its own records.`,
        );
      const mode = entry.mode ?? 0;
      const modeProblem = modeRefusal(
        name,
        directory,
        mode,
        programs.has(name),
      );
      if (modeProblem !== null) return refuse(modeProblem);
      return true;
    },
    onEntry: async (entry) => {
      if (found.refusal !== null) return;
      const directory = entry.type === 'Directory';
      const name = memberName(entry.path, directory);
      if (name === null) return;
      const target = path.join(destination, ...name.split('/'));
      const mode = (entry.mode ?? 0) & 0o777;
      await fs
        .mkdir(path.dirname(target), { recursive: true, mode: 0o755 })
        .catch((error: unknown) => {
          const code = errorCode(error);
          if (code !== 'EEXIST' && code !== 'ENOTDIR') throw error;
          throw new ServiceArchiveError(
            `The archive puts ${name} under a file rather than a folder.`,
          );
        });
      if (directory) {
        const existing = await fs.lstat(target).catch(() => null);
        if (existing === null) await fs.mkdir(target, { mode });
        else if (!existing.isDirectory())
          throw new ServiceArchiveError(`The archive holds ${name} twice.`);
        await fs.chmod(target, mode);
        return;
      }
      const output = await fs
        .open(target, 'wx', mode)
        .catch((error: unknown) => {
          if (errorCode(error) !== 'EEXIST') throw error;
          throw new ServiceArchiveError(`The archive holds ${name} twice.`);
        });
      try {
        await output.chmod(mode);
        await pipeline(bodyChunks(entry.body), output.createWriteStream());
      } finally {
        await output.close().catch(() => undefined);
      }
    },
  });
  if (found.refusal !== null) throw new ServiceArchiveError(found.refusal);
  if (
    !(await hasServiceMembers(
      serviceFolderAt(destination, options.os),
      members,
    ))
  )
    throw new ServiceArchiveError(
      'The archive is missing the daemon or its companions.',
    );
}

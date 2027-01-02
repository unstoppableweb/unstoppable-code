import { readFile } from 'node:fs/promises';
import type { PosixFolderLookups } from '../posix-folders';
import type { ServiceCommandRunner } from '../system-commands';

function accountRows(text: string): string[][] {
  return text
    .split('\n')
    .map((line) => line.split(':'))
    .filter((fields) => fields.length >= 4);
}

const readPasswdFile = (): Promise<string | null> =>
  readFile('/etc/passwd', 'utf8').catch(() => null);

export function linuxFolderLookups(
  run: ServiceCommandRunner,
  readPasswd: () => Promise<string | null> = readPasswdFile,
): PosixFolderLookups {
  return {
    groupMembers: async (gid) => {
      const result = await run('getent', ['group', String(gid)]);
      if (result.code !== 0) return null;
      const rows = accountRows(result.stdout).filter(
        (fields) => Number(fields[2]) === gid,
      );
      if (rows.length === 0) return null;
      return rows.flatMap((fields) =>
        (fields[3] ?? '')
          .split(',')
          .map((member) => member.trim())
          .filter((member) => member !== ''),
      );
    },
    primaryUsers: async (gid) => {
      const passwd = await readPasswd();
      return passwd === null
        ? null
        : accountRows(passwd)
            .filter((fields) => Number(fields[3]) === gid)
            .map((fields) => Number(fields[2]));
    },
    extendedAcl: async (folder) => {
      const result = await run('getfacl', [
        '--skip-base',
        '--absolute-names',
        '--',
        folder,
      ]);
      return result.code !== 0 || result.stdout.trim() !== '';
    },
  };
}

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import type { CanopyControlConnectionIdentity } from '@canopy/core-runtime/node';

type LivingPeer = NonNullable<CanopyControlConnectionIdentity['livingPeer']>;

export interface CliLoginReads {
  readonly process: (path: string) => string | null;
  readonly rootOwned: (path: string) => string | null;
}

export type CliLoginSessionCheck = (
  connection: Pick<
    CanopyControlConnectionIdentity,
    'owner' | 'peer' | 'window' | 'livingPeer'
  >,
) => boolean;

const LOGIN_SERVICES: ReadonlySet<string> = new Set(['sshd', 'login']);
const GROUP_OR_OTHERS_WRITE = 0o022;
const START_TIME_FIELD_AFTER_NAME = 19;

function contentOf(path: string, rootOnly: boolean): string | null {
  let file: number | undefined;
  try {
    file = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(file);
    if (!stat.isFile()) return null;
    if (
      rootOnly &&
      (stat.uid !== 0 || (stat.mode & GROUP_OR_OTHERS_WRITE) !== 0)
    )
      return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

export const LINUX_CLI_LOGIN_READS: CliLoginReads = {
  process: (path) => contentOf(path, false),
  rootOwned: (path) => contentOf(path, true),
};

function startTimeOf(stat: string | null): string | null {
  if (stat === null) return null;
  const nameEnd = stat.lastIndexOf(')');
  if (nameEnd < 0) return null;
  const value = stat.slice(nameEnd + 2).split(' ')[START_TIME_FIELD_AFTER_NAME];
  return value !== undefined && /^\d+$/.test(value) ? value : null;
}

function onlyValue(record: string, key: string): string | null {
  const found = record
    .split('\n')
    .filter((line) => line.startsWith(`${key}=`))
    .map((line) => line.slice(key.length + 1));
  return found.length === 1 ? (found[0] ?? null) : null;
}

export function createCliLoginSessionCheck(options: {
  readonly service: boolean;
  readonly uid: number | undefined;
  readonly reads?: CliLoginReads;
}): CliLoginSessionCheck {
  const { service, uid, reads = LINUX_CLI_LOGIN_READS } = options;
  const refused = new WeakSet<LivingPeer>();
  const user = `/user\\.slice/user-${String(uid)}\\.slice`;
  const serviceGroup = new RegExp(
    `^0::${user}/user@${String(uid)}\\.service/[^\\n]+\\n?$`,
  );
  const loginGroup = new RegExp(
    `^0::${user}/session-([A-Za-z0-9]+)\\.scope(?:/[^\\n]*)?\\n?$`,
  );

  const inLoginSession = (livingPeer: LivingPeer): boolean => {
    const connected = livingPeer();
    if (connected === null || connected.uid !== uid) return false;
    const folder = `/proc/${String(connected.pid)}`;
    const started = startTimeOf(reads.process(`${folder}/stat`));
    if (started === null) return false;
    if (!serviceGroup.test(reads.process('/proc/self/cgroup') ?? ''))
      return false;
    const session = loginGroup.exec(
      reads.process(`${folder}/cgroup`) ?? '',
    )?.[1];
    if (session === undefined) return false;
    const record = reads.rootOwned(`/run/systemd/sessions/${session}`);
    if (
      record === null ||
      onlyValue(record, 'UID') !== String(uid) ||
      onlyValue(record, 'CLASS') !== 'user' ||
      onlyValue(record, 'SCOPE') !== `session-${session}.scope` ||
      !LOGIN_SERVICES.has(onlyValue(record, 'SERVICE') ?? '')
    )
      return false;
    const still = livingPeer();
    return (
      still !== null &&
      still.pid === connected.pid &&
      still.uid === uid &&
      startTimeOf(reads.process(`${folder}/stat`)) === started
    );
  };

  return ({ owner, peer, window, livingPeer }) => {
    if (
      !service ||
      uid === undefined ||
      owner ||
      peer ||
      window !== null ||
      livingPeer === undefined ||
      refused.has(livingPeer)
    )
      return false;
    let allowed = false;
    try {
      allowed = inLoginSession(livingPeer);
    } catch {}
    if (!allowed) refused.add(livingPeer);
    return allowed;
  };
}

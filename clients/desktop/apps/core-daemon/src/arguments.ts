import { isAbsolute } from 'node:path';
import type { CanopyRuntimeMode } from '@canopy/protocol';
import type {
  CanopyAgentCustodyMode,
  CanopyAgentCustodySide,
} from '@canopy/protocol/canopy-core';
import { EXIT_RECORD_FLAG } from './exit-record';

export interface CanopyDaemonArguments {
  readonly dataRoot: string;
  readonly runtimeMode: CanopyRuntimeMode;
  readonly migrationChannel?: boolean;
  readonly w5Recovery?: string;
  readonly w5Host?: true;
  readonly splitWorker?: true;
  readonly lifetime?: 'service';
  readonly agentCustody?: CanopyAgentCustodyMode;
}

export type DaemonLifetimeMode = 'service' | 'session';

export function daemonLifetimeMode(
  options: Pick<CanopyDaemonArguments, 'lifetime'>,
): DaemonLifetimeMode {
  return options.lifetime ?? 'session';
}

export function agentCustodyMode(
  options: Pick<CanopyDaemonArguments, 'agentCustody' | 'lifetime'>,
): CanopyAgentCustodyMode {
  if (options.lifetime === 'service' && options.agentCustody === 'desktop')
    throw new CanopyDaemonUsageError(
      '--lifetime service cannot combine with --agent-custody desktop.',
    );
  return (
    options.agentCustody ??
    (daemonLifetimeMode(options) === 'service' ? 'shared' : 'desktop')
  );
}

export function custodySides(mode: CanopyAgentCustodyMode): {
  readonly chats: CanopyAgentCustodySide;
  readonly runs: CanopyAgentCustodySide;
} {
  return mode === 'shared'
    ? { chats: 'desktop', runs: 'daemon' }
    : { chats: mode, runs: mode };
}

export interface ParsedCanopyDaemonArguments extends CanopyDaemonArguments {
  readonly closureReceipt?: boolean;
  readonly gitReceipt?: boolean;
  readonly profile?: 'worker';
}

export class CanopyDaemonUsageError extends Error {}

const RUNTIME_MODES: readonly string[] = ['prod', 'rc', 'dev'];
const AGENT_CUSTODY_MODES: readonly CanopyAgentCustodyMode[] = [
  'desktop',
  'daemon',
];
const FLAGS: readonly string[] = [
  '--data-root',
  '--runtime-mode',
  '--closure-receipt',
  '--git-receipt',
  '--w5-host',
  '--w5-recovery',
  '--split-worker',
  '--profile',
  '--lifetime',
  '--agent-custody',
  EXIT_RECORD_FLAG,
];
const FLAG_NAME = /^--[a-z][a-z-]{0,31}$/;

function isRuntimeMode(value: string): value is CanopyRuntimeMode {
  return RUNTIME_MODES.includes(value);
}

function requestsReceipt(
  values: ReadonlyMap<string, string>,
  name: string,
): boolean {
  const value = values.get(name);
  if (value !== undefined && value !== 'v1')
    throw new CanopyDaemonUsageError(`${name} must be v1.`);
  return value !== undefined;
}

export function parseCanopyDaemonArguments(
  argv: readonly string[],
): ParsedCanopyDaemonArguments {
  const values = new Map<string, string>();
  let migrationChannel = false;
  for (let index = 0; index < argv.length;) {
    if (argv[index] === '--migration-channel') {
      if (migrationChannel)
        throw new CanopyDaemonUsageError(
          '--migration-channel may appear only once.',
        );
      migrationChannel = true;
      index += 1;
      continue;
    }
    const name = argv[index];
    const value = argv[index + 1];
    if (name === undefined || !FLAGS.includes(name))
      throw new CanopyDaemonUsageError(
        FLAG_NAME.test(name ?? '')
          ? `Unknown argument: ${name}`
          : 'Unknown argument.',
      );
    if (values.has(name))
      throw new CanopyDaemonUsageError(`${name} may appear only once.`);
    if (value === undefined || value === '' || value.startsWith('--'))
      throw new CanopyDaemonUsageError(`${name} requires a value.`);
    values.set(name, value);
    index += 2;
  }
  const dataRoot = values.get('--data-root');
  const runtimeMode = values.get('--runtime-mode');
  if (dataRoot === undefined)
    throw new CanopyDaemonUsageError('--data-root is required.');
  if (runtimeMode === undefined || !isRuntimeMode(runtimeMode))
    throw new CanopyDaemonUsageError(
      '--runtime-mode must be prod, rc, or dev.',
    );
  const closureReceipt = requestsReceipt(values, '--closure-receipt');
  const gitReceipt = requestsReceipt(values, '--git-receipt');
  const w5Host = requestsReceipt(values, '--w5-host');
  const splitWorker = requestsReceipt(values, '--split-worker');
  const profile = values.get('--profile');
  const w5Recovery = values.get('--w5-recovery');
  const custody = values.get('--agent-custody');
  const agentCustody = AGENT_CUSTODY_MODES.find((mode) => mode === custody);
  if (custody !== undefined && agentCustody === undefined)
    throw new CanopyDaemonUsageError(
      '--agent-custody must be desktop or daemon.',
    );
  if (w5Recovery !== undefined && !/^[a-f0-9]{24}$/.test(w5Recovery))
    throw new CanopyDaemonUsageError(
      '--w5-recovery requires a private invocation id.',
    );
  const lifetime = values.get('--lifetime');
  if (
    lifetime !== undefined &&
    lifetime !== 'service' &&
    lifetime !== 'session'
  )
    throw new CanopyDaemonUsageError('--lifetime must be service or session.');
  const service = lifetime === 'service';
  const exitRecord = values.get(EXIT_RECORD_FLAG);
  if (exitRecord !== undefined && !service)
    throw new CanopyDaemonUsageError(
      `${EXIT_RECORD_FLAG} requires --lifetime service.`,
    );
  if (exitRecord !== undefined && !isAbsolute(exitRecord))
    throw new CanopyDaemonUsageError(
      `${EXIT_RECORD_FLAG} must be an absolute path.`,
    );
  agentCustodyMode({
    ...(service && { lifetime: 'service' }),
    ...(agentCustody && { agentCustody }),
  });
  if (
    w5Recovery &&
    (migrationChannel ||
      closureReceipt ||
      gitReceipt ||
      w5Host ||
      splitWorker ||
      profile ||
      lifetime !== undefined ||
      agentCustody !== undefined)
  )
    throw new CanopyDaemonUsageError(
      '--w5-recovery cannot combine with other modes.',
    );
  if (profile !== undefined && profile !== 'worker')
    throw new CanopyDaemonUsageError('--profile must be worker.');
  const qualified =
    migrationChannel ||
    closureReceipt ||
    gitReceipt ||
    w5Host ||
    splitWorker ||
    lifetime !== undefined ||
    agentCustody !== undefined;
  if (profile !== undefined && qualified)
    throw new CanopyDaemonUsageError('--profile worker takes no other flags.');
  if (splitWorker && (w5Host || gitReceipt || service))
    throw new CanopyDaemonUsageError(
      '--split-worker cannot combine with --w5-host, --git-receipt, or --lifetime service.',
    );
  if (splitWorker && agentCustody === 'daemon')
    throw new CanopyDaemonUsageError(
      '--split-worker cannot combine with --agent-custody daemon.',
    );
  return {
    dataRoot,
    runtimeMode,
    ...(migrationChannel && { migrationChannel: true }),
    ...(w5Recovery && { w5Recovery }),
    ...(closureReceipt && { closureReceipt }),
    ...(gitReceipt && { gitReceipt }),
    ...(w5Host && { w5Host: true }),
    ...(splitWorker && { splitWorker: true }),
    ...(profile !== undefined && { profile }),
    ...(service && { lifetime: 'service' }),
    ...(agentCustody !== undefined && { agentCustody }),
  };
}

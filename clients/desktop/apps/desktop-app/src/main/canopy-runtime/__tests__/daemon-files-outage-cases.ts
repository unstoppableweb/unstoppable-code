import { CanopyClientError } from '@canopy/core-client';
import {
  DAEMON_LEASE_FENCED_MESSAGES,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { WORKTREE_IDS } from '../../../../../core-daemon/src/__tests__/filesystem-fixtures';
import type { DaemonFilesOperation } from '../daemon-files-route';
import { markUnreachable } from '../electron-daemon-connection';
import {
  FakeSender,
  localCaller,
  type RouteHarness,
} from './daemon-files-route-harness';

const outages = [
  'latched',
  'host unavailable',
  'unreachable',
  'connection dropped',
  'session closed',
  'lease lapsed',
  'lease expired',
] as const;

const operations: readonly DaemonFilesOperation[] = [
  'roots',
  'directory',
  'file',
  'search',
  'link',
];

/** Refused before the read, or while it ran because its lease expired. */
const LEASE_REFUSALS = {
  'lease lapsed': {
    kind: 'not_found',
    message: DAEMON_LEASE_REQUIRED_MESSAGE,
  },
  'lease expired': {
    kind: 'not_found',
    message: DAEMON_LEASE_FENCED_MESSAGES.evicted,
  },
} as const;

export const filesOutageCases = operations.flatMap((operation) =>
  outages.map((outage) => ({
    operation,
    outage,
    contacts: outage === 'latched' || outage === 'host unavailable' ? 0 : 1,
    queries:
      outage === 'connection dropped' ||
      outage === 'session closed' ||
      outage in LEASE_REFUSALS
        ? 1
        : 0,
  })),
);

export function readDuringOutage(
  h: RouteHarness,
  { operation, outage }: (typeof filesOutageCases)[number],
  direct: () => Promise<never>,
  capture: () => void,
): Promise<unknown> {
  const sender = new FakeSender(9913);
  const caller = localCaller(sender);
  const context: CanopyHandlerContext = {
    requestId: '9913',
    caller,
    metadata: {},
    signal: new AbortController().signal,
  };
  const scope = { workspaceId: 'single', worktreeId: WORKTREE_IDS.single };
  const root = { scope, fileRootId: 'single' };
  const run = { direct, capture };
  switch (outage) {
    case 'latched':
      h.health.noteFallback('files_reads', 'start_failed');
      break;
    case 'host unavailable':
      h.hostContext.mockRejectedValue(new Error('host unavailable'));
      break;
    case 'unreachable':
      h.connections.fail = (): Error => {
        const error = new Error('failed to attach');
        markUnreachable(error, 'start_failed');
        return error;
      };
      break;
    case 'connection dropped':
    case 'session closed':
      h.daemon.afterReply = (): Promise<void> => {
        if (outage === 'connection dropped') h.connections.drop();
        else h.connections.sessions[0].closed = true;
        return Promise.resolve();
      };
      break;
    case 'lease lapsed':
    case 'lease expired':
      h.daemon.fail = (): CanopyClientError =>
        new CanopyClientError({
          ...LEASE_REFUSALS[outage],
          retry: { kind: 'never' },
        });
      break;
  }
  switch (operation) {
    case 'roots':
      return h.route.roots({ scope }, context, { sender }, run);
    case 'directory':
      return h.route.directory(
        { ...root, relativePath: '' },
        context,
        { sender },
        run,
      );
    case 'file':
      return h.route.file(
        { ...root, relativePath: 'README.md', maxBytes: 1024 },
        context,
        { sender },
        run,
      );
    case 'link':
      return h.route.link(
        { scope, mode: 'transcript', href: 'README.md' },
        context,
        { sender },
        { ...run, hostBase: false },
      );
    case 'search':
      return h.route.search(
        { ...root, query: '', mode: 'name', limit: 1 },
        context,
        { sender },
        {
          ...run,
          walk: h.route.searchWalk(scope, caller, { sender }),
        },
      );
  }
}

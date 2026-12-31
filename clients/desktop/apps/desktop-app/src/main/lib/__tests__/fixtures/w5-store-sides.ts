import type { W5CommitEventSource } from '@canopy/core-runtime/node/w5/commit-events';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port';
import type { W5CommitLogHost } from '../../../w5-commit-log/commit-log-host';
import {
  __setDesktopW5FileStoreForTests,
  createW5CommitLogFileStore,
} from '../../w5-commit-log-file-store';
import {
  createW5DaemonRecordStore,
  installW5DaemonRecordStoreForTests,
  w5RecordPortTransport,
} from '../../w5-daemon-record-store';
import { startW5DaemonRecordHarness } from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-daemon-record-harness';

export type W5StoreSide = 'in-process' | 'daemon';

const W5_NAMESPACES = [
  'workspace_index',
  'workspace_manifest',
  'worktree_list',
];

export async function installW5StoreSide(
  side: W5StoreSide,
  options: {
    readonly host: W5CommitLogHost;
    readonly root: string;
    readonly setDaemonOwned: (namespaceIds: readonly string[]) => void;
    readonly wrapTransport?: (
      transport: W5RecordPortTransport,
    ) => W5RecordPortTransport;
    readonly events?: W5CommitEventSource;
  },
): Promise<() => Promise<void>> {
  const { host, root, setDaemonOwned } = options;
  const wrap =
    options.wrapTransport ??
    ((transport: W5RecordPortTransport): W5RecordPortTransport => transport);
  if (side === 'in-process') {
    __setDesktopW5FileStoreForTests(createW5CommitLogFileStore(() => host));
    return () => Promise.resolve();
  }
  const { events } = options;
  const harness = await startW5DaemonRecordHarness(
    events
      ? {
          host: events.port(),
          portFor: (caller): W5CommitLogHostPort =>
            events.port({ publishedBy: caller.clientInstanceId }),
        }
      : { host },
  );
  setDaemonOwned(W5_NAMESPACES);
  const restore = installW5DaemonRecordStoreForTests(
    createW5DaemonRecordStore({
      root,
      transport: wrap(w5RecordPortTransport(await harness.connect())),
    }),
  );
  return async (): Promise<void> => {
    restore();
    setDaemonOwned([]);
    await harness.close();
  };
}

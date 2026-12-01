'use client';

import { useEffect, useState, type JSX } from 'react';
import { CHANNEL_UNAVAILABLE_CODE } from '@canopy/protocol/remote-control';
import type {
  RemoteControlArchivedWorkEntriesListResult,
  RemoteControlArchivedWorkEntry,
} from '@canopy/protocol/remote-control/shell';
import {
  ArchivedOverviewPage,
  ArchivedOverviewRow,
  ArchivedStateIcon,
  ErrorBanner,
  ListRowStatic,
  Stack,
} from '@canopy/ui-shared/components';
import {
  formatDateOrEmpty,
  getArchivedContainerStateDescription,
  getArchivedContainerStateLabel,
  matchesArchivedQuery,
  type ArchivedContainerState,
} from '@canopy/ui-shared/lib';

const LOAD_FAILED = "Couldn't load archived and deleted items.";
// A computer on an older release does not serve the overview to a direct
// controller (CAN-5986); updating it is the only fix, so there is no retry.
const HOST_OUTDATED =
  'Update the desktop app to see archived and deleted items.';

/** Whether a read failed because the computer does not serve it. */
function isHostOutdated(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === CHANNEL_UNAVAILABLE_CODE
  );
}

function isArchivedWorkEntry(
  item: unknown,
): item is RemoteControlArchivedWorkEntry {
  return (
    typeof item === 'object' &&
    item !== null &&
    'id' in item &&
    typeof item.id === 'string' &&
    'title' in item &&
    typeof item.title === 'string' &&
    'state' in item &&
    (item.state === 'archived' || item.state === 'deleted') &&
    'archivedAt' in item &&
    typeof item.archivedAt === 'string' &&
    (!('expiresAt' in item) || typeof item.expiresAt === 'string') &&
    (!('legacyChat' in item) || item.legacyChat === true)
  );
}

export function readRemoteControlArchivedWorkEntriesPage(
  result: Record<string, unknown> | undefined,
): RemoteControlArchivedWorkEntriesListResult {
  const items: unknown = result?.items;
  const nextOffset = result?.nextOffset;
  if (
    !Array.isArray(items) ||
    !items.every(isArchivedWorkEntry) ||
    nextOffset !== null
  ) {
    throw new Error(LOAD_FAILED);
  }
  return { items, nextOffset };
}

export async function readRemoteControlArchivedWorkEntries(
  workspaceId: string,
  offset: number,
  signal: AbortSignal,
  sendCommand: (request: {
    type: string;
    target: { workspaceLocalId: string };
    payload: { projectLocalId: string; offset: number };
  }) => Promise<{
    commandId: string;
    result?: Record<string, unknown>;
    error?: string;
    queuedWhileReconnecting?: boolean;
  }>,
): Promise<RemoteControlArchivedWorkEntriesListResult> {
  const deadline = Date.now() + 120_000;
  signal.throwIfAborted();
  const response = await sendCommand({
    type: 'portal.workspace.archived_work_entries.list',
    target: { workspaceLocalId: workspaceId },
    payload: { projectLocalId: workspaceId, offset },
  });
  signal.throwIfAborted();
  if (Date.now() >= deadline) throw new Error(LOAD_FAILED);
  if (response.error) throw new Error(LOAD_FAILED);
  // A directly controlled computer answers with the page itself.
  return readRemoteControlArchivedWorkEntriesPage(response.result);
}

export function RemoteControlArchivedWorkEntriesPage({
  workspaceId,
  workspaceName,
  count,
  connected,
  readPage,
  onClose,
}: {
  workspaceId: string;
  workspaceName: string;
  count: number;
  connected: boolean;
  readPage: (
    workspaceId: string,
    offset: number,
    signal: AbortSignal,
  ) => Promise<RemoteControlArchivedWorkEntriesListResult>;
  onClose: () => void;
}): JSX.Element {
  const [result, setResult] = useState<{
    count: number;
    items?: RemoteControlArchivedWorkEntry[];
    hostOutdated?: true;
  } | null>(null);
  const [query, setQuery] = useState('');
  const [hiddenStates, setHiddenStates] = useState<ArchivedContainerState[]>(
    [],
  );
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    async function load(): Promise<void> {
      const page = await readPage(workspaceId, 0, controller.signal);
      if (!controller.signal.aborted) {
        setResult({ count, items: page.items });
      }
    }
    void load().catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setResult(
        isHostOutdated(error) ? { count, hostOutdated: true } : { count },
      );
    });
    return () => controller.abort();
  }, [connected, count, readPage, reload, workspaceId]);

  const current = result?.count === count ? result : null;
  const items = current?.items ?? [];
  const normalizedQuery = query.trim().toLowerCase();
  const visible = items.filter(
    (item) =>
      !hiddenStates.includes(item.state) &&
      matchesArchivedQuery(
        normalizedQuery,
        item.title,
        getArchivedContainerStateLabel(item.state),
      ),
  );
  const legacy = visible.filter((item) => item.legacyChat === true);
  const failed = current !== null && current.items === undefined;
  const hostOutdated = current?.hostOutdated === true;

  return (
    <ArchivedOverviewPage
      workspaceId={workspaceId}
      workspaceName={workspaceName}
      totalCount={current?.items?.length ?? count}
      loaded={current?.items !== undefined}
      hasMatches={visible.length > 0}
      query={query}
      onQueryChange={setQuery}
      hiddenStates={hiddenStates}
      onHiddenStatesChange={setHiddenStates}
      onClose={onClose}
      emptyMessage="No archived or deleted items in this project."
      error={
        !connected || failed ? (
          <ErrorBanner
            errorSource="portal-work-entry-archive-load"
            error={
              !connected
                ? 'Reconnect the desktop to see archived and deleted items.'
                : hostOutdated
                  ? HOST_OUTDATED
                  : LOAD_FAILED
            }
            onRetry={
              connected && !hostOutdated
                ? () => {
                    setResult(null);
                    setReload((value) => value + 1);
                  }
                : undefined
            }
          />
        ) : undefined
      }
    >
      <Stack gap="item">
        <div
          className="flex flex-col gap-0.5"
          data-testid="archived-overview-list"
        >
          {visible
            .filter((item) => !item.legacyChat)
            .map((item) => (
              <ArchivedOverviewRow
                key={item.id}
                state={item.state}
                title={item.title}
                stateTooltip={
                  <Stack gap="tight">
                    <div className="font-medium fg-primary">
                      {getArchivedContainerStateLabel(item.state)}
                    </div>
                    <span className="fg-secondary">
                      {getArchivedContainerStateDescription(
                        item.state,
                        formatDateOrEmpty(item.expiresAt),
                      )}
                    </span>
                  </Stack>
                }
                date={formatDateOrEmpty(item.archivedAt)}
                actions={null}
                testId={`archived-overview-row-${item.id}`}
              />
            ))}
        </div>
        {legacy.length > 0 && (
          <div data-testid="archived-overview-legacy">
            <div className="px-2 py-1 text-2xs font-medium fg-tertiary">
              Legacy archived chats
            </div>
            <div className="flex flex-col gap-0.5">
              {legacy.map((item) => (
                <ListRowStatic
                  key={item.id}
                  icon={<ArchivedStateIcon state="archived" />}
                  trailing={formatDateOrEmpty(item.archivedAt)}
                >
                  {item.title}
                </ListRowStatic>
              ))}
            </div>
          </div>
        )}
      </Stack>
    </ArchivedOverviewPage>
  );
}

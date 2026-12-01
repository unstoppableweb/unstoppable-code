'use client';

import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { useMemo, useState } from 'react';
import { Badge, ListRow, Surface } from '@canopy/ui-shared/components';
import { StatusGlyph } from '@canopy/ui-shared/primitives/StatusGlyph';
import {
  RemoteControlCommandButton,
  RemoteControlPanelEmptyHint,
  RemoteControlPanelShell,
  remoteControlRunStatusBadge,
} from './remote-control-panel-shell';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlScriptDescriptorEntity,
  RemoteControlScriptRunEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

const EMPTY_MESSAGE = 'No scripts synced.';
const SYNCING_MESSAGE = 'Syncing scripts…';
const NO_RUNS_MESSAGE = 'no runs yet';

/**
 * Build the canonical `portal.script.run` payload for the descriptor
 * (frontend plan §1). The Server panel must send the raw `scriptName`
 * (e.g. `"launch"`) — never the display label `name` — and disambiguate
 * project / workspace-root / workspace-repo targets so the local Canopy
 * adapter can re-execute the script without round-tripping through a UI
 * label.
 */
export function scriptRunPayload(
  descriptor: RemoteControlScriptDescriptorEntity,
  workspaceLocalId: string | undefined,
  worktreeLocalId: string | undefined,
): Record<string, unknown> | null {
  const scriptName = descriptor.scriptName;
  if (!scriptName) return null;
  if (descriptor.target === 'workspace-root') {
    return {
      target: 'workspace-root',
      scriptName,
      workspaceId: workspaceLocalId,
      worktreeId: worktreeLocalId,
    };
  }
  if (descriptor.target === 'workspace-repo') {
    return {
      target: 'workspace-repo',
      scriptName,
      workspaceId: workspaceLocalId,
      worktreeId: worktreeLocalId,
      repoId: descriptor.repoId,
    };
  }
  return {
    target: 'project',
    scriptName,
    projectId: workspaceLocalId,
    worktreeId: worktreeLocalId,
  };
}

export interface ScriptListEntry {
  descriptor: RemoteControlScriptDescriptorEntity;
  latestRun?: RemoteControlScriptRunEntity;
}

export function listScriptsForTarget(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string | undefined,
): ScriptListEntry[] {
  const descriptors = state.scriptDescriptors.filter(
    (d) => !worktreeLocalId || d.worktreeLocalId === worktreeLocalId,
  );
  const runsByKey = new Map<string, RemoteControlScriptRunEntity>();
  for (const run of state.scriptRuns) {
    if (worktreeLocalId && run.worktreeLocalId !== worktreeLocalId) continue;
    const key = run.scriptKey ?? run.name;
    const existing = runsByKey.get(key);
    if (!existing || (run.startedAt ?? '') > (existing.startedAt ?? '')) {
      runsByKey.set(key, run);
    }
  }
  return descriptors.map((descriptor) => ({
    descriptor,
    latestRun: runsByKey.get(descriptor.scriptKey ?? descriptor.name),
  }));
}

/** True when the run is in-flight (running or queued). */
export function isRunInFlight(
  run: RemoteControlScriptRunEntity | undefined,
): boolean {
  return run?.status === 'running' || run?.status === 'queued';
}

/**
 * The script keys a cancel can address: every in-flight, cancelable run in the
 * worktree, any script (with or without a descriptor). Every run counts, not
 * only the latest per script, so an older instance still running after a newer
 * one finished is stopped too; one cancel stops every instance of its key.
 */
export function listInFlightScriptKeys(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  worktreeLocalId: string,
): string[] {
  const keys = new Set<string>();
  for (const run of state.scriptRuns) {
    // Worktree ids are unique only within a workspace.
    if (
      run.workspaceLocalId !== workspaceLocalId ||
      run.worktreeLocalId !== worktreeLocalId
    ) {
      continue;
    }
    // A run that cannot be stopped (cloud setup) offers no Stop, as in the
    // Scripts panel.
    if (isRunInFlight(run) && run.cancelable !== false && run.scriptKey) {
      keys.add(run.scriptKey);
    }
  }
  return [...keys];
}

export function RemoteControlScriptsPanel({
  state,
  target,
  commandsDisabled = false,
  visibleStatus = 'inactive',
  hydrating = false,
  onSendCommand,
}: RemoteControlPanelProps) {
  const worktreeLocalId =
    target?.kind === 'worktree' ? target.worktreeLocalId : undefined;
  const workspaceLocalId =
    target?.kind === 'worktree' ? target.workspaceLocalId : undefined;

  const entries = useMemo(
    () => listScriptsForTarget(state, worktreeLocalId),
    [state, worktreeLocalId],
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected =
    selectedKey != null
      ? entries.find(
          (e) => (e.descriptor.scriptKey ?? e.descriptor.name) === selectedKey,
        )
      : entries[0];
  // Phase 7: scripts now read the canonical `outputTail` (matching hooks /
  // pipelines). The browser-side projector falls back to the deprecated
  // `logTail` alias for older emitters, so the panel itself only ever
  // touches the canonical field.
  const outputTail = selected?.latestRun?.outputTail ?? '';

  const refresh = async () => {
    if (!onSendCommand) return;
    const scriptKey = selected?.descriptor.scriptKey;
    if (!scriptKey) return;
    return onSendCommand({
      type: 'portal.script.log_request',
      target: {
        workspaceLocalId,
        worktreeLocalId,
        scriptLocalId: scriptKey,
      },
      payload: {
        scriptKey,
        projectId: workspaceLocalId,
        worktreeId: worktreeLocalId,
      },
    });
  };

  return (
    <RemoteControlPanelShell
      title="Scripts"
      visibleStatus={visibleStatus}
      commandsDisabled={commandsDisabled}
      testId="remote-control-panel-scripts"
      actions={
        <RemoteControlCommandButton
          label="Refresh"
          variant="secondary"
          commandsDisabled={commandsDisabled}
          visibleStatus={visibleStatus}
          testId="remote-control-scripts-refresh"
          onClick={refresh}
        />
      }
    >
      <div className="flex h-full flex-col gap-3 md:flex-row">
        {entries.length === 0 ? (
          <RemoteControlPanelEmptyHint
            hydrating={hydrating}
            syncingMessage={SYNCING_MESSAGE}
            emptyMessage={EMPTY_MESSAGE}
          />
        ) : (
          <Surface
            as="ul"
            variant="section"
            boundary="wide-right"
            padding="wide-trailing"
            gap="tight"
            className="shrink-0 md:w-72"
            data-testid="remote-control-scripts-list"
          >
            {entries.map(({ descriptor, latestRun }) => {
              const key = descriptor.scriptKey ?? descriptor.name;
              const isSelected =
                (selected?.descriptor.scriptKey ??
                  selected?.descriptor.name) === key;
              const runBadge = latestRun
                ? remoteControlRunStatusBadge(latestRun.status)
                : null;
              return (
                <Surface
                  as="li"
                  key={descriptor.localId}
                  variant="card"
                  size="small"
                  padding="menu-inset"
                  direction="row"
                  gap="inline"
                  className="items-center justify-between"
                  data-testid="remote-control-scripts-row"
                >
                  <ListRow
                    className="min-w-0 flex-1"
                    selected={isSelected}
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => setSelectedKey(key)}
                    description={
                      latestRun ? (
                        <span className="flex items-center gap-2">
                          {runBadge && (
                            // Keeps the run's raw status on the badge for
                            // automation; `contents` adds no layout box.
                            <span
                              className="contents"
                              data-status={latestRun.status ?? 'unknown'}
                            >
                              <Badge
                                tone={runBadge.tone}
                                muted={runBadge.muted}
                                data-testid="remote-control-run-status-badge"
                              >
                                {runBadge.glyph ? (
                                  <StatusGlyph
                                    state={runBadge.glyph}
                                    size={12}
                                  />
                                ) : null}
                                <span>{runBadge.label}</span>
                              </Badge>
                            </span>
                          )}
                          {latestRun.startedAt && (
                            <span className="truncate">
                              started {latestRun.startedAt}
                            </span>
                          )}
                        </span>
                      ) : (
                        NO_RUNS_MESSAGE
                      )
                    }
                  >
                    {descriptor.name}
                  </ListRow>
                  <div className="flex shrink-0 items-center gap-1">
                    {(() => {
                      const runPayload = scriptRunPayload(
                        descriptor,
                        workspaceLocalId,
                        worktreeLocalId,
                      );
                      const cancelDisabled =
                        commandsDisabled ||
                        !isRunInFlight(latestRun) ||
                        !descriptor.scriptKey;
                      return (
                        <>
                          <RemoteControlCommandButton
                            label="Run"
                            commandsDisabled={
                              commandsDisabled || runPayload === null
                            }
                            visibleStatus={visibleStatus}
                            testId={`remote-control-scripts-run-${key}`}
                            onClick={async () => {
                              if (!onSendCommand || !runPayload) return;
                              return onSendCommand({
                                type: 'portal.script.run',
                                target: {
                                  workspaceLocalId,
                                  worktreeLocalId,
                                  scriptLocalId:
                                    descriptor.scriptKey ?? descriptor.localId,
                                },
                                payload: runPayload,
                              });
                            }}
                          />
                          <RemoteControlCommandButton
                            label="Cancel"
                            variant="secondary"
                            commandsDisabled={cancelDisabled}
                            visibleStatus={visibleStatus}
                            testId={`remote-control-scripts-cancel-${key}`}
                            onClick={async () => {
                              if (!onSendCommand || !descriptor.scriptKey)
                                return;
                              return onSendCommand({
                                type: 'portal.script.cancel',
                                target: {
                                  workspaceLocalId,
                                  worktreeLocalId,
                                  scriptLocalId: descriptor.scriptKey,
                                },
                                payload: {
                                  scriptKey: descriptor.scriptKey,
                                  projectId: workspaceLocalId,
                                  worktreeId: worktreeLocalId,
                                },
                              });
                            }}
                          />
                        </>
                      );
                    })()}
                  </div>
                </Surface>
              );
            })}
          </Surface>
        )}
        {selected && (
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <p className="text-xs font-semibold fg-secondary">
              Log tail — {selected.descriptor.name}
            </p>
            <Surface variant="group">
              <CodeBlock
                variant="log-tail"
                size="2xs"
                wrap="none"
                tone="secondary"
                replay="inherit"
                className="max-h-48"
                data-testid="remote-control-scripts-log-tail"
              >
                {outputTail || '(no log output cached)'}
              </CodeBlock>
            </Surface>
          </div>
        )}
      </div>
    </RemoteControlPanelShell>
  );
}

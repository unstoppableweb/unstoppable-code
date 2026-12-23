'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
  McpRemovalCandidatesResultSchema,
  type McpRemovalCandidatesResult,
  InspectMcpRemovalRequestSchema,
  type InspectMcpRemovalResult,
  type ForceMcpRemovalRequest,
  type ForceMcpRemovalWindowResult,
  type McpRemovalSavesHeldCause,
} from '@canopy/protocol/mcp-removal';
import {
  Button,
  ChoiceField,
  ChoiceList,
  ConfirmDialog,
  FormField,
  Heading,
  Notice,
  NoticeButton,
  PackageProblemSection,
  PackageProblemTray,
  Stack,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  dismissMcpDeleteCleanup,
  registerMcpDeleteCleanupSurface,
  reportMcpDeleteCleanupComplete,
  usePendingMcpDeleteCleanups,
  type InstalledItemSnapshotState,
  type McpDeleteCleanupIncomplete,
} from '@canopy/ui-shared/lib';

const repairRequested = 'canopy:mcp-removal-repair-requested';

function dispatchRepairRequest(
  serverId: string,
  fromCleanupNotice: boolean,
): boolean {
  if (!InspectMcpRemovalRequestSchema.safeParse({ serverId }).success)
    return false;
  // The panel cancels the event to acknowledge it synchronously.
  return !window.dispatchEvent(
    new CustomEvent(repairRequested, {
      detail: { serverId, fromCleanupNotice },
      cancelable: true,
    }),
  );
}

/** Review only. Returns whether an available Repair panel accepted the request. */
export function requestMcpRemovalRepair(serverId: string): boolean {
  return dispatchRepairRequest(serverId, false);
}

const stateLabels = {
  valid: 'readable',
  absent: 'missing',
  malformed: 'damaged',
  unsupported: 'from a newer version',
  unreadable: "can't be read",
  unexpected: 'not a server file',
};

const recoveryIndexLabels = {
  pending: 'not updated yet',
  unresolved: "can't be updated",
  complete: 'updated',
};

/** Why the removal couldn't be saved, and the way out of each. */
const savesHeldText: Record<McpRemovalSavesHeldCause, string> = {
  starting:
    "Nothing changed. The app isn't ready to save changes yet. Wait a moment, then check the server again.",
  olderApp:
    "Nothing changed. An older version of the app is using the same data, so this one can't save changes. Quit the older version, then check the server again.",
  ownerUnreadable:
    "Nothing changed. The app couldn't read which version saves changes on this computer. Restart the computer, then check the server again.",
  otherOwner:
    'Nothing changed. Another version of the app saves changes on this computer. Remove the server in that version, or update this one.',
};

/** A long name truncates; the ID that tells servers apart stays visible. */
function CandidateLabel({
  name,
  suffix,
}: {
  readonly name: string;
  readonly suffix: string;
}): JSX.Element {
  return (
    <span className="flex min-w-0">
      <span className="truncate">{name}</span>
      {suffix && <span className="shrink-0 whitespace-pre">{suffix}</span>}
    </span>
  );
}

/**
 * A server's name from the host's list or, once deleted, its cleanup notice;
 * a short ID when neither has one, as for a damaged file.
 */
function serverName(
  serverId: string,
  serverNames: ReadonlyMap<string, string> | undefined,
  cleanups: readonly McpDeleteCleanupIncomplete[],
): string | undefined {
  const name =
    serverNames?.get(serverId)?.trim() ||
    cleanups
      .find((cleanup) => cleanup.serverId === serverId)
      ?.serverName.trim();
  return name ? name : undefined;
}

/**
 * How much of an ID tells it apart from the others in its group: at least 8
 * characters, the whole ID when needed. IDs are unique, so it ends there.
 */
function distinctIdLength(ids: ReadonlySet<string>): number {
  let length = 8;
  while (new Set([...ids].map((id) => id.slice(0, length))).size < ids.size)
    length += 1;
  return length;
}

function mcpRemovalRepairAvailable(client: CanopyClient | null): boolean {
  return (
    client?.capabilities.mcpRemoval === true && client.mcpRemoval !== undefined
  );
}

/**
 * The latest device MCP server deleted with cleanup left incomplete
 * (CAN-7362). Mount it with McpRemovalRepair, where it outlives the detail
 * page the deletion may close. Notices are kept per server for the window,
 * not this page, so leaving and reopening the page keeps the way back to
 * Repair, and clearing one shows the previous server's again. Only a Delete
 * started with a Repair-capable surface can report here. A notice clears
 * when dismissed, when Repair finishes that server's uninstall, or when the
 * host no longer holds a saved uninstall for it, as after an agent's retry.
 * That is checked for every kept notice when one appears and again on each
 * `installedItems` refresh, whether the inventory read succeeded or failed.
 */
export function useMcpDeleteCleanupNotice(
  client: CanopyClient | null,
  installedItems?: InstalledItemSnapshotState,
): {
  readonly notice: McpDeleteCleanupIncomplete | null;
  readonly dismiss: () => void;
} {
  const canRepair = mcpRemovalRepairAvailable(client);
  useEffect(
    () => (canRepair ? registerMcpDeleteCleanupSurface() : undefined),
    [canRepair],
  );
  const notices = usePendingMcpDeleteCleanups();
  const notice = notices[notices.length - 1] ?? null;
  const port = canRepair ? client?.mcpRemoval : undefined;
  // Saved uninstalls do not depend on the inventory, so a failed inventory
  // read is a refresh too; each one is a new state object.
  const refreshed =
    installedItems?.kind === 'ready' || installedItems?.kind === 'error'
      ? installedItems
      : null;
  useEffect(() => {
    if (notices.length === 0 || !port) return;
    // A read answered after the notices changed may predate a receipt.
    let active = true;
    void port.candidates().then(
      (listed) => {
        const parsed = McpRemovalCandidatesResultSchema.safeParse(listed);
        // Only a complete list proves a receipt is gone.
        if (!active || !parsed.success || parsed.data.incomplete) return;
        const pending = new Set(
          parsed.data.candidates
            .filter((candidate) => candidate.pendingUninstall)
            .map((candidate) => candidate.serverId),
        );
        for (const kept of notices)
          if (!pending.has(kept.serverId))
            reportMcpDeleteCleanupComplete(kept.serverId);
      },
      // An unreadable list proves nothing; the notices and Repair stay.
      () => undefined,
    );
    return (): void => {
      active = false;
    };
  }, [notices, port, refreshed]);
  const dismiss = useCallback((): void => {
    if (notice) dismissMcpDeleteCleanup(notice.serverId);
  }, [notice]);
  return { notice, dismiss };
}

/** Says the server is gone and points to Repair; there is nothing to retry. */
export function McpDeleteCleanupNotice({
  client,
  notice,
  onDismiss,
}: {
  readonly client: CanopyClient | null;
  readonly notice: McpDeleteCleanupIncomplete | null;
  readonly onDismiss: () => void;
}): JSX.Element | null {
  if (!notice) return null;
  const canRepair = mcpRemovalRepairAvailable(client);
  return (
    <Notice
      intent="attention"
      title={`${notice.serverName} was deleted from this device.`}
      data-testid="mcp-delete-cleanup-notice"
      onDismiss={onDismiss}
      dismissLabel="Dismiss deletion notice"
      dismissTestId="mcp-delete-cleanup-notice-dismiss"
      actions={
        canRepair ? (
          <NoticeButton
            variant="primary"
            data-testid="mcp-delete-cleanup-notice-repair"
            // Repair can be hidden before cleanup finishes, so the notice
            // stays as the way back until it is dismissed or cleanup ends.
            onClick={(): void => {
              dispatchRepairRequest(notice.serverId, true);
            }}
          >
            Open repair
          </NoticeButton>
        ) : undefined
      }
    >
      Cleanup is incomplete.
    </Notice>
  );
}

/** Deliberately outside inventory/detail regions: damaged files must not hide repair. */
export function McpRemovalRepair({
  client,
  pageKey,
  serverNames,
  pageServerId = null,
}: {
  readonly client: CanopyClient | null;
  /**
   * The page the host shows, such as the selected entry. Leaving the page
   * where a failed deletion opened this tool hides it again (CAN-7362).
   */
  readonly pageKey?: string | null;
  /** Device server names by ID; the repair protocol carries only IDs. */
  readonly serverNames?: ReadonlyMap<string, string>;
  /** The device server this page shows; Repair starts with it chosen. */
  readonly pageServerId?: string | null;
}): JSX.Element {
  const id = useId();
  const bodyId = useId();
  const serverInput = useRef<HTMLInputElement | null>(null);
  const serverList = useRef<HTMLDivElement | null>(null);
  // A request moves focus to its server once the list it may be in loads.
  const focusRequested = useRef(false);
  const [repairRequest, setRepairRequest] = useState(0);
  // The person asked to type an ID instead of choosing a listed server.
  const [typingId, setTypingId] = useState(false);
  // Hidden until a failed deletion, or its cleanup notice, asks for it; the
  // request opens it already pointed at that server.
  const [revealed, setRevealed] = useState(false);
  // The server a failed deletion asked to repair.
  const [requestedServerId, setRequestedServerId] = useState<string | null>(
    null,
  );
  // Its name when asked, kept for after its cleanup notice is dismissed.
  const [requestedServerName, setRequestedServerName] = useState<
    string | undefined
  >(undefined);
  // Bumped whenever the shown check is cleared, so a check or removal still
  // running for an earlier server or page can't show its result here.
  const checkGeneration = useRef(0);
  const [serverId, setServerId] = useState('');
  const [open, setOpen] = useState(false);
  const [candidates, setCandidates] =
    useState<McpRemovalCandidatesResult | null>(null);
  const [inspection, setInspection] = useState<InspectMcpRemovalResult | null>(
    null,
  );
  const [outcome, setOutcome] = useState<ForceMcpRemovalWindowResult | null>(
    null,
  );
  // Labelled when confirmed: the host's list drops a server once it's removed.
  const [outcomeLabel, setOutcomeLabel] = useState('');
  const [confirmation, setConfirmation] =
    useState<ForceMcpRemovalRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const port =
    client?.capabilities.mcpRemoval === true ? client.mcpRemoval : undefined;
  const canRemove = client?.capabilities.mcpRemovalForce === true;
  const activePort = useRef(port);
  useEffect(() => {
    activePort.current = port;
    setInspection(null);
    setConfirmation(null);
    setOutcome(null);
    setCandidates(null);
    setBusy(false);
    setError(null);
    return (): void => {
      activePort.current = undefined;
    };
  }, [port]);
  useEffect(() => {
    if (!canRemove) setConfirmation(null);
  }, [canRemove]);
  const openRepair = useCallback(
    (requestedId: string, requestedName: string | undefined): void => {
      checkGeneration.current += 1;
      setServerId(requestedId);
      setRequestedServerId(requestedId);
      setRequestedServerName(requestedName);
      setTypingId(false);
      setRevealed(true);
      // Reloaded below; focus waits for the list the server may be in.
      setCandidates(null);
      setInspection(null);
      setOutcome(null);
      setConfirmation(null);
      setError(null);
      setOpen(true);
      setRepairRequest((previous) => previous + 1);
    },
    [],
  );
  // Use one path for idle and busy requests. Only the latest request on the
  // current page and port can open Repair once there is no operation running.
  const cleanupNotices = usePendingMcpDeleteCleanups();
  const [pendingRequest, setPendingRequest] = useState<{
    readonly serverId: string;
    readonly port: NonNullable<typeof port>;
    readonly pageKey: typeof pageKey;
    readonly fromCleanupNotice: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const requested = (event: Event): void => {
      if (!port || !(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (
        !detail ||
        typeof detail !== 'object' ||
        !('serverId' in detail) ||
        typeof detail.serverId !== 'string'
      )
        return;
      event.preventDefault();
      setPendingRequest({
        serverId: detail.serverId,
        port,
        pageKey,
        fromCleanupNotice:
          'fromCleanupNotice' in detail && detail.fromCleanupNotice === true,
      });
    };
    window.addEventListener(repairRequested, requested);
    return (): void => window.removeEventListener(repairRequested, requested);
  }, [port, pageKey]);
  const hide = useCallback((): void => {
    setRevealed(false);
    setOpen(false);
    setConfirmation(null);
  }, []);
  const shownPage = useRef(pageKey);
  useLayoutEffect(() => {
    if (shownPage.current === pageKey) return;
    shownPage.current = pageKey;
    hide();
    // Another page starts over, with its own server chosen.
    checkGeneration.current += 1;
    setServerId('');
    setTypingId(false);
    setInspection(null);
    setOutcome(null);
    setError(null);
  }, [pageKey, hide]);
  useLayoutEffect(() => {
    if (!pendingRequest) return;
    const stillRelevant =
      pendingRequest.port === port &&
      pendingRequest.pageKey === pageKey &&
      (!pendingRequest.fromCleanupNotice ||
        cleanupNotices.some(
          (notice) => notice.serverId === pendingRequest.serverId,
        ));
    if (busy && stillRelevant) return;
    setPendingRequest((current) =>
      current === pendingRequest ? null : current,
    );
    if (stillRelevant)
      openRepair(
        pendingRequest.serverId,
        serverName(pendingRequest.serverId, serverNames, cleanupNotices),
      );
  }, [
    busy,
    pendingRequest,
    port,
    pageKey,
    cleanupNotices,
    serverNames,
    openRepair,
  ]);
  useEffect(() => {
    if (repairRequest > 0) focusRequested.current = true;
  }, [repairRequest]);
  // Each accepted request reloads, so a receipt saved since the last load
  // still offers Finish cleanup for the requested server.
  useEffect(() => {
    if (!open || !port) return;
    let active = true;
    void port
      .candidates()
      .then((result) => {
        if (active)
          setCandidates(McpRemovalCandidatesResultSchema.parse(result));
      })
      .catch(() => {
        if (active) setCandidates({ candidates: [], incomplete: true });
      });
    return (): void => {
      active = false;
    };
  }, [open, port, outcome, repairRequest]);
  const listedIds = new Set(
    candidates?.candidates.map((candidate) => candidate.serverId) ?? [],
  );
  // The ID field is the fallback for a server the list can't offer: a
  // partial list, or a request for an unlisted (or not yet listed) server.
  const idFieldShown =
    typingId ||
    candidates?.incomplete === true ||
    (serverId !== '' && !listedIds.has(serverId));
  const pageServerListed =
    pageServerId !== null &&
    candidates?.candidates.some(
      (candidate) => candidate.serverId === pageServerId,
    ) === true;
  useEffect(() => {
    if (pageServerListed && pageServerId !== null)
      setServerId((current) => (current === '' ? pageServerId : current));
  }, [pageServerListed, pageServerId]);
  useEffect(() => {
    if (!focusRequested.current || !candidates) return;
    focusRequested.current = false;
    if (idFieldShown) serverInput.current?.focus();
    else
      serverList.current?.querySelector<HTMLElement>('input:checked')?.focus();
  });
  const nameOf = (id: string): string | undefined =>
    serverName(id, serverNames, cleanupNotices) ??
    (id === requestedServerId ? requestedServerName : undefined);
  // Listed servers plus an unlisted one being checked or removed.
  const shownIds = new Set(listedIds);
  if (inspection) shownIds.add(inspection.serverId);
  if (confirmation) shownIds.add(confirmation.serverId);
  // Shown servers by name; unnamed ones group under undefined.
  const sameName = new Map<string | undefined, Set<string>>();
  for (const shownId of shownIds) {
    const name = nameOf(shownId);
    const group = sameName.get(name) ?? new Set<string>();
    group.add(shownId);
    sameName.set(name, group);
  }
  const idLengths = new Map<string, number>();
  for (const group of sameName.values()) {
    const length = distinctIdLength(group);
    for (const grouped of group) idLengths.set(grouped, length);
  }
  // A shared name, or none, also shows as much of the ID as tells the shown
  // servers apart, so the list, check result and confirmation each name one
  // server. The list truncates only the name, never the ID.
  const labelParts = (
    id: string,
  ): { readonly name: string; readonly suffix: string } => {
    const name = nameOf(id);
    // Every labelled server is shown; the whole ID is the safe fallback.
    const shortId = id.slice(0, idLengths.get(id) ?? id.length);
    if (!name) return { name: 'Unnamed server', suffix: ` ${shortId}` };
    const others = (sameName.get(name)?.size ?? 0) - (shownIds.has(id) ? 1 : 0);
    return { name, suffix: others > 0 ? ` (ID ${shortId})` : '' };
  };
  const label = (id: string): string => {
    const { name, suffix } = labelParts(id);
    return `${name}${suffix}`;
  };
  const inspect = async (): Promise<void> => {
    if (!port || busy) return;
    const request = InspectMcpRemovalRequestSchema.safeParse({
      serverId: serverId.trim(),
    });
    if (!request.success) {
      setError(
        "Enter the server's ID exactly: lowercase letters a–f, numbers and hyphens.",
      );
      return;
    }
    const generation = checkGeneration.current;
    const current = (): boolean =>
      activePort.current === port && checkGeneration.current === generation;
    setBusy(true);
    setError(null);
    setInspection(null);
    setOutcome(null);
    try {
      const result = await port.inspect(request.data);
      if (current()) setInspection(result);
    } catch {
      if (current()) setError("Couldn't check the server. Try again.");
    } finally {
      if (activePort.current === port) setBusy(false);
    }
  };
  const force = async (): Promise<void> => {
    if (!port || !canRemove || !confirmation || busy) return;
    const generation = checkGeneration.current;
    const current = (): boolean =>
      activePort.current === port && checkGeneration.current === generation;
    const removing = label(confirmation.serverId);
    setBusy(true);
    setError(null);
    try {
      const result = await port.force(confirmation);
      if (result.status === 'complete' && result.uninstall === 'complete')
        reportMcpDeleteCleanupComplete(result.serverId);
      if (!current()) return;
      setOutcomeLabel(removing);
      setOutcome(result);
      setConfirmation(null);
      setInspection(null);
    } catch {
      if (!current()) return;
      setError(
        "Couldn't confirm the removal. Check the server again to see what's left.",
      );
      setConfirmation(null);
      setInspection(null);
    } finally {
      if (activePort.current === port) setBusy(false);
    }
  };
  if (!revealed) return <></>;
  // Servers whose cleanup is incomplete lead the list: they need repair.
  const listed = candidates
    ? [...candidates.candidates].sort(
        (left, right) =>
          Number(right.pendingUninstall) - Number(left.pendingUninstall),
      )
    : [];
  // Neutral and fixed at request time: cleanup can finish elsewhere, so only
  // the check and outcome below say what's left; the delete error and cleanup
  // notice carry the warning. Only the name: the host's names include account
  // rows, so the ID that tells device servers apart shows on the chosen row.
  const requestedTitle =
    requestedServerName !== undefined
      ? `Deleting ${requestedServerName} didn't finish`
      : "Deleting an MCP server didn't finish";
  const chooseServer = (id: string, typed: boolean): void => {
    checkGeneration.current += 1;
    setServerId(id);
    setTypingId(typed);
    setInspection(null);
    setOutcome(null);
    setError(null);
  };
  return (
    <PackageProblemTray data-testid="mcp-removal-repair">
      <Notice
        intent="neutral"
        surface="none"
        role="status"
        liveRegionScope="content"
        title={requestedTitle}
        actions={
          <NoticeButton
            variant={open ? 'secondary' : 'primary'}
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={(): void => setOpen((current) => !current)}
            data-testid="mcp-removal-repair-toggle"
          >
            {open ? 'Close repair' : 'Open repair'}
          </NoticeButton>
        }
        onDismiss={hide}
        dismissLabel="Dismiss repair"
        dismissTestId="mcp-removal-repair-dismiss"
        dismissDisabled={busy}
      >
        {/* Names no button: which steps show depends on what the check finds. */}
        Check the server to see whether anything is left to remove, and follow
        any step it shows.
      </Notice>
      {open && (
        <PackageProblemSection id={bodyId} small>
          <div className="text-pretty py-1">
            <Stack gap="group">
              <p>
                Repair clears a server's logins, removes it from this device and
                keeps a private copy of its files. Account connections aren't
                changed.
              </p>
              {!port ? (
                <Notice intent="neutral" title="Repair is unavailable">
                  Repair a server on the computer where it's installed.
                </Notice>
              ) : (
                <>
                  {!canRemove && (
                    <Notice
                      intent="neutral"
                      title="Removal is unavailable"
                      role="none"
                    >
                      You can check servers here. To remove one, repair it on
                      the computer where it's installed.
                    </Notice>
                  )}
                  {candidates && (
                    <Stack gap="inline" data-testid="mcp-removal-candidates">
                      {listed.length > 0 && (
                        <>
                          <Heading level={2} variant="label">
                            Choose a server
                          </Heading>
                          <ChoiceList
                            ref={serverList}
                            kind="radio"
                            aria-label="Choose a server"
                            height="bounded"
                          >
                            {listed.map((candidate) => (
                              <ChoiceField
                                key={candidate.serverId}
                                layout="row"
                                kind="radio"
                                checked={serverId === candidate.serverId}
                                disabled={busy}
                                end={
                                  candidate.pendingUninstall
                                    ? 'Cleanup incomplete'
                                    : undefined
                                }
                                onChange={() =>
                                  chooseServer(candidate.serverId, false)
                                }
                                label={
                                  <CandidateLabel
                                    {...labelParts(candidate.serverId)}
                                  />
                                }
                              />
                            ))}
                          </ChoiceList>
                        </>
                      )}
                      {candidates.incomplete && (
                        <Notice
                          intent="attention"
                          title="Couldn't list some servers"
                        >
                          If yours is missing, enter its ID below.
                        </Notice>
                      )}
                      {!candidates.incomplete &&
                        candidates.candidates.length === 0 && (
                          <p>No MCP servers were found on this device.</p>
                        )}
                      {!idFieldShown && (
                        <p>
                          {listed.length > 0 ? 'Not listed? ' : ''}
                          <Button
                            variant="link"
                            disabled={busy}
                            onClick={() => {
                              chooseServer('', true);
                              // The field mounts with this render.
                              focusRequested.current = true;
                            }}
                            data-testid="mcp-removal-enter-id"
                          >
                            {listed.length > 0
                              ? 'Enter its ID'
                              : 'Enter a server ID'}
                          </Button>
                        </p>
                      )}
                    </Stack>
                  )}
                  {idFieldShown && (
                    <FormField label="Server ID" id={id}>
                      <TextInput
                        ref={serverInput}
                        id={id}
                        value={serverId}
                        disabled={busy}
                        onChange={(event) =>
                          chooseServer(event.target.value, true)
                        }
                        data-testid="mcp-removal-server-id"
                      />
                    </FormField>
                  )}
                  <div>
                    <Button
                      loading={busy && confirmation === null}
                      loadingLabel="Checking server…"
                      disabled={busy || serverId.trim() === ''}
                      onClick={() => {
                        void inspect();
                      }}
                      data-testid="mcp-removal-inspect"
                    >
                      Check server
                    </Button>
                  </div>
                  {inspection && (
                    <>
                      <p>
                        {label(inspection.serverId)}: settings file{' '}
                        {stateLabels[inspection.target]}, server list{' '}
                        {stateLabels[inspection.index]}.
                      </p>
                      <p>
                        Repair never rewrites a damaged server list or changes
                        your other servers.
                      </p>
                      {canRemove &&
                        inspection.scope === 'preserve-evidence' && (
                          <div>
                            <Button
                              variant="destructive"
                              disabled={busy}
                              onClick={() =>
                                setConfirmation({
                                  serverId: inspection.serverId,
                                  mode: 'preserve-evidence',
                                  inspectedState: inspection.inspectedState,
                                })
                              }
                              data-testid="mcp-removal-force"
                            >
                              Remove server
                            </Button>
                          </div>
                        )}
                      {inspection.scope === 'unavailable' && (
                        <Notice
                          intent="attention"
                          title="Couldn't start repair"
                        >
                          A safe copy of the server's files couldn't be made, so
                          nothing was removed. Check the server again later.
                        </Notice>
                      )}
                      {inspection.recoveries.map((recovery) => (
                        <div
                          key={recovery.recoveryId}
                          className="flex flex-col items-start gap-2"
                        >
                          <p>
                            Earlier removal: files{' '}
                            {recovery.custody ? 'kept' : 'not kept yet'}, logins{' '}
                            {recovery.credentials
                              ? 'cleared'
                              : 'not cleared yet'}
                            , server list {recoveryIndexLabels[recovery.index]}.
                          </p>
                          {canRemove && (
                            <Button
                              disabled={busy}
                              onClick={() =>
                                setConfirmation({
                                  serverId: inspection.serverId,
                                  mode: 'preserve-evidence',
                                  recoveryId: recovery.recoveryId,
                                })
                              }
                            >
                              Resume removal
                            </Button>
                          )}
                          {canRemove &&
                            candidates?.candidates.some(
                              (candidate) =>
                                candidate.serverId === inspection.serverId &&
                                candidate.pendingUninstall,
                            ) && (
                              <Button
                                disabled={busy}
                                onClick={() =>
                                  setConfirmation({
                                    serverId: inspection.serverId,
                                    mode: 'preserve-evidence',
                                    recoveryId: recovery.recoveryId,
                                    finishUninstall: true,
                                  })
                                }
                                data-testid="mcp-removal-finish-uninstall"
                              >
                                Finish cleanup
                              </Button>
                            )}
                        </div>
                      ))}
                    </>
                  )}
                  {outcome && (
                    <Notice
                      intent={
                        outcome.status !== 'complete' ||
                        outcome.uninstall === 'pending'
                          ? 'attention'
                          : outcome.uninstall === 'complete'
                            ? 'positive'
                            : // A removal without Finish cleanup can't say
                              // whether any cleanup is left.
                              'neutral'
                      }
                      title={
                        outcome.status === 'complete'
                          ? outcome.uninstall === 'pending'
                            ? 'Cleanup is incomplete'
                            : `${outcomeLabel} removed`
                          : outcome.status === 'refused'
                            ? `Couldn't remove ${outcomeLabel}`
                            : `Couldn't finish removing ${outcomeLabel}`
                      }
                      data-testid="mcp-removal-outcome"
                    >
                      {/* Names no button: the next check decides which
                          steps show, and this notice clears when it runs. */}
                      {outcome.savesHeld
                        ? savesHeldText[outcome.savesHeld]
                        : outcome.code === 'previous_removal_pending'
                          ? "An earlier removal of this server didn't finish. Check the server again to continue it."
                          : outcome.status === 'complete'
                            ? outcome.uninstall === 'complete'
                              ? 'Its logins are cleared, workspaces and chats no longer use it, and a private copy of its files is kept. A damaged server list may still not load.'
                              : outcome.uninstall === 'pending'
                                ? 'The server is removed and a copy of its files is kept, but some workspaces or chats may still list it. Check the server again and follow any step it shows.'
                                : 'Its logins are cleared and a private copy of its files is kept. If it was marked Cleanup incomplete, check it again and follow any step it shows.'
                            : outcome.status === 'unresolved'
                              ? "A copy of its files is kept, but the server list wasn't changed. Check the server again to continue."
                              : outcome.status === 'refused'
                                ? outcome.code === 'authorization_required'
                                  ? "Nothing changed. Remove it on the computer where it's installed."
                                  : // Also an expired check or missing saved
                                    // removal record, not only a changed server.
                                    "Nothing changed. Repair couldn't confirm this removal is still safe. Check the server again and follow any step it shows."
                                : "Some steps may have run. Check the server again before you try again; repair keeps track of what's left."}
                    </Notice>
                  )}
                </>
              )}
              {error && (
                <Notice
                  intent="destructive"
                  errorSource="mcp-removal-repair"
                  title="Repair needs attention"
                >
                  {error}
                </Notice>
              )}
              {canRemove && confirmation && (
                <ConfirmDialog
                  title={
                    confirmation.finishUninstall
                      ? `Finish cleaning up ${label(confirmation.serverId)}?`
                      : `Remove ${label(confirmation.serverId)} from this device?`
                  }
                  message={
                    <Stack gap="inline">
                      <p>
                        {confirmation.finishUninstall
                          ? "Workspaces and chats stop using this server once its removal is confirmed. Account connections aren't changed."
                          : 'Its logins are cleared and its files move to private storage on this device. A damaged server list stays as it is, so removal may not finish.'}
                      </p>
                      {/* A label that needs an ID gets the whole one here. */}
                      {labelParts(confirmation.serverId).suffix !== '' && (
                        <p className="break-all">
                          Server ID: {confirmation.serverId}
                        </p>
                      )}
                    </Stack>
                  }
                  confirmLabel={
                    confirmation.finishUninstall
                      ? 'Finish cleanup'
                      : 'Remove server'
                  }
                  destructive
                  busy={busy}
                  busyLabel="Removing server…"
                  onConfirm={() => {
                    void force();
                  }}
                  onCancel={() => setConfirmation(null)}
                  dataTestId="mcp-removal-confirm"
                />
              )}
            </Stack>
          </div>
        </PackageProblemSection>
      )}
    </PackageProblemTray>
  );
}

import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { useStore } from 'zustand';
import type {
  PairedComputerUpdateAction,
  RemoteHostUpdateStatus,
} from '@canopy/desktop-shared/types';
import {
  Button,
  Notice,
  NoticeButton,
  Popover,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  ArrowUpIcon,
  InfoIcon,
  MacbookIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { SidebarComputerStatusRow } from '@canopy/ui-app/sidebar';
import {
  POSTHOG_REPLAY_BLOCK_CLASS,
  POSTHOG_REPLAY_MASK_CLASS,
} from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  HostUpdateNotice,
  LocalUpdateNotice,
  actionFailureText,
  useLocalUpdate,
} from '@/components/remote-access/ComputerUpdateNotices';
import {
  getPairedComputersApi,
  usePairedComputersApi,
} from '@/stores/oneWindowStore';
import { pairedSidebarStore } from './paired-computers-sidebar-store';

/*
 * The sidebar row of a paired computer that needs an update before the two
 * computers can connect (CAN-7770). Its tasks aren't listed, only this row:
 * a short status and one action, which opens the update notice the
 * computer's own window shows. Nothing else is offered for it.
 */

/**
 * What the row says under the computer's name, for each step. Short enough
 * to fit beside the action in the narrowest sidebar; the notice the action
 * opens says the rest.
 */
function statusLine(update: RemoteHostUpdateStatus): string {
  const host = update.target === 'host';
  switch (update.phase) {
    case 'ready':
      if (update.reason === 'restarted-without-updating')
        return "Didn't update";
      if (update.reason === 'cancelled-at-host') return 'Update cancelled';
      return host ? 'Needs an update' : 'Update this computer';
    case 'checking':
      return 'Checking…';
    case 'downloading':
      return update.progress === null
        ? 'Downloading…'
        : `Downloading… ${Math.round(Math.min(1, Math.max(0, update.progress)) * 100)}%`;
    case 'downloaded':
      return 'Ready to restart';
    case 'waiting':
      return update.waitingForChats ? 'Waiting for chats' : 'Restarting soon';
    case 'restarting':
      return 'Restarting…';
    case 'reconnecting':
      return 'Reconnecting…';
    case 'not-back':
      return "Hasn't come back";
    case 'up-to-date':
      return 'No update yet';
    case 'failed':
      return "Couldn't update";
    case 'unavailable':
      return 'Update it there';
  }
}

/** Whether the action starts an update from here, rather than explaining. */
function canStartFromHere(update: RemoteHostUpdateStatus): boolean {
  return (
    update.phase === 'ready' ||
    update.phase === 'failed' ||
    update.phase === 'up-to-date'
  );
}

interface RowProps {
  readonly deviceId: string;
  readonly name: string;
}

/** The row's one action: start the update here, or read why not. */
type RowAction = 'update' | 'details';

interface UpdatePopoverProps {
  readonly name: string;
  readonly action: RowAction;
  /** Which computer the update is for: the paired one, or this one. */
  readonly target?: RemoteHostUpdateStatus['target'];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Runs when the person presses the action, before the notice opens. */
  readonly onPress?: () => void;
  readonly children: JSX.Element;
}

function UpdatePopover({
  name,
  action,
  target = 'host',
  open,
  onOpenChange,
  onPress,
  children,
}: UpdatePopoverProps): JSX.Element {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const verbId = useId();
  const nameId = useId();
  const local = target === 'this-computer';
  const verb =
    action === 'update'
      ? local
        ? 'Update this computer'
        : 'Update'
      : 'Update details';
  // Read before the computer's name: "Update details for Mac mini", or,
  // when this computer is the older one, "Update this computer to control
  // Mac mini".
  const lead = local
    ? action === 'update'
      ? 'Update this computer to control'
      : 'Update details for this computer, to control'
    : action === 'update'
      ? 'Update'
      : 'Update details for';
  // The notice drops or disables its action while a step runs. When the
  // focused one goes, focus stays in the notice instead of falling to the
  // page, where the next Tab would close it.
  useEffect(() => {
    const content = contentRef.current;
    if (!open || content === null) return;
    const keepFocus = (): void => {
      const active = content.ownerDocument.activeElement;
      if (active === null || active === content.ownerDocument.body) {
        content.focus({ preventScroll: true });
      }
    };
    const observer = new MutationObserver(keepFocus);
    observer.observe(content, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['disabled'],
    });
    return (): void => observer.disconnect();
  }, [open]);
  // Icon-only, as a sidebar row's actions are, so the status keeps its room
  // in the narrowest rail. Its accessible name ("Update Mac mini") comes from
  // hidden elements, the computer's name blocked for session replay, so no
  // recorded attribute carries it.
  return (
    <span ref={anchorRef} className="inline-flex">
      <span id={verbId} hidden>
        {lead}
      </span>
      <span id={nameId} hidden className={POSTHOG_REPLAY_BLOCK_CLASS}>
        {name}
      </span>
      <Tooltip label={verb}>
        <Button
          ref={buttonRef}
          variant="ghost"
          size="compact"
          iconOnly
          iconShape="nested"
          aria-label={verb}
          aria-labelledby={`${verbId} ${nameId}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            onPress?.();
            onOpenChange(!open);
          }}
          data-testid="sidebar-paired-computer-update"
          data-action={action}
        >
          {action === 'update' ? (
            <ArrowUpIcon aria-hidden="true" />
          ) : (
            <InfoIcon aria-hidden="true" />
          )}
        </Button>
      </Tooltip>
      <Popover
        open={open}
        onOpenChange={onOpenChange}
        anchorRef={anchorRef}
        // Named as its action is: "Update details for Mac mini".
        aria-labelledby={`${verbId} ${nameId}`}
        // The anchor wraps the action for placement; focus goes back to the
        // action itself.
        returnFocusRef={buttonRef}
        placement="bottom-left"
        width="md"
        inset="flush"
      >
        <div ref={contentRef} tabIndex={-1} className="outline-none">
          {children}
        </div>
      </Popover>
    </span>
  );
}

/** The other computer is older: Update asks it to update. */
function HostUpdateRow({
  deviceId,
  name,
  update,
}: RowProps & { readonly update: RemoteHostUpdateStatus }): JSX.Element {
  const api = usePairedComputersApi();
  const [open, setOpen] = useState(false);
  const [startRequested, setStartRequested] = useState(false);
  const runStep = async (action: PairedComputerUpdateAction): Promise<void> => {
    if (api === null) throw new Error('This window lost that computer.');
    await api.update(deviceId, action);
  };
  const startable = canStartFromHere(update);
  return (
    <SidebarComputerStatusRow
      computerName={name}
      status={statusLine(update)}
      data-testid="sidebar-paired-computer-status"
      actions={
        <UpdatePopover
          name={name}
          action={startable ? 'update' : 'details'}
          open={open}
          onOpenChange={setOpen}
          // One press starts it, or tries again; the notice then shows the
          // progress.
          onPress={
            startable && !open ? () => setStartRequested(true) : undefined
          }
        >
          <HostUpdateNotice
            name={name}
            update={update}
            runStep={runStep}
            startRequested={startRequested}
            onStartRequested={() => setStartRequested(false)}
            onReconnect={() => runStep('reconnect')}
            data-testid="sidebar-paired-computer-update-notice"
          />
        </UpdatePopover>
      }
    />
  );
}

/** This computer is older: Update runs this computer's own update. */
function LocalUpdateRow({
  deviceId,
  name,
  update,
}: RowProps & { readonly update: RemoteHostUpdateStatus }): JSX.Element {
  const api = usePairedComputersApi();
  const local = useLocalUpdate(update);
  const [open, setOpen] = useState(false);
  const [startRequested, setStartRequested] = useState(false);
  return (
    <SidebarComputerStatusRow
      computerName={name}
      status={statusLine(local.status)}
      data-testid="sidebar-paired-computer-status"
      actions={
        <UpdatePopover
          name={name}
          action={canStartFromHere(local.status) ? 'update' : 'details'}
          target="this-computer"
          open={open}
          onOpenChange={setOpen}
          // One press starts it, or tries again, as for the other computer.
          onPress={
            canStartFromHere(local.status) && !open
              ? () => setStartRequested(true)
              : undefined
          }
        >
          <LocalUpdateNotice
            name={name}
            update={update}
            startRequested={startRequested}
            onStartRequested={() => setStartRequested(false)}
            onReconnect={async () => {
              await api?.update(deviceId, 'reconnect');
            }}
            data-testid="sidebar-paired-computer-update-notice"
          />
        </UpdatePopover>
      }
    />
  );
}

/**
 * A computer that can only be updated on itself: one released before
 * updates between computers, or one that connects but serves no sidebar.
 * Reconnect reads it again once it has been updated there.
 */
function UpdateThereRow({ deviceId, name }: RowProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reconnect = (): void => {
    setBusy(true);
    setError(null);
    void (async (): Promise<void> => {
      // Read when pressed: the row itself needs nothing from the API.
      const api = getPairedComputersApi();
      if (api === null) throw new Error('This window lost that computer.');
      await api.update(deviceId, 'reconnect');
    })()
      .catch((cause: unknown) =>
        setError(
          actionFailureText(
            toAppError(resolveClientAppError(cause)),
            "Couldn't reconnect. Try again.",
          ),
        ),
      )
      .finally(() => setBusy(false));
  };
  return (
    <SidebarComputerStatusRow
      computerName={name}
      status="Update it there"
      data-testid="sidebar-paired-computer-status"
      actions={
        <UpdatePopover
          name={name}
          action="details"
          open={open}
          onOpenChange={setOpen}
        >
          <Notice
            intent="attention"
            icon={<MacbookIcon size={16} aria-hidden="true" />}
            title={
              <>
                <span className={POSTHOG_REPLAY_MASK_CLASS}>{name}</span> needs
                an update
              </>
            }
            detail={error ?? undefined}
            actions={
              <NoticeButton
                variant="primary"
                busy={busy}
                onClick={reconnect}
                data-testid="remote-host-update-reconnect"
              >
                Reconnect
              </NoticeButton>
            }
            data-testid="sidebar-paired-computer-update-notice"
          >
            Update <span className={POSTHOG_REPLAY_MASK_CLASS}>{name}</span> on
            that computer to see its tasks here.
          </Notice>
        </UpdatePopover>
      }
    />
  );
}

/** The row of a paired computer that needs an update (CAN-7770). */
export function PairedComputerUpdateRow({
  deviceId,
  name,
}: RowProps): JSX.Element {
  const update = useStore(
    pairedSidebarStore,
    (state) => state.computers.get(deviceId)?.update ?? null,
  );
  if (update === null)
    return <UpdateThereRow deviceId={deviceId} name={name} />;
  return update.target === 'host' ? (
    <HostUpdateRow deviceId={deviceId} name={name} update={update} />
  ) : (
    <LocalUpdateRow deviceId={deviceId} name={name} update={update} />
  );
}

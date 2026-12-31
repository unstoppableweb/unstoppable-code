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

type RowAction = 'update' | 'details';

interface UpdatePopoverProps {
  readonly name: string;
  readonly action: RowAction;
  readonly target?: RemoteHostUpdateStatus['target'];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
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
  const lead = local
    ? action === 'update'
      ? 'Update this computer to control'
      : 'Update details for this computer, to control'
    : action === 'update'
      ? 'Update'
      : 'Update details for';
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
        aria-labelledby={`${verbId} ${nameId}`}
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

function UpdateThereRow({ deviceId, name }: RowProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reconnect = (): void => {
    setBusy(true);
    setError(null);
    void (async (): Promise<void> => {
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

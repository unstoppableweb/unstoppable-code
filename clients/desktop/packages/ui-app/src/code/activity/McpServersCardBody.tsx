'use client';

import { type JSX, type ReactNode } from 'react';
import {
  mcpAuthConnectLabel,
  mcpRequirementUnknown,
  type McpCardAuthStatus,
  type StatusGlyphState,
} from '@canopy/ui-shared/lib';
import {
  ActivityCardIconAction,
  ActivityCardItem,
  ActivityCardLinkAction,
  ActivityCardNote,
  ActivityCardState,
  MCP_SIGN_IN_WAITING_LABEL,
  StatusGlyph,
  type McpRowDestination,
} from '@canopy/ui-shared/components';
import { CloseIcon, SettingsIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type {
  McpServersSectionBodyProps,
  McpServersSectionItem,
} from './McpServersSectionBody';

type McpServersCardBodyProps = Pick<
  McpServersSectionBodyProps,
  | 'servers'
  | 'warnings'
  | 'loading'
  | 'error'
  | 'connectingKey'
  | 'disconnectingKey'
  | 'onConnect'
  | 'onDisconnect'
  | 'onCancelSignIn'
  | 'renderRowExtra'
  | 'onOpenDetails'
  | 'getRowNavigation'
  | 'getRowSettings'
  | 'emptyLabel'
  | 'onOpenLoadFailure'
>;

/** Names past this many collapse into "and N more". */
const MCP_WARNING_NAMES_SHOWN = 3;

/**
 * The note under the MCP servers list when some could not be loaded, naming
 * them. Each load warning quotes what failed (`MCP server "github" could not
 * be loaded.`, `Plugin "linear" is not installed.`); a warning that names
 * nothing keeps the general sentence.
 */
export function mcpWarningsNote(warnings: readonly string[]): string {
  const names: string[] = [];
  for (const warning of warnings) {
    const name = /"([^"]+)"/.exec(warning)?.[1];
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  if (names.length === 0) return 'Some MCP servers could not be loaded.';
  const shown = names.slice(0, MCP_WARNING_NAMES_SHOWN);
  const rest = names.length - shown.length;
  const items = rest > 0 ? [...shown, `${rest} more`] : shown;
  const last = items[items.length - 1] ?? '';
  const list =
    items.length === 1
      ? last
      : items.length === 2
        ? `${items[0]} and ${last}`
        : `${items.slice(0, -1).join(', ')}, and ${last}`;
  return `Couldn't load ${list}.`;
}

/** One thing a load warning names, and how it failed, as a short label. */
interface McpLoadFailure {
  readonly name: string;
  readonly state: string;
  /** The warning itself, for the name's tooltip. */
  readonly detail: string;
}

/**
 * The card's rows for load warnings: each quoted name with how it failed
 * (`Plugin "linear" is not installed.` is linear, Not installed). Warnings
 * that name nothing come back apart, for the general note.
 */
function mcpLoadFailures(warnings: readonly string[]): {
  readonly failures: readonly McpLoadFailure[];
  readonly unnamed: boolean;
} {
  const failures: McpLoadFailure[] = [];
  let unnamed = false;
  for (const warning of warnings) {
    const name = /"([^"]+)"/.exec(warning)?.[1];
    if (name === undefined) {
      unnamed = true;
      continue;
    }
    if (failures.some((failure) => failure.name === name)) continue;
    const state = / is not installed/.test(warning)
      ? 'Not installed'
      : / skipped/.test(warning)
        ? 'Skipped'
        : "Couldn't load";
    failures.push({ name, state, detail: warning });
  }
  return { failures, unnamed };
}

/**
 * What failed to load, as rows like the servers': a failed glyph, the name,
 * and how it failed at the right end. A warning that names nothing keeps
 * the general note.
 */
function McpLoadWarnings({
  warnings,
  onOpen,
}: {
  readonly warnings: readonly string[];
  readonly onOpen?: (name: string) => void;
}): JSX.Element | null {
  if (warnings.length === 0) return null;
  const { failures, unnamed } = mcpLoadFailures(warnings);
  return (
    <>
      {failures.length > 0 ? (
        <ul className="flex flex-col" data-testid="mcp-servers-card-warnings">
          {failures.map((failure) => (
            <li key={failure.name}>
              <ActivityCardItem
                icon={<StatusGlyph state="failed" />}
                label={failure.name}
                title={failure.detail}
                onClick={
                  onOpen === undefined
                    ? undefined
                    : (): void => onOpen(failure.name)
                }
                testId="mcp-servers-card-failed"
              >
                <ActivityCardState>{failure.state}</ActivityCardState>
              </ActivityCardItem>
            </li>
          ))}
        </ul>
      ) : null}
      {unnamed ? (
        <ActivityCardNote testId="mcp-servers-card-warnings-note">
          Some MCP servers could not be loaded.
        </ActivityCardNote>
      ) : null}
    </>
  );
}

function openDestination(destination: McpRowDestination): void {
  if (destination.kind === 'button') destination.onActivate();
  else window.open(destination.href, '_blank', 'noopener');
}

function authGlyph(
  status: McpCardAuthStatus,
  canRefresh: boolean | undefined,
): StatusGlyphState {
  if (status === 'error') return 'failed';
  if (
    status === 'not_connected' ||
    (status === 'expired' && canRefresh !== true)
  )
    return 'needs-you';
  return 'done';
}

/**
 * The MCP servers section inside the Activity card: one row per server, its
 * state as a status glyph, and the one action it needs (`Log in`,
 * `Reconnect`) as a link.
 */
export function McpServersCardBody({
  servers,
  warnings,
  loading,
  error,
  connectingKey,
  disconnectingKey = null,
  onConnect,
  onDisconnect,
  onCancelSignIn,
  renderRowExtra,
  onOpenDetails,
  getRowNavigation,
  getRowSettings,
  emptyLabel,
  onOpenLoadFailure,
}: McpServersCardBodyProps): JSX.Element | null {
  const visible = servers;
  const warningNote = (
    <McpLoadWarnings warnings={warnings} onOpen={onOpenLoadFailure} />
  );
  if (loading && servers.length === 0) {
    return (
      <ActivityCardNote testId="mcp-servers-card-loading">
        Checking MCP servers…
      </ActivityCardNote>
    );
  }
  if (error !== null) {
    return (
      <>
        <ActivityCardNote tone="warning" testId="mcp-servers-card-error">
          {error}
        </ActivityCardNote>
        {warningNote}
      </>
    );
  }
  if (servers.length === 0) {
    if (emptyLabel === undefined) {
      return warnings.length > 0 ? warningNote : null;
    }
    return (
      <>
        <ActivityCardNote testId="mcp-servers-card-empty">
          {emptyLabel}
        </ActivityCardNote>
        {warningNote}
      </>
    );
  }
  return (
    <>
      <ul className="flex flex-col" data-testid="mcp-servers-card-list">
        {visible.map((server) => (
          <McpServerCardItem
            key={server.key}
            server={server}
            connecting={
              server.connecting === true || connectingKey === server.key
            }
            disconnecting={
              server.disconnecting === true || disconnectingKey === server.key
            }
            onConnect={onConnect}
            onDisconnect={onDisconnect}
            onCancelSignIn={onCancelSignIn}
            extra={renderRowExtra?.(server)}
            destination={
              server.source === 'shared'
                ? undefined
                : (getRowNavigation?.(server) ??
                  (onOpenDetails === undefined
                    ? undefined
                    : {
                        kind: 'button',
                        onActivate: (): void => onOpenDetails(server),
                      }))
            }
            settings={
              server.source === 'shared' ? undefined : getRowSettings?.(server)
            }
          />
        ))}
      </ul>
      {warningNote}
    </>
  );
}

function McpServerCardItem({
  server,
  connecting,
  disconnecting,
  onConnect,
  onDisconnect,
  onCancelSignIn,
  extra,
  destination,
  settings,
}: {
  readonly server: McpServersSectionItem;
  readonly connecting: boolean;
  readonly disconnecting: boolean;
  readonly onConnect?: (server: McpServersSectionItem) => void;
  readonly onDisconnect?: (server: McpServersSectionItem) => void;
  readonly onCancelSignIn?: (server: McpServersSectionItem) => void;
  readonly extra: ReactNode;
  readonly destination: McpRowDestination | undefined;
  readonly settings: McpRowDestination | undefined;
}): JSX.Element {
  const requirementUnknown = mcpRequirementUnknown(server);
  const authConnectLabel = mcpAuthConnectLabel(
    server.authStatus,
    server.canRefresh,
  );
  const connectLabel =
    authConnectLabel !== undefined
      ? (server.connectActionLabel ??
        (server.authStatus === 'error' ? authConnectLabel : 'Log in'))
      : requirementUnknown
        ? (server.connectLabel ?? 'Connect')
        : undefined;
  const signInUrl = server.signInUrl;
  const waiting =
    signInUrl !== undefined || server.waitingForSignIn === true || connecting;
  const glyph: StatusGlyphState = waiting
    ? 'running'
    : authGlyph(server.authStatus, server.canRefresh);
  const canCancel =
    onCancelSignIn !== undefined &&
    (signInUrl !== undefined ||
      (server.canCancelSignIn === true && connecting));

  // A waiting sign-in reopens its page from the row; otherwise the row
  // opens the server's details, as the panel's name did.
  const onClick =
    signInUrl !== undefined
      ? (): void => {
          window.open(signInUrl, '_blank', 'noopener');
        }
      : destination === undefined
        ? undefined
        : (): void => openDestination(destination);

  const actions = (
    <>
      {!waiting &&
      server.canConnect &&
      connectLabel !== undefined &&
      onConnect !== undefined ? (
        <ActivityCardLinkAction
          onClick={(): void => onConnect(server)}
          disabled={disconnecting || server.connectDisabled === true}
          testId="mcp-servers-card-connect"
        >
          {connectLabel}
        </ActivityCardLinkAction>
      ) : null}
      {server.canDisconnect === true && onDisconnect !== undefined ? (
        <ActivityCardLinkAction
          onClick={(): void => onDisconnect(server)}
          disabled={connecting || disconnecting}
          testId="mcp-servers-card-disconnect"
        >
          Disconnect
        </ActivityCardLinkAction>
      ) : null}
      {canCancel ? (
        <ActivityCardIconAction
          label={`Cancel ${server.displayName} login`}
          onClick={(): void => onCancelSignIn(server)}
          testId="mcp-servers-card-sign-in-cancel"
        >
          <CloseIcon size={12} aria-hidden="true" />
        </ActivityCardIconAction>
      ) : null}
      {settings === undefined ? null : (
        <ActivityCardIconAction
          label={`Open MCP settings for ${server.displayName}`}
          onClick={(): void => openDestination(settings)}
          testId="mcp-servers-card-settings"
        >
          <SettingsIcon />
        </ActivityCardIconAction>
      )}
    </>
  );

  return (
    <li data-testid="mcp-servers-card-row">
      <ActivityCardItem
        icon={<StatusGlyph state={glyph} />}
        label={
          // A name another person chose (an organization's connection).
          server.source === 'shared' ? (
            <span className={REPLAY_MASK_CLASS}>{server.displayName}</span>
          ) : (
            server.displayName
          )
        }
        title={server.displayName}
        onClick={onClick}
        actions={actions}
        testId="mcp-servers-card-name"
      >
        {waiting ? (
          <ActivityCardState>
            {requirementUnknown && signInUrl === undefined
              ? 'Connecting…'
              : MCP_SIGN_IN_WAITING_LABEL}
          </ActivityCardState>
        ) : server.enabled ? undefined : (
          <ActivityCardState>Off</ActivityCardState>
        )}
      </ActivityCardItem>
      {extra === undefined || extra === null || extra === false ? null : (
        <div className="flex flex-col gap-1.5 px-[var(--row-x,10px)] pb-1">
          {extra}
        </div>
      )}
    </li>
  );
}

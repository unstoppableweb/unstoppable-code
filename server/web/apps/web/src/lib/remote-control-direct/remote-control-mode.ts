import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import type {
  DirectComputer,
  DirectFailureCode,
  DirectState,
} from './protocol';

export interface DirectSelection {
  readonly deviceId: string;
  readonly name: string;
}

export type DirectNotice =
  | { readonly kind: 'offline'; readonly computerName: string }
  | { readonly kind: 'host_unsupported'; readonly computerName: string }
  | { readonly kind: 'browser_unsupported' }
  | { readonly kind: 'pair_again'; readonly computerName: string }
  | { readonly kind: 'account_unavailable' }
  | { readonly kind: 'reload' }
  | { readonly kind: 'failure'; readonly code: DirectFailureCode };

export type RemoteControlMode =
  | { readonly kind: 'none' }
  | { readonly kind: 'checking' }
  | { readonly kind: 'pairing' }
  | { readonly kind: 'direct'; readonly computer: DirectComputer }
  | { readonly kind: 'notice'; readonly notice: DirectNotice };

export interface RemoteControlRoutes {
  readonly direct: boolean;
}

export interface RemoteControlModeInput {
  readonly routes: RemoteControlRoutes;
  readonly browser: 'checking' | 'supported' | 'unsupported';
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
  readonly hostUnsupported: ReadonlySet<string>;
  readonly connectFailure: {
    readonly deviceId: string;
    readonly code: DirectFailureCode;
  } | null;
  readonly billingOn: boolean;
}

function accountFailure(
  input: RemoteControlModeInput,
  failure: DirectFailureCode,
): RemoteControlMode {
  switch (failure) {
    case 'superseded':
      return { kind: 'notice', notice: { kind: 'reload' } };
    case 'entitlement_denied':
      return input.billingOn
        ? { kind: 'notice', notice: { kind: 'account_unavailable' } }
        : { kind: 'notice', notice: { kind: 'failure', code: failure } };
    case 'relay_unsupported':
      return { kind: 'notice', notice: { kind: 'failure', code: failure } };
    case 'browser_unsupported':
      return { kind: 'notice', notice: { kind: 'browser_unsupported' } };
    case 'feature_disabled':
      return { kind: 'none' };
    case 'identity_unavailable':
      return input.selection
        ? {
            kind: 'notice',
            notice: {
              kind: 'pair_again',
              computerName: input.selection.name,
            },
          }
        : { kind: 'notice', notice: { kind: 'failure', code: failure } };
    default:
      return { kind: 'notice', notice: { kind: 'failure', code: failure } };
  }
}

export function accountFailureCode({
  connection,
  failure,
}: DirectState): DirectFailureCode | null {
  return connection === 'failed' ||
    failure === 'superseded' ||
    failure === 'entitlement_denied' ||
    failure === 'too_many_devices'
    ? failure
    : null;
}

export function resolveRemoteControlMode(
  input: RemoteControlModeInput,
): RemoteControlMode {
  const { routes, state, selection } = input;
  if (!routes.direct) return { kind: 'none' };
  if (input.browser === 'unsupported')
    return { kind: 'notice', notice: { kind: 'browser_unsupported' } };
  if (input.browser === 'checking' || state === null)
    return selection === null ? { kind: 'pairing' } : { kind: 'checking' };
  const failure = accountFailureCode(state);
  if (failure !== null) return accountFailure(input, failure);
  if (selection === null) return { kind: 'pairing' };
  const computer = state.computers.find(
    (candidate) => candidate.deviceId === selection.deviceId,
  );
  const name = computer?.name || selection.name;
  if (
    input.hostUnsupported.has(selection.deviceId) ||
    computer?.host === 'unsupported'
  )
    return {
      kind: 'notice',
      notice: { kind: 'host_unsupported', computerName: name },
    };
  const relayUp = state.connection === 'connected';
  if (!computer) {
    if (state.connection === 'connecting' || state.connection === 'idle')
      return { kind: 'checking' };
    return {
      kind: 'notice',
      notice: { kind: 'pair_again', computerName: name },
    };
  }
  if (computer.paired !== 'paired')
    return {
      kind: 'notice',
      notice: { kind: 'pair_again', computerName: name },
    };
  if (!computer.online && relayUp)
    return { kind: 'notice', notice: { kind: 'offline', computerName: name } };
  const refused = input.connectFailure;
  if (refused !== null && refused.deviceId === computer.deviceId)
    return refused.code === 'entitlement_denied'
      ? accountFailure(input, refused.code)
      : { kind: 'notice', notice: { kind: 'failure', code: refused.code } };
  return { kind: 'direct', computer };
}

export type DirectSidebarNotice =
  | DirectNotice
  | {
      readonly kind: 'pair_computer';
      readonly computerName: string | null;
      readonly paired: boolean;
    }
  | {
      readonly kind: 'connecting';
      readonly computerName: string;
      readonly reconnecting: boolean;
      readonly stalled?: boolean;
    }
  | { readonly kind: 'rows_unavailable'; readonly computerName: string }
  | { readonly kind: 'files_only'; readonly computerName: string }
  | { readonly kind: 'files_only_empty'; readonly computerName: string }
  | { readonly kind: 'files_unavailable'; readonly computerName: string };

export interface DirectSidebarNoticeInput {
  readonly mode: RemoteControlMode;
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
  readonly closedComputers: ReadonlySet<string>;
  readonly linkStatus: RemoteControlConnectionStatus;
  readonly shellShown: boolean;
  readonly rowsFailed: boolean;
  readonly chatsPending?: boolean;
}

function nameOf(name: string): string {
  return name.trim() === '' ? 'your computer' : name;
}

export function resolveDirectSidebarNotice(
  input: DirectSidebarNoticeInput,
): DirectSidebarNotice | null {
  const { mode } = input;
  switch (mode.kind) {
    case 'none':
      return null;
    case 'notice':
      return mode.notice;
    case 'pairing': {
      const online =
        input.state?.computers.filter(
          (computer) =>
            computer.online &&
            computer.host !== 'unsupported' &&
            !input.closedComputers.has(computer.deviceId),
        ) ?? [];
      const [only] = online;
      if (only === undefined) return null;
      return {
        kind: 'pair_computer',
        computerName: online.length === 1 ? nameOf(only.name) : null,
        paired: online.every((computer) => computer.paired === 'paired'),
      };
    }
    case 'checking':
      return input.selection === null
        ? null
        : {
            kind: 'connecting',
            computerName: nameOf(input.selection.name),
            reconnecting: false,
          };
    case 'direct': {
      const computerName = nameOf(
        mode.computer.name || input.selection?.name || '',
      );
      const filesOnly = mode.computer.filesOnly;
      if (filesOnly !== undefined && input.linkStatus === 'active')
        return input.rowsFailed
          ? { kind: 'files_unavailable', computerName }
          : filesOnly.projects.length === 0
            ? { kind: 'files_only_empty', computerName }
            : input.chatsPending === true
              ? { kind: 'connecting', computerName, reconnecting: false }
              : { kind: 'files_only', computerName };
      if (input.shellShown) return null;
      if (input.linkStatus === 'active' && input.rowsFailed)
        return { kind: 'rows_unavailable', computerName };
      return {
        kind: 'connecting',
        computerName,
        reconnecting: input.linkStatus === 'reconnecting',
      };
    }
  }
}

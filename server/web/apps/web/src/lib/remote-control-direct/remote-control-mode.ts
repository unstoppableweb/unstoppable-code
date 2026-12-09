/**
 * Which way `/chat` reaches the selected computer (CAN-5985), as a pure
 * function of what the server and the direct owner report. Remote Control on
 * web is direct only (CAN-5986): with no device relay there is none.
 *
 * | Condition                                              | Mode              |
 * | ------------------------------------------------------ | ----------------- |
 * | Direct off (no relay configured)                       | none              |
 * | Browser cannot hold the encrypted connection           | D3                |
 * | Relay or host lacks the required features              | D2                |
 * | Plan without Remote Control (token route refusal)      | D5 (billing on)   |
 * | Relay refused this browser over the account device cap | Device-cap notice |
 * | Selected computer lost this browser's pairing          | D4                |
 * | Selected computer offline while the relay is up        | D1                |
 * | Selected, paired, host supported or not yet known      | direct            |
 * | Nothing selected                                       | pairing           |
 *
 * `resolveDirectSidebarNotice` turns a mode and the selected computer's link
 * into what the sidebar says while the computer's rows are missing.
 */
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import type {
  DirectComputer,
  DirectFailureCode,
  DirectState,
} from './protocol';

/** The computer this browser last chose to control, per account. */
export interface DirectSelection {
  readonly deviceId: string;
  readonly name: string;
}

export type DirectNotice =
  /** D1 */
  | { readonly kind: 'offline'; readonly computerName: string }
  /** D2 */
  | { readonly kind: 'host_unsupported'; readonly computerName: string }
  /** D3 */
  | { readonly kind: 'browser_unsupported' }
  /** D4 */
  | { readonly kind: 'pair_again'; readonly computerName: string }
  /** D5: the account may not use Remote Control. It names no plan. */
  | { readonly kind: 'account_unavailable' }
  /** A newer deployment's worker took over; reload. */
  | { readonly kind: 'reload' }
  /** Any other refusal of the whole connection. */
  | { readonly kind: 'failure'; readonly code: DirectFailureCode };

export type RemoteControlMode =
  /** No way to reach a computer from this browser. */
  | { readonly kind: 'none' }
  /** Direct is on; the browser probe or the owner has not answered yet. */
  | { readonly kind: 'checking' }
  /** Direct is on and nothing is selected. */
  | { readonly kind: 'pairing' }
  /** Control this computer directly. */
  | { readonly kind: 'direct'; readonly computer: DirectComputer }
  | { readonly kind: 'notice'; readonly notice: DirectNotice };

/** The server's answer: whether this account may reach a computer. */
export interface RemoteControlRoutes {
  /** Direct Remote Control over the device relay is on. */
  readonly direct: boolean;
}

export interface RemoteControlModeInput {
  readonly routes: RemoteControlRoutes;
  readonly browser: 'checking' | 'supported' | 'unsupported';
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
  /** Computers whose host refused browser controllers at pairing. */
  readonly hostUnsupported: ReadonlySet<string>;
  /**
   * The last refusal opening the selected computer's session that the
   * owner's state does not already show (offline, unpaired and old hosts
   * appear there). It stays until the user tries again.
   */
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

export function resolveRemoteControlMode(
  input: RemoteControlModeInput,
): RemoteControlMode {
  const { routes, state, selection } = input;
  if (!routes.direct) return { kind: 'none' };
  if (input.browser === 'unsupported')
    return { kind: 'notice', notice: { kind: 'browser_unsupported' } };
  if (input.browser === 'checking' || state === null)
    return selection === null ? { kind: 'pairing' } : { kind: 'checking' };
  // These hold while the relay client keeps retrying (the device cap reports
  // `reconnecting`), so they are shown without waiting for `failed`; the
  // owner clears them once the relay accepts this browser again.
  if (
    state.failure === 'superseded' ||
    state.failure === 'entitlement_denied' ||
    state.failure === 'too_many_devices'
  )
    return accountFailure(input, state.failure);
  if (state.connection === 'failed' && state.failure !== null)
    return accountFailure(input, state.failure);
  // Nothing selected: the dialog offers pairing.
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
    // Pins load before the relay connects; until then nothing is known.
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

/**
 * What the sidebar says while a computer's rows are missing, beyond the
 * mode's own notices (D1–D5). Never a silent empty Projects list:
 *
 * - Nothing selected while the account has a computer online: pair it (or
 *   connect to it, when this browser is already paired with it). A browser
 *   the account never paired lists no projects otherwise, with its computer
 *   one dialog away.
 * - A selected computer whose session is opening, dropped, or whose rows are
 *   still being read: connecting, or reconnecting.
 * - An open session whose overview read failed with nothing explaining it:
 *   the rows are unavailable, and Try again reads them once more.
 */
export type DirectSidebarNotice =
  | DirectNotice
  | {
      readonly kind: 'pair_computer';
      /** Null when several computers are online. */
      readonly computerName: string | null;
      /** This browser is already paired with that computer. */
      readonly paired: boolean;
    }
  | {
      readonly kind: 'connecting';
      readonly computerName: string;
      readonly reconnecting: boolean;
      /**
       * Still connecting after the slow-load delay; set by the page, which
       * owns the clock. The notice then offers Try again.
       */
      readonly stalled?: boolean;
    }
  | { readonly kind: 'rows_unavailable'; readonly computerName: string };

export interface DirectSidebarNoticeInput {
  readonly mode: RemoteControlMode;
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
  /** The selected computer's link, as the session reports it. */
  readonly linkStatus: RemoteControlConnectionStatus;
  /**
   * The computer's leg is on screen: its rows, or notices of its own that
   * explain why there are none.
   */
  readonly shellShown: boolean;
  /** The current open session's overview read failed with no rows. */
  readonly rowsFailed: boolean;
}

/** A computer's name for the rail's copy; one with none is "your computer". */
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
      // A computer whose host refuses browser controllers can't be paired.
      const online =
        input.state?.computers.filter(
          (computer) => computer.online && computer.host !== 'unsupported',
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
      if (input.shellShown) return null;
      const computerName = nameOf(
        mode.computer.name || input.selection?.name || '',
      );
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

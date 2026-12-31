import type { BrowserWindow } from 'electron';
import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';
import {
  IPC_CHANNELS,
  type AppAdvisorWindowCommand,
  type AppAdvisorWindowOpenRequest,
  type AppAdvisorWindowState,
  type AppAdvisorWindowUiState,
} from '@canopy/desktop-shared/types';
import { APP_ADVISOR_SELECTION_COMMAND_TYPES } from '../../app-advisor/latest-window-selection';
import type { RemoteAppAdvisorWindowHost } from '../../ipc/app-advisor';
import type {
  AppAdvisorWindowParams,
  AppAdvisorWindowStateParams,
} from '../remote-protocol';
import type { HostBridge } from './bridge-window';

export interface RemoteAppAdvisorSurfaceDeps {
  controllerDeviceId: string;
  bridgeFor: (surface: RemoteSurface) => Promise<HostBridge>;
  bridgeWindow: (surface: RemoteSurface) => BrowserWindow | null;
  requestWindow: (
    params: AppAdvisorWindowParams,
  ) => Promise<AppAdvisorWindowStateParams>;
  sendRequestCommands: (
    request: AppAdvisorWindowOpenRequest | undefined,
    send: (command: AppAdvisorWindowCommand) => void,
    pairedSender: true,
  ) => Promise<unknown>;
  sendToWindow: (
    window: BrowserWindow | null,
    channel: string,
    payload: unknown,
  ) => void;
  redeliverQuestions: (surface: RemoteAppAdvisorSurface) => void;
}

const CLOSED_STATE: AppAdvisorWindowState = {
  open: false,
  focused: false,
  layout: 'full',
};

export class RemoteAppAdvisorSurface implements RemoteAppAdvisorWindowHost {
  private state: AppAdvisorWindowState = CLOSED_STATE;
  private presentation = 0;

  readonly routeKey: string;

  constructor(private readonly deps: RemoteAppAdvisorSurfaceDeps) {
    this.routeKey = deps.controllerDeviceId;
  }

  getMainWindow = (): BrowserWindow | null => this.deps.bridgeWindow('main');

  getAppAdvisorWindow = (): BrowserWindow | null =>
    this.deps.bridgeWindow('app-advisor');

  openAppAdvisorWindow = async (
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState> => {
    this.presentation += 1;
    const presentation = this.presentation;
    const stillWanted = (): boolean => presentation === this.presentation;
    await this.prepare(request, stillWanted);
    if (!stillWanted()) return this.state;
    this.applyState(
      await this.deps.requestWindow({
        action: 'open',
        ...(request?.focus === undefined ? {} : { focus: request.focus }),
        ...(request?.background === undefined
          ? {}
          : { background: request.background }),
      }),
    );
    if (request?.focusComposer === true) {
      this.sendCommand({ type: 'focus_composer' });
    }
    return this.state;
  };

  ensureAppAdvisorWindow = async (
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState> => {
    await this.prepare(request);
    return this.state;
  };

  closeAppAdvisorWindow = async (): Promise<AppAdvisorWindowState> => {
    this.presentation += 1;
    if (this.getAppAdvisorWindow() === null) return this.state;
    this.applyState(await this.deps.requestWindow({ action: 'close' }));
    return this.state;
  };

  toggleAppAdvisorWindow = (
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState> =>
    this.state.open
      ? this.closeAppAdvisorWindow()
      : this.openAppAdvisorWindow({ ...request, focus: true });

  getAppAdvisorWindowState = (): AppAdvisorWindowState => this.state;

  focusMainWindow = async (): Promise<void> => {
    await this.deps.requestWindow({ action: 'focus_main' });
  };

  markAppAdvisorWindowRendererReady = (): AppAdvisorWindowState => {
    this.deps.redeliverQuestions(this);
    return this.state;
  };

  reportAppAdvisorWindowUiState = (state: AppAdvisorWindowUiState): void => {
    this.deps.sendToWindow(
      this.getMainWindow(),
      IPC_CHANNELS.appAdvisorWindowUiStateChanged,
      state,
    );
  };

  applyState(next: AppAdvisorWindowStateParams): void {
    this.state = { open: next.open, focused: next.focused, layout: 'full' };
    const state = this.state;
    for (const window of [this.getMainWindow(), this.getAppAdvisorWindow()]) {
      this.deps.sendToWindow(
        window,
        IPC_CHANNELS.appAdvisorWindowStateChanged,
        state,
      );
    }
  }

  private async prepare(
    request: AppAdvisorWindowOpenRequest | undefined,
    stillWanted?: () => boolean,
  ): Promise<void> {
    await this.deps.bridgeFor('app-advisor');
    this.applyState(await this.deps.requestWindow({ action: 'ensure' }));
    await this.deps.sendRequestCommands(
      request,
      (command) => {
        if (
          stillWanted !== undefined &&
          !stillWanted() &&
          APP_ADVISOR_SELECTION_COMMAND_TYPES.has(command.type)
        ) {
          return;
        }
        this.sendCommand(command);
      },
      true,
    );
  }

  private sendCommand(command: AppAdvisorWindowCommand): void {
    this.deps.sendToWindow(
      this.getAppAdvisorWindow(),
      IPC_CHANNELS.appAdvisorWindowCommand,
      command,
    );
  }
}

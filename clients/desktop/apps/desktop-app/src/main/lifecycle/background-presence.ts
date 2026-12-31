import { Menu, Tray, type NativeImage } from 'electron';
import { activationJourneyAvailable } from '../local-only/hosted-features';

export interface BackgroundPresenceDecision {
  platform: NodeJS.Platform;
  closeToTray: boolean;
}

export function shouldQuitOnAllWindowsClosed(
  decision: BackgroundPresenceDecision,
): boolean {
  if (decision.platform !== 'win32') return decision.platform !== 'darwin';
  return !decision.closeToTray;
}

export function shouldCreateTray(
  decision: BackgroundPresenceDecision,
): boolean {
  return decision.platform === 'win32' && decision.closeToTray;
}

export function shouldDiscloseCloseToTray(options: {
  disclosedAt: string | undefined;
}): boolean {
  return options.disclosedAt === undefined;
}

let closeToTrayEnabled = true;

export function setCloseToTrayPreference(enabled: boolean): void {
  closeToTrayEnabled = enabled;
}

export function isActivationJourneyEnabled(): boolean {
  return activationJourneyAvailable();
}

export function isCloseToTrayEnabled(): boolean {
  return closeToTrayEnabled && isActivationJourneyEnabled();
}

let tray: Tray | null = null;

export interface TrayOptions {
  icon: string | NativeImage;
  appName: string;
  onOpen: () => void;
  onQuit: () => void;
}

export function ensureBackgroundTray(options: TrayOptions): Tray | null {
  if (tray !== null && !tray.isDestroyed()) return tray;
  try {
    tray = new Tray(options.icon);
  } catch {
    tray = null;
    return null;
  }
  tray.setToolTip(options.appName);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Open ${options.appName}`, click: options.onOpen },
      { type: 'separator' },
      { label: 'Quit', click: options.onQuit },
    ]),
  );
  tray.on('click', options.onOpen);
  tray.on('double-click', options.onOpen);
  return tray;
}

export function discloseCloseToTray(appName: string): boolean {
  if (tray === null || tray.isDestroyed()) return false;
  try {
    tray.displayBalloon({
      title: `${appName} is still running`,
      content:
        'Agents keep working in the background. Click the tray icon to reopen, or turn this off in Settings.',
    });
  } catch {}
  return true;
}

let trayOptions: TrayOptions | null = null;

export function setTrayOptions(options: TrayOptions): void {
  trayOptions = options;
}

export function syncBackgroundTray(options: {
  platform: NodeJS.Platform;
  closeToTray: boolean;
}): boolean {
  if (!shouldCreateTray(options)) {
    destroyBackgroundTray();
    return false;
  }
  if (trayOptions === null) return tray !== null && !tray.isDestroyed();
  return ensureBackgroundTray(trayOptions) !== null;
}

export function syncActivationTray(): boolean {
  const options = {
    platform: process.platform,
    closeToTray: isCloseToTrayEnabled(),
  };
  const wanted = shouldCreateTray(options);
  const ready = syncBackgroundTray(options);
  return !wanted || ready;
}

export function destroyBackgroundTray(): void {
  if (tray !== null && !tray.isDestroyed()) {
    tray.destroy();
  }
  tray = null;
}

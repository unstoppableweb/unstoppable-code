import { app, globalShortcut } from 'electron';
import type {
  GlobalFocusShortcutFailureReason,
  GlobalFocusShortcutStatus,
  GlobalFocusShortcutUpdateResponse,
} from '@canopy/desktop-shared/types';
import {
  GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR,
  normalizeAccelerator,
  toShortcutPlatform,
  validateGlobalShortcut,
  type ShortcutPlatform,
} from '@canopy/desktop-shared/lib/global-shortcut-accelerator';
import { isE2eBuild } from '../lib/e2e-gate';

export interface GlobalShortcutRegistrar {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface GlobalFocusShortcutConfig {
  enabled: boolean;
  accelerator: string;
}

export interface GlobalFocusShortcutServiceOptions {
  registrar: GlobalShortcutRegistrar;
  platform: NodeJS.Platform;
  onTrigger: () => void;
  onStatusChanged?: (status: GlobalFocusShortcutStatus) => void;
  now?: () => Date;
}

type StatusFields = Omit<
  GlobalFocusShortcutStatus,
  'platform' | 'lastTriggeredAt'
>;

function sameStatus(
  left: GlobalFocusShortcutStatus,
  right: GlobalFocusShortcutStatus,
): boolean {
  return (
    left.enabled === right.enabled &&
    left.accelerator === right.accelerator &&
    left.registered === right.registered &&
    left.failure === right.failure &&
    left.lastTriggeredAt === right.lastTriggeredAt &&
    left.platform === right.platform
  );
}

export class GlobalFocusShortcutService {
  private readonly registrar: GlobalShortcutRegistrar;
  private readonly platform: ShortcutPlatform;
  private readonly onTrigger: () => void;
  private readonly onStatusChanged?: (
    status: GlobalFocusShortcutStatus,
  ) => void;
  private readonly now: () => Date;
  private activeAccelerator: string | null = null;
  private lastTriggeredAt: string | undefined;
  private status: GlobalFocusShortcutStatus;

  constructor(options: GlobalFocusShortcutServiceOptions) {
    this.registrar = options.registrar;
    this.platform = toShortcutPlatform(options.platform);
    this.onTrigger = options.onTrigger;
    this.onStatusChanged = options.onStatusChanged;
    this.now = options.now ?? ((): Date => new Date());
    this.status = {
      enabled: false,
      accelerator: GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR,
      registered: false,
      platform: this.platform,
    };
  }

  getStatus(): GlobalFocusShortcutStatus {
    return { ...this.status };
  }

  getActiveAccelerator(): string | null {
    return this.activeAccelerator;
  }

  apply(config: GlobalFocusShortcutConfig): GlobalFocusShortcutUpdateResponse {
    const requested =
      typeof config.accelerator === 'string'
        ? config.accelerator
        : GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR;
    const validation = validateGlobalShortcut(requested, this.platform);
    if (config.enabled !== true) {
      this.releaseActive();
      this.setStatus({
        enabled: false,
        accelerator: validation.ok
          ? validation.accelerator
          : GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR,
        registered: false,
      });
      return { ok: true, status: this.getStatus() };
    }

    if (!validation.ok) {
      return this.refuse(requested, validation.reason);
    }

    const accelerator = validation.accelerator;
    if (this.activeAccelerator === accelerator) {
      this.setStatus({ enabled: true, accelerator, registered: true });
      return { ok: true, status: this.getStatus() };
    }

    const previous = this.activeAccelerator;
    const previousProof = this.lastTriggeredAt;
    this.releaseActive();
    const outcome = this.tryRegister(accelerator);
    if (outcome === 'registered') {
      this.activeAccelerator = accelerator;
      this.setStatus({ enabled: true, accelerator, registered: true });
      return { ok: true, status: this.getStatus() };
    }

    if (previous !== null && this.tryRegister(previous) === 'registered') {
      this.activeAccelerator = previous;
      this.lastTriggeredAt = previousProof;
    }
    return this.refuse(accelerator, outcome === 'threw' ? 'invalid' : 'in-use');
  }

  dispose(): void {
    this.releaseActive();
    this.setStatus({
      enabled: this.status.enabled,
      accelerator: this.status.accelerator,
      registered: false,
    });
  }

  private refuse(
    accelerator: string,
    reason: GlobalFocusShortcutFailureReason,
  ): GlobalFocusShortcutUpdateResponse {
    this.setStatus({
      enabled: true,
      accelerator,
      registered: false,
      failure: reason,
    });
    return { ok: false, reason, accelerator, status: this.getStatus() };
  }

  private tryRegister(accelerator: string): 'registered' | 'refused' | 'threw' {
    try {
      return this.registrar.register(accelerator, () => this.handleTrigger())
        ? 'registered'
        : 'refused';
    } catch {
      return 'threw';
    }
  }

  private releaseActive(): void {
    if (this.activeAccelerator === null) return;
    try {
      this.registrar.unregister(this.activeAccelerator);
    } catch {}
    this.activeAccelerator = null;
    this.lastTriggeredAt = undefined;
  }

  private handleTrigger(): void {
    if (this.lastTriggeredAt === undefined) {
      this.lastTriggeredAt = this.now().toISOString();
      this.setStatus({
        enabled: this.status.enabled,
        accelerator: this.status.accelerator,
        registered: this.status.registered,
        ...(this.status.failure !== undefined
          ? { failure: this.status.failure }
          : {}),
      });
    }
    this.onTrigger();
  }

  private setStatus(fields: StatusFields): void {
    const next: GlobalFocusShortcutStatus = {
      ...fields,
      platform: this.platform,
      ...(this.lastTriggeredAt !== undefined
        ? { lastTriggeredAt: this.lastTriggeredAt }
        : {}),
    };
    if (sameStatus(this.status, next)) return;
    this.status = next;
    this.onStatusChanged?.(this.getStatus());
  }
}

export function createElectronGlobalShortcutRegistrar(): GlobalShortcutRegistrar {
  return {
    register: (accelerator, callback): boolean =>
      globalShortcut.register(accelerator, callback),
    unregister: (accelerator): void => {
      globalShortcut.unregister(accelerator);
    },
  };
}

export interface E2eGlobalShortcutFlow {
  inUse: string[];
}

export function parseE2eGlobalShortcutFlow(
  value: string | undefined,
): E2eGlobalShortcutFlow {
  const prefix = 'in-use:';
  if (value === undefined || !value.startsWith(prefix)) return { inUse: [] };
  const inUse = value
    .slice(prefix.length)
    .split(',')
    .map((entry) => normalizeAccelerator(entry.trim()))
    .filter((entry): entry is string => entry !== null);
  return { inUse };
}

export function createE2eGlobalShortcutRegistrar(
  flow: E2eGlobalShortcutFlow,
): GlobalShortcutRegistrar {
  const registered = new Map<string, () => void>();
  const canonical = (accelerator: string): string =>
    normalizeAccelerator(accelerator) ?? accelerator;
  return {
    register(accelerator, callback): boolean {
      const key = canonical(accelerator);
      if (flow.inUse.includes(key) || registered.has(key)) return false;
      registered.set(key, callback);
      return true;
    },
    unregister(accelerator): void {
      registered.delete(canonical(accelerator));
    },
  };
}

export function withRefusedAccelerators(
  registrar: GlobalShortcutRegistrar,
  flow: E2eGlobalShortcutFlow,
): GlobalShortcutRegistrar {
  if (flow.inUse.length === 0) return registrar;
  return {
    register(accelerator, callback): boolean {
      const key = normalizeAccelerator(accelerator) ?? accelerator;
      if (flow.inUse.includes(key)) return false;
      return registrar.register(accelerator, callback);
    },
    unregister(accelerator): void {
      registrar.unregister(accelerator);
    },
  };
}

let service: GlobalFocusShortcutService | null = null;

export type InitializeGlobalFocusShortcutOptions = Omit<
  GlobalFocusShortcutServiceOptions,
  'registrar' | 'platform'
> & { registrar?: GlobalShortcutRegistrar };

export function initializeGlobalFocusShortcutService(
  options: InitializeGlobalFocusShortcutOptions,
): GlobalFocusShortcutService {
  if (service !== null) return service;
  let registrar = options.registrar;
  if (registrar === undefined) {
    if (isE2eBuild()) {
      registrar = createE2eGlobalShortcutRegistrar(
        parseE2eGlobalShortcutFlow(process.env.CANOPY_E2E_GLOBAL_SHORTCUT_FLOW),
      );
    } else {
      registrar = createElectronGlobalShortcutRegistrar();
      if (!app.isPackaged) {
        registrar = withRefusedAccelerators(
          registrar,
          parseE2eGlobalShortcutFlow(
            process.env.CANOPY_DEV_GLOBAL_SHORTCUT_FLOW,
          ),
        );
      }
    }
  }
  service = new GlobalFocusShortcutService({
    registrar,
    platform: process.platform,
    onTrigger: options.onTrigger,
    onStatusChanged: options.onStatusChanged,
    now: options.now,
  });
  return service;
}

export function getGlobalFocusShortcutService(): GlobalFocusShortcutService {
  if (service === null) {
    throw new Error('Global focus shortcut service is not initialized.');
  }
  return service;
}

export function disposeGlobalFocusShortcutService(): void {
  service?.dispose();
}

export function tryGetGlobalFocusShortcutService(): GlobalFocusShortcutService | null {
  return service;
}

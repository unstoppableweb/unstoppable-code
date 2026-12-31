import type {
  App,
  BrowserWindow,
  IpcMain,
  WebContents,
  webContents as electronWebContents,
} from 'electron';
import type { getBrowserProfileService } from '../browser/browser-profile-service';
import type { getBrowserService } from '../browser/browser-service';
import type {
  captureBrowserBoundary,
  observeLoadedTaskReset,
} from './e2e-profile-operation-diagnostics';

interface E2eWindowsBoundaryDiagnosticsDeps {
  app: Pick<App, 'getPath' | 'on' | 'once' | 'removeListener'>;
  ipcMain: Pick<IpcMain, 'removeListener'>;
  BrowserWindow: Pick<typeof BrowserWindow, 'getAllWindows'>;
  webContents: Pick<typeof electronWebContents, 'getAllWebContents'>;
  getMainWindow: () => BrowserWindow | null;
  getBrowserService: typeof getBrowserService;
  getBrowserProfileService: typeof getBrowserProfileService;
  // IPC sites stay in index.ts so the backend census ids do not move.
  firstProjectsLoadChannel: string;
  listenFirstProjectsLoad: (
    listener: (
      event: Electron.IpcMainEvent,
      stage: unknown,
      details: unknown,
    ) => void,
  ) => void;
  sendFirstProjectsLoadStop: (window: BrowserWindow) => void;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  captureBrowserBoundary: typeof captureBrowserBoundary;
  observeLoadedTaskReset: typeof observeLoadedTaskReset;
}

// Called only inside index.ts's build-time E2E gate; importing is inert.
export function installE2eWindowsBoundaryDiagnostics({
  app,
  ipcMain,
  BrowserWindow,
  webContents,
  getMainWindow,
  getBrowserService,
  getBrowserProfileService,
  isRecord,
  captureBrowserBoundary,
  observeLoadedTaskReset,
  firstProjectsLoadChannel,
  listenFirstProjectsLoad,
  sendFirstProjectsLoadStop,
}: E2eWindowsBoundaryDiagnosticsDeps): void {
  if (!__CANOPY_E2E__) return;
  // Selected Windows acceptance fixtures only. Activation shares startup's
  // existing service registration; no diagnostic transport request is added.
  interface WindowsBoundaryDiagnosticsConfig {
    file: string;
    mode: string;
    launchId?: string;
    caseId?: string;
    fixturePid?: number;
    owners?: { projectId: string; worktreeId: string }[];
    firstProjectsLoad?: boolean;
    firstProjectsLoadFile?: string;
  }
  const isWindowsBoundaryDiagnosticsConfig = (
    value: unknown,
  ): value is WindowsBoundaryDiagnosticsConfig => {
    if (
      !isRecord(value) ||
      typeof value.file !== 'string' ||
      typeof value.mode !== 'string'
    )
      return false;
    if (value.launchId !== undefined && typeof value.launchId !== 'string')
      return false;
    if (value.caseId !== undefined && typeof value.caseId !== 'string')
      return false;
    if (value.fixturePid !== undefined && typeof value.fixturePid !== 'number')
      return false;
    if (
      value.firstProjectsLoad !== undefined &&
      typeof value.firstProjectsLoad !== 'boolean'
    )
      return false;
    if (
      value.firstProjectsLoadFile !== undefined &&
      typeof value.firstProjectsLoadFile !== 'string'
    )
      return false;
    return (
      value.owners === undefined ||
      (Array.isArray(value.owners) &&
        value.owners.every(
          (owner) =>
            isRecord(owner) &&
            typeof owner.projectId === 'string' &&
            typeof owner.worktreeId === 'string',
        ))
    );
  };
  const raw = process.env.CANOPY_E2E_WINDOWS_BOUNDARY_DIAGNOSTICS;
  if (raw && raw.length <= 4096) {
    try {
      const parsedConfig: unknown = JSON.parse(raw);
      if (!isWindowsBoundaryDiagnosticsConfig(parsedConfig))
        throw new Error('Invalid fixture diagnostic configuration');
      const config = parsedConfig;
      const fs = process.getBuiltinModule('fs');
      const path = process.getBuiltinModule('path');
      if (
        !path.isAbsolute(config.file) ||
        !config.file.endsWith('.jsonl') ||
        !['setup', 'close', 'loaded-task', 'screenshot'].includes(config.mode)
      )
        throw new Error('Invalid fixture diagnostic output');
      if (
        [config.launchId, config.caseId].some(
          (id) =>
            id !== undefined &&
            (typeof id !== 'string' || !/^[a-z0-9_-]{1,160}$/i.test(id)),
        ) ||
        (config.fixturePid !== undefined &&
          (!Number.isInteger(config.fixturePid) || config.fixturePid <= 0)) ||
        (config.firstProjectsLoad !== undefined &&
          typeof config.firstProjectsLoad !== 'boolean') ||
        (config.firstProjectsLoad === true &&
          (config.mode !== 'close' ||
            typeof config.firstProjectsLoadFile !== 'string' ||
            !path.isAbsolute(config.firstProjectsLoadFile) ||
            !config.firstProjectsLoadFile.endsWith('.jsonl') ||
            config.firstProjectsLoadFile === config.file)) ||
        (config.firstProjectsLoad !== true &&
          config.firstProjectsLoadFile !== undefined) ||
        (config.mode === 'close' &&
          config.owners !== undefined &&
          (!Array.isArray(config.owners) ||
            config.owners.length > 2 ||
            config.owners.some(
              (owner) =>
                !owner ||
                [owner.projectId, owner.worktreeId].some(
                  (id) =>
                    typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id),
                ),
            ))) ||
        (config.mode === 'screenshot' &&
          (config.caseId !== 'two-browser-panels-screenshot' ||
            typeof config.launchId !== 'string' ||
            !Number.isInteger(config.fixturePid) ||
            (config.fixturePid ?? 0) <= 0))
      )
        throw new Error('Invalid fixture diagnostic identity');
      let count = 0,
        size = 0,
        stopped = false;
      const makeLine = (
        stage: string,
        details: Record<string, unknown> = {},
      ): string =>
        JSON.stringify({
          stage,
          pid: process.pid,
          launchId: config.launchId,
          caseId: config.caseId,
          fixturePid: config.fixturePid,
          wallTime: new Date().toISOString(),
          monotonicNs: process.hrtime.bigint().toString(),
          ...details,
        }) + '\n';
      const appendLine = (candidate: string): boolean => {
        if (stopped) return false;
        try {
          let line = candidate;
          const lineBytes = Buffer.byteLength(line);
          if (
            count >= 255 ||
            lineBytes > 16384 ||
            size + lineBytes > 127 * 1024
          ) {
            line = JSON.stringify({ stage: 'observer-truncated' }) + '\n';
            stopped = true;
          }
          fs.appendFileSync(config.file, line);
          count++;
          size += Buffer.byteLength(line);
          return line === candidate;
        } catch {
          stopped = true;
          return false;
        }
      };
      const record = (
        stage: string,
        details: Record<string, unknown> = {},
      ): boolean => {
        if (stopped) return false;
        try {
          return appendLine(makeLine(stage, details));
        } catch {
          stopped = true;
          return false;
        }
      };
      record('app-identity', {
        userDataDir: app.getPath('userData'),
        expectedUserDataDir: process.env.CANOPY_DATA_DIR,
      });
      if (config.firstProjectsLoad === true) {
        const firstProjectsLoadObserverKey =
          '__CANOPY_E2E_FIRST_PROJECTS_LOAD_MAIN__';
        const firstProjectsLoadFile = config.firstProjectsLoadFile;
        const allowedStages = new Set([
          'projects-load-main-entered',
          'projects-load-main-resolved',
          'projects-load-main-rejected',
          'projects-load-renderer-entered',
          'projects-load-renderer-ipc-resolved',
          'projects-load-renderer-superseded',
          'projects-load-renderer-applied',
          'projects-load-renderer-error',
          'projects-load-renderer-completed',
        ]);
        const allowedErrorKinds = new Set([
          'error',
          'type-error',
          'range-error',
          'syntax-error',
          'non-error',
          'unknown',
        ]);
        const allowedErrorCodes = new Set([
          'ENOENT',
          'EACCES',
          'EPERM',
          'EIO',
          'ETIMEDOUT',
          'ECONNRESET',
          'ERR_IPC_CHANNEL_CLOSED',
          'unknown',
        ]);
        const allowedWarningCodes = new Set([
          'invalid-canopy-json',
          'workspace-load-failed',
        ]);
        const allowedPhases = new Set(['caught', 'state-preserved']);
        const allowedSettlementStages = new Set([
          'ipc',
          'post-ipc',
          'post-apply',
        ]);
        const allowedSettlements = new Set(['resolved', 'rejected']);
        const numberKeys = new Set([
          'requestOrdinal',
          'generation',
          'latestGeneration',
          'rendererSequence',
          'rendererTimeMs',
          'itemCount',
          'priorProjectCount',
          'warningCount',
          'invalidIdCount',
          'invalidWarningIdCount',
          'workspaceInspectedCount',
          'workspaceOmittedCount',
          'worktreeInspectedCount',
          'worktreeOmittedCount',
          'warningInspectedCount',
          'warningOmittedCount',
        ]);
        const booleanKeys = new Set([
          'reconciliationAlreadyAttempted',
          'silent',
          'isLoading',
          'hasHydratedProjects',
          'superseded',
          'resolvedThrough',
          'truncated',
          'worktreeCountAvailable',
          'worktreeOmittedCountAvailable',
          'warningTruncated',
        ]);
        const nestedKeys = new Set([
          'loaded',
          'merged',
          'visible',
          'applied',
          'preserved',
        ]);
        let firstProjectsLoadCount = 0;
        let firstProjectsLoadBytes = 0;
        let firstProjectsLoadSequence = 0;
        let firstProjectsLoadReleased = false;
        const safeRead = (
          input: Record<string, unknown>,
          key: string,
        ): unknown => {
          try {
            return input[key];
          } catch {
            return undefined;
          }
        };
        const safeId = (value: unknown): value is string =>
          typeof value === 'string' &&
          value.length <= 128 &&
          /^[a-z0-9._-]+$/i.test(value);
        const sanitizeDetails = (
          input: unknown,
        ): Record<string, unknown> | undefined => {
          if (!input || typeof input !== 'object' || Array.isArray(input))
            return undefined;
          if (!isRecord(input)) return undefined;
          const source = input;
          let remainingWorkspaceIds = 8;
          let remainingWorktreeIds = 32;
          let remainingWarnings = 8;
          let remainingWorkspaceInspections = 16;
          let remainingWorktreeInspections = 64;
          let remainingWarningInspections = 16;
          const sanitizeObject = (
            value: unknown,
            depth = 0,
          ): Record<string, unknown> => {
            if (depth > 1 || !isRecord(value) || Array.isArray(value))
              return {};
            const object = value;
            const projected: Record<string, unknown> = {};
            for (const key of Array.from(numberKeys)) {
              const candidate = safeRead(object, key);
              if (
                typeof candidate === 'number' &&
                Number.isFinite(candidate) &&
                candidate >= 0
              )
                projected[key] = candidate;
            }
            for (const key of Array.from(booleanKeys)) {
              const candidate = safeRead(object, key);
              if (typeof candidate === 'boolean') projected[key] = candidate;
            }
            for (const [key, allowed] of [
              ['errorKind', allowedErrorKinds],
              ['errorCode', allowedErrorCodes],
              ['phase', allowedPhases],
              ['settlementStage', allowedSettlementStages],
              ['settlement', allowedSettlements],
            ] as const) {
              const candidate = safeRead(object, key);
              if (typeof candidate === 'string' && allowed.has(candidate))
                projected[key] = candidate;
            }
            const documentId = safeRead(object, 'documentId');
            if (safeId(documentId)) projected.documentId = documentId;
            for (const [key, remaining] of [
              ['workspaceIds', (): number => remainingWorkspaceIds],
              ['worktreeIds', (): number => remainingWorktreeIds],
            ] as const) {
              const rawValues = safeRead(object, key);
              if (!Array.isArray(rawValues)) continue;
              const values: unknown[] = rawValues;
              const ids: string[] = [];
              let length: number;
              try {
                length = values.length;
              } catch {
                projected[
                  `receiver${key === 'workspaceIds' ? 'Workspace' : 'Worktree'}CountAvailable`
                ] = false;
                continue;
              }
              let inspected = 0;
              for (
                let index = 0;
                index < length &&
                remaining() > 0 &&
                (key === 'workspaceIds'
                  ? remainingWorkspaceInspections > 0
                  : remainingWorktreeInspections > 0);
                index++
              ) {
                inspected++;
                if (key === 'workspaceIds') remainingWorkspaceInspections--;
                else remainingWorktreeInspections--;
                const candidate: unknown = ((): unknown => {
                  try {
                    return values[index];
                  } catch {
                    return undefined;
                  }
                })();
                if (!safeId(candidate)) continue;
                ids.push(candidate);
                if (key === 'workspaceIds') remainingWorkspaceIds--;
                else remainingWorktreeIds--;
              }
              projected[key] = ids;
              const prefix = key === 'workspaceIds' ? 'Workspace' : 'Worktree';
              projected[`receiver${prefix}InspectedCount`] = inspected;
              projected[`receiver${prefix}OmittedCount`] = Math.max(
                0,
                length - inspected,
              );
              if (length > inspected) projected.truncated = true;
            }
            const warnings = safeRead(object, 'warningIdentities');
            if (Array.isArray(warnings)) {
              const identities: Array<Record<string, string>> = [];
              let warningLength: number;
              try {
                warningLength = warnings.length;
              } catch {
                warningLength = 0;
              }
              let warningInspectedCount = 0;
              for (
                let index = 0;
                index < warningLength &&
                remainingWarnings > 0 &&
                remainingWarningInspections > 0;
                index++
              ) {
                warningInspectedCount++;
                remainingWarningInspections--;
                let warning: unknown;
                try {
                  warning = warnings[index];
                } catch {
                  continue;
                }
                if (!isRecord(warning) || Array.isArray(warning)) continue;
                const workspaceId = safeRead(warning, 'workspaceId');
                const code = safeRead(warning, 'code');
                const identity: Record<string, string> = {};
                if (remainingWorkspaceIds > 0 && safeId(workspaceId)) {
                  identity.workspaceId = workspaceId;
                  remainingWorkspaceIds--;
                }
                if (typeof code === 'string' && allowedWarningCodes.has(code))
                  identity.code = code;
                identities.push(identity);
                remainingWarnings--;
              }
              projected.warningIdentities = identities;
              projected.receiverWarningInspectedCount = warningInspectedCount;
              projected.receiverWarningOmittedCount = Math.max(
                0,
                warningLength - warningInspectedCount,
              );
              if (warningLength > warningInspectedCount)
                projected.warningTruncated = true;
            }
            for (const key of Array.from(nestedKeys)) {
              const nested = safeRead(object, key);
              if (
                nested &&
                typeof nested === 'object' &&
                !Array.isArray(nested)
              )
                projected[key] = sanitizeObject(nested, depth + 1);
            }
            return projected;
          };
          return sanitizeObject(source);
        };
        const senderIdentity = (event: {
          sender?: WebContents;
          senderFrame?: Electron.WebFrameMain | null;
        }): Record<string, number> | undefined => {
          try {
            const window = getMainWindow();
            if (
              !window ||
              window.isDestroyed() ||
              event.sender !== window.webContents ||
              !event.senderFrame ||
              event.senderFrame !== event.sender.mainFrame
            )
              return undefined;
            return {
              senderWebContentsId: event.sender.id,
              senderFrameRoutingId: event.senderFrame.routingId,
              senderFrameProcessId: event.senderFrame.processId,
            };
          } catch {
            return undefined;
          }
        };
        const writeSummary = (reason: string): void => {
          if (!firstProjectsLoadFile) return;
          try {
            const line =
              JSON.stringify({
                stage: 'projects-load-observer-summary',
                reason,
                regularEventCount: firstProjectsLoadCount,
                regularBytes: firstProjectsLoadBytes,
              }) + '\n';
            const bytes = Buffer.byteLength(line);
            if (firstProjectsLoadBytes + bytes <= 65536)
              fs.appendFileSync(firstProjectsLoadFile, line);
          } catch {
            /* Disk failure makes the summary unavailable. */
          }
        };
        const writeFirstProjectsLoad = (
          event: {
            sender?: WebContents;
            senderFrame?: Electron.WebFrameMain | null;
          },
          source: 'main' | 'renderer',
          stage: unknown,
          rawDetails: unknown,
        ): void => {
          if (
            firstProjectsLoadReleased ||
            typeof stage !== 'string' ||
            !allowedStages.has(stage) ||
            !firstProjectsLoadFile
          )
            return;
          const sender = senderIdentity(event);
          if (!sender) return;
          const details = sanitizeDetails(rawDetails);
          if (!details) return;
          try {
            const line =
              JSON.stringify({
                stage,
                source,
                pid: process.pid,
                launchId: config.launchId,
                caseId: config.caseId,
                fixturePid: config.fixturePid,
                sequence: firstProjectsLoadSequence + 1,
                receiverWallTime: new Date().toISOString(),
                receiverMonotonicNs: process.hrtime.bigint().toString(),
                ...sender,
                ...details,
              }) + '\n';
            const bytes = Buffer.byteLength(line);
            if (
              firstProjectsLoadCount >= 96 ||
              bytes > 8192 ||
              firstProjectsLoadBytes + bytes > 64512
            ) {
              writeSummary(bytes > 8192 ? 'event-oversize' : 'stream-overflow');
              releaseFirstProjectsLoad();
              return;
            }
            fs.appendFileSync(firstProjectsLoadFile, line);
            firstProjectsLoadCount++;
            firstProjectsLoadBytes += bytes;
            firstProjectsLoadSequence++;
          } catch {
            releaseFirstProjectsLoad();
          }
        };
        const observeMainProjectsLoad = (
          event: Electron.IpcMainInvokeEvent,
          stage: string,
          details: Record<string, unknown>,
        ): void => {
          writeFirstProjectsLoad(event, 'main', stage, details);
        };
        const receiveFirstProjectsLoad = (
          event: Electron.IpcMainEvent,
          stage: unknown,
          details: unknown,
        ): void => {
          writeFirstProjectsLoad(event, 'renderer', stage, details);
        };
        const teardownFirstProjectsLoad = (): void => {
          writeSummary('teardown');
          releaseFirstProjectsLoad();
        };
        const releaseFirstProjectsLoad = (): void => {
          if (firstProjectsLoadReleased) return;
          firstProjectsLoadReleased = true;
          try {
            const window = getMainWindow();
            if (window && !window.isDestroyed())
              sendFirstProjectsLoadStop(window);
          } catch {
            /* Renderer stop delivery is best effort; persistence is retired. */
          }
          clearTimeout(firstProjectsLoadTimer);
          ipcMain.removeListener(
            firstProjectsLoadChannel,
            receiveFirstProjectsLoad,
          );
          app.removeListener('quit', teardownFirstProjectsLoad);
          const descriptor = Object.getOwnPropertyDescriptor(
            globalThis,
            firstProjectsLoadObserverKey,
          );
          if (descriptor?.value === observeMainProjectsLoad)
            Reflect.deleteProperty(globalThis, firstProjectsLoadObserverKey);
        };
        Object.defineProperty(globalThis, firstProjectsLoadObserverKey, {
          configurable: true,
          value: observeMainProjectsLoad,
        });
        listenFirstProjectsLoad(receiveFirstProjectsLoad);
        app.once('quit', teardownFirstProjectsLoad);
        const firstProjectsLoadTimer = setTimeout(() => {
          writeSummary('observer-expired');
          releaseFirstProjectsLoad();
        }, 60000);
        firstProjectsLoadTimer.unref();
      }
      if (config.mode === 'close') {
        const inventory = (stage: string): void => {
          try {
            const windows = BrowserWindow.getAllWindows();
            const contents = webContents.getAllWebContents();
            record(stage, {
              windowCount: windows.length,
              webContentsCount: contents.length,
              windows: windows.slice(0, 32).map((win) => {
                try {
                  return win.isDestroyed()
                    ? { id: win.id, status: 'destroyed' }
                    : {
                        id: win.id,
                        webContentsId: win.webContents.id,
                        status: 'present',
                      };
                } catch {
                  return { status: 'unavailable' };
                }
              }),
              webContents: contents.slice(0, 64).map((wc) => {
                try {
                  return { id: wc.id, type: wc.getType() };
                } catch {
                  return { status: 'unavailable' };
                }
              }),
              owners: (config.owners ?? []).map((owner) =>
                captureBrowserBoundary(
                  getBrowserService(),
                  windows.slice(0, 32),
                  owner,
                ),
              ),
              truncated: windows.length > 32 || contents.length > 64,
            });
          } catch {
            record(stage, { status: 'unavailable' });
          }
        };
        const beforeQuit = (): void => {
          record('main.before-quit');
          inventory('close-entry-inventory');
        };
        const willQuit = (): void => {
          record('main.will-quit');
          inventory('will-quit-inventory');
        };
        const quit = (): void => {
          record('main.quit');
          inventory('quit-inventory');
        };
        app.on('before-quit', beforeQuit);
        app.on('will-quit', willQuit);
        app.on('quit', quit);
        const release = (): void => {
          clearTimeout(timer);
          app.removeListener('before-quit', beforeQuit);
          app.removeListener('will-quit', willQuit);
          app.removeListener('quit', quit);
          app.removeListener('quit', release);
          Reflect.deleteProperty(
            globalThis,
            '__CANOPY_E2E_WINDOWS_BOUNDARY_DIAGNOSTICS__',
          );
        };
        Object.defineProperty(
          globalThis,
          '__CANOPY_E2E_WINDOWS_BOUNDARY_DIAGNOSTICS__',
          {
            configurable: true,
            value: (stage: string): void => {
              record(stage);
              if (stage === 'close-entry') inventory('pre-close-inventory');
            },
          },
        );
        app.once('quit', release);
        const timer = setTimeout(() => {
          release();
          record('observer-expired');
        }, 180000);
        timer.unref();
      } else if (config.mode === 'loaded-task') {
        try {
          observeLoadedTaskReset(
            getBrowserService(),
            getBrowserProfileService(),
            config.owners ?? [],
            (row) => record('operation', row),
          );
          record('loaded-task-observer-armed');
        } catch {
          record('loaded-task-observer-unavailable');
        }
      } else if (config.mode === 'screenshot') {
        const callbackKey = '__CANOPY_E2E_BROWSER_SCREENSHOT_DIAGNOSTICS__';
        const screenshotStage = 'browser-screenshot-observation';
        const screenshotMaximumRows = 64;
        const screenshotMaximumBytes = 81920;
        const screenshotMarkerReserveBytes = 512;
        let screenshotRows = 0;
        let screenshotBytes = 0;
        let screenshotReleased = false;
        const releaseScreenshot = (): void => {
          if (screenshotReleased) return;
          screenshotReleased = true;
          app.removeListener('quit', releaseScreenshot);
          const descriptor = Object.getOwnPropertyDescriptor(
            globalThis,
            callbackKey,
          );
          if (
            descriptor &&
            Object.prototype.hasOwnProperty.call(descriptor, 'value') &&
            descriptor.value === screenshotCallback
          ) {
            Reflect.deleteProperty(globalThis, callbackKey);
          }
        };
        const writeScreenshotMarker = (): void => {
          if (screenshotRows >= screenshotMaximumRows) {
            releaseScreenshot();
            return;
          }
          const line = makeLine(screenshotStage, {
            phase: 'observer-truncated',
          });
          const lineBytes = Buffer.byteLength(line);
          if (
            screenshotBytes + lineBytes <= screenshotMaximumBytes &&
            appendLine(line)
          ) {
            screenshotRows++;
            screenshotBytes += lineBytes;
          }
          releaseScreenshot();
        };
        const read = (input: Record<string, unknown>, key: string): unknown => {
          try {
            const descriptor = Object.getOwnPropertyDescriptor(input, key);
            return descriptor &&
              Object.prototype.hasOwnProperty.call(descriptor, 'value')
              ? descriptor.value
              : undefined;
          } catch {
            return undefined;
          }
        };
        const boundedId = (
          value: unknown,
        ): { value: string; truncated: boolean } | undefined => {
          if (typeof value !== 'string') return undefined;
          let bounded = '';
          let bytes = 0;
          for (const character of value) {
            const characterBytes = Buffer.byteLength(character);
            if (bytes + characterBytes > 128) {
              return { value: bounded, truncated: true };
            }
            bounded += character;
            bytes += characterBytes;
          }
          return { value: bounded, truncated: false };
        };
        const screenshotCallback = (input: unknown): void => {
          if (
            screenshotReleased ||
            !input ||
            typeof input !== 'object' ||
            Array.isArray(input)
          )
            return;
          if (!isRecord(input)) return;
          try {
            const source = input;
            const phase = read(source, 'phase');
            if (
              ![
                'capture-entered',
                'capture-returned',
                'validation',
                'operation-threw',
                'capture-exhausted',
              ].includes(typeof phase === 'string' ? phase : '')
            )
              return;
            const requestSequence = read(source, 'requestSequence');
            const requested = boundedId(read(source, 'requestedBrowserId'));
            const resolved = boundedId(read(source, 'resolvedBrowserId'));
            const attempt = read(source, 'attempt');
            if (
              typeof requestSequence !== 'number' ||
              !Number.isSafeInteger(requestSequence) ||
              requestSequence <= 0 ||
              !requested ||
              !resolved ||
              typeof attempt !== 'number' ||
              !Number.isInteger(attempt) ||
              attempt < 1 ||
              attempt > 3
            )
              return;
            const requestedTruncated = read(
              source,
              'requestedBrowserIdTruncated',
            );
            const resolvedTruncated = read(
              source,
              'resolvedBrowserIdTruncated',
            );
            const projected: Record<string, unknown> = {
              phase,
              requestSequence,
              requestedBrowserId: requested.value,
              requestedBrowserIdTruncated:
                requested.truncated || requestedTruncated === true,
              resolvedBrowserId: resolved.value,
              resolvedBrowserIdTruncated:
                resolved.truncated || resolvedTruncated === true,
              attempt,
            };
            for (const key of ['webContentsId', 'hostWindowId']) {
              const value = read(source, key);
              if (
                value === null ||
                (typeof value === 'number' &&
                  Number.isSafeInteger(value) &&
                  value > 0)
              )
                projected[key] = value;
            }
            const bounds = read(source, 'stateBounds');
            if (bounds === null) projected.stateBounds = null;
            else if (isRecord(bounds) && !Array.isArray(bounds)) {
              try {
                const x = read(bounds, 'x');
                const y = read(bounds, 'y');
                const width = read(bounds, 'width');
                const height = read(bounds, 'height');
                if ([x, y, width, height].every(Number.isFinite)) {
                  projected.stateBounds = { x, y, width, height };
                } else {
                  projected.projectionUnavailable = 'state-bounds';
                }
              } catch {
                projected.projectionUnavailable = 'state-bounds';
              }
            }
            const stateVisible = read(source, 'stateVisible');
            if (stateVisible === null || typeof stateVisible === 'boolean')
              projected.stateVisible = stateVisible;
            if (phase === 'capture-entered' || phase === 'capture-returned') {
              const projectRectangle = (key: string): void => {
                const candidate = read(source, key);
                if (candidate === null) {
                  projected[key] = null;
                  return;
                }
                if (!isRecord(candidate) || Array.isArray(candidate)) return;
                const x = read(candidate, 'x');
                const y = read(candidate, 'y');
                const width = read(candidate, 'width');
                const height = read(candidate, 'height');
                if ([x, y, width, height].every(Number.isFinite)) {
                  projected[key] = { x, y, width, height };
                }
              };
              for (const key of [
                'viewBounds',
                'hostBounds',
                'hostContentBounds',
                'contentViewBounds',
              ]) {
                projectRectangle(key);
              }
              for (const key of [
                'viewVisible',
                'webContentsDestroyed',
                'hostDestroyed',
                'hostVisible',
                'hostMinimized',
                'contentViewVisible',
                'directChildOverflow',
              ]) {
                const value = read(source, key);
                if (value === null || typeof value === 'boolean') {
                  projected[key] = value;
                }
              }
              for (const [key, maximum] of [
                ['directChildCount', Number.MAX_SAFE_INTEGER],
                ['directChildInspectedCount', 32],
              ] as const) {
                const value = read(source, key);
                if (
                  value === null ||
                  (typeof value === 'number' &&
                    Number.isSafeInteger(value) &&
                    value >= 0 &&
                    value <= maximum)
                ) {
                  projected[key] = value;
                }
              }
              const directChildMembership = read(
                source,
                'directChildMembership',
              );
              if (
                [
                  'present',
                  'absent',
                  'unknown-overflow',
                  'unavailable',
                ].includes(
                  typeof directChildMembership === 'string'
                    ? directChildMembership
                    : '',
                )
              ) {
                projected.directChildMembership = directChildMembership;
              }
              const nativeGeometryUnavailable = read(
                source,
                'nativeGeometryUnavailable',
              );
              const allowed = [
                'view-bounds',
                'view-visible',
                'web-contents-destroyed',
                'host-destroyed',
                'host-visible',
                'host-minimized',
                'host-bounds',
                'host-content-bounds',
                'content-view-bounds',
                'content-view-visible',
                'direct-children',
              ];
              if (
                typeof nativeGeometryUnavailable === 'string' &&
                nativeGeometryUnavailable.length > 0 &&
                nativeGeometryUnavailable.length <= allowed.join(',').length
              ) {
                const codes = nativeGeometryUnavailable.split(',');
                const canonicalCodes = allowed.filter((code) =>
                  codes.includes(code),
                );
                if (
                  codes.length === new Set(codes).size &&
                  codes.every((code) => allowed.includes(code)) &&
                  codes.join(',') === canonicalCodes.join(',')
                ) {
                  projected.nativeGeometryUnavailable =
                    nativeGeometryUnavailable;
                }
              }
            }
            for (const key of [
              'captureEnteredNs',
              'captureReturnedNs',
              'validationNs',
            ]) {
              const value = read(source, key);
              if (typeof value === 'string' && /^\d{1,32}$/.test(value))
                projected[key] = value;
            }
            const liveSessionAssertion = read(source, 'liveSessionAssertion');
            if (liveSessionAssertion === 'passed')
              projected.liveSessionAssertion = liveSessionAssertion;
            for (const key of [
              'imageEmpty',
              'encodingPrefixValid',
              'encodingNonempty',
            ]) {
              const value = read(source, key);
              if (
                typeof value === 'boolean' ||
                value === 'not-evaluated' ||
                value === 'operation-threw'
              )
                projected[key] = value;
            }
            const dataUrlLength = read(source, 'dataUrlLength');
            if (
              typeof dataUrlLength === 'number' &&
              Number.isSafeInteger(dataUrlLength) &&
              dataUrlLength >= 0
            )
              projected.dataUrlLength = dataUrlLength;
            const operation = read(source, 'operation');
            if (
              [
                'capture-page',
                'post-capture-live-session-assertion',
                'to-data-url',
                'to-png',
                'is-empty',
                'invalidate',
                'post-invalidate-live-session-assertion',
              ].includes(typeof operation === 'string' ? operation : '')
            )
              projected.operation = operation;
            if (read(source, 'outcome') === 'threw')
              projected.outcome = 'threw';
            const thrownType = read(source, 'thrownType');
            if (
              [
                'undefined',
                'object',
                'boolean',
                'number',
                'bigint',
                'string',
                'symbol',
                'function',
                'null',
              ].includes(typeof thrownType === 'string' ? thrownType : '')
            )
              projected.thrownType = thrownType;
            const projectionUnavailable = read(source, 'projectionUnavailable');
            if (
              typeof projectionUnavailable === 'string' &&
              projectionUnavailable.length <= 128
            )
              projected.projectionUnavailable = projectionUnavailable;
            const line = makeLine(screenshotStage, projected);
            const lineBytes = Buffer.byteLength(line);
            if (
              screenshotRows >= screenshotMaximumRows - 1 ||
              screenshotBytes + lineBytes + screenshotMarkerReserveBytes >
                screenshotMaximumBytes
            ) {
              writeScreenshotMarker();
              return;
            }
            if (!appendLine(line)) {
              releaseScreenshot();
              return;
            }
            screenshotRows++;
            screenshotBytes += lineBytes;
          } catch {
            /* The trusted synchronous observer must remain nonthrowing. */
          }
        };
        if (!stopped) {
          Object.defineProperty(globalThis, callbackKey, {
            configurable: true,
            value: screenshotCallback,
          });
          app.once('quit', releaseScreenshot);
        } else {
          screenshotReleased = true;
        }
      }
    } catch {
      /* Bounded optional observation must not block startup. */
    }
  }
}

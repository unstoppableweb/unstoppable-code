import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  startInitiatedPresentation,
  type InitiatedPresentation,
  type InitiatedPresentationStream,
} from './initiated-presentation';
import type { AppAdvisorToolRuntimeSurfaces } from './runtime';

export const INITIATED_PRESENTATION_CALLER: Readonly<CanopyCallerDescriptor> =
  Object.freeze<CanopyCallerDescriptor>({
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main-initiated-presentation',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.read'],
  });

export const INITIATED_PRESENTATION_MAX_REOPENS = 3;

let latestReady: Promise<void> = Promise.resolve();
let latestSurfaces:
  | Pick<AppAdvisorToolRuntimeSurfaces, 'ensureAppAdvisorWindow'>
  | undefined;

export async function ensureRegisteredAppAdvisorWindow(): Promise<void> {
  if (!latestSurfaces)
    throw new Error('The App Advisor window is not registered.');
  await latestSurfaces.ensureAppAdvisorWindow();
}

export function whenInitiatedPresentationReady(): Promise<void> {
  return latestReady;
}

export interface InitiatedPresentationRegistration {
  ready: Promise<void>;
  stop(): void;
}

export function registerInitiatedPresentation(options: {
  dispatcher: Pick<
    DesktopCanopyDispatcher,
    'openStream' | 'waitToReopenChatEventsForLegacyIpc'
  >;
  surfaces: Pick<AppAdvisorToolRuntimeSurfaces, 'ensureAppAdvisorWindow'>;
  now?: () => Date;
}): InitiatedPresentationRegistration {
  let stopped = false;
  const stopping = new AbortController();
  let current: InitiatedPresentation | undefined;
  let reopensWithoutItem = 0;
  let settleReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    settleReady = resolve;
  });
  latestReady = ready;
  latestSurfaces = options.surfaces;

  const ended = (): void => {
    current?.stop();
    current = undefined;
    if (stopped) return;
    if (reopensWithoutItem >= INITIATED_PRESENTATION_MAX_REOPENS) {
      logMainProcessWarn(
        'The Orchestrator presentation stream stopped reopening',
        { reopens: reopensWithoutItem },
      );
      return;
    }
    void reopen(reopensWithoutItem);
    reopensWithoutItem += 1;
  };

  const openChatEvents = async (
    params: Parameters<
      Parameters<typeof startInitiatedPresentation>[0]['openChatEvents']
    >[0],
  ): Promise<InitiatedPresentationStream> => {
    const handle = await options.dispatcher.openStream(
      'core.chat.events',
      params,
      { caller: INITIATED_PRESENTATION_CALLER },
    );
    return {
      onFrame: (listener) =>
        handle.onFrame((frame) => {
          if (frame.kind === 'item') reopensWithoutItem = 0;
          listener(frame);
          if (frame.kind === 'end' && frame.outcome !== 'cancelled')
            queueMicrotask(ended);
        }),
      close: () => handle.close(),
    };
  };

  const attach = async (): Promise<void> => {
    try {
      const presentation = await startInitiatedPresentation({
        openChatEvents,
        surfaces: options.surfaces,
        ...(options.now ? { now: options.now } : {}),
      });
      if (stopped) presentation.stop();
      else current = presentation;
    } catch (error: unknown) {
      logMainProcessWarn('The Orchestrator presentation stream did not open', {
        error,
      });
      if (!stopped) queueMicrotask(ended);
    } finally {
      settleReady();
    }
  };

  const reopen = async (attempt: number): Promise<void> => {
    try {
      await options.dispatcher.waitToReopenChatEventsForLegacyIpc(
        stopping.signal,
        attempt,
      );
    } catch (error: unknown) {
      if (!stopped)
        logMainProcessWarn(
          'The Orchestrator presentation stream could not reopen',
          { error },
        );
      return;
    }
    if (!stopped) await attach();
  };

  void attach();
  return {
    ready,
    stop(): void {
      if (stopped) return;
      stopped = true;
      stopping.abort();
      current?.stop();
      current = undefined;
    },
  };
}

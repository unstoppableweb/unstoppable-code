import {
  isMcpHostRequestWithdrawal,
  type McpHostRequest,
  type McpHostRequestRespondParams,
  type McpHostRequestsItem,
  type McpHostServingServer,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import type { ReachBackAllowList } from './allow-list';

export interface ReachBackSession {
  readonly items: AsyncIterable<McpHostRequestsItem>;
  respond(answer: McpHostRequestRespondParams): Promise<void>;
  readonly report?: (
    servers: readonly McpHostServingServer[],
  ) => Promise<'reported' | 'not_owned'>;
  close(): Promise<void>;
}

export interface ReachBackServiceDeps {
  readonly isEnabled: () => boolean;
  readonly onEnabledChange: (listener: () => void) => () => void;
  readonly currentAccountId: () => string | null;
  readonly onAccountChange: (listener: () => void) => () => void;
  readonly allowList: ReachBackAllowList;
  readonly open: (signal: AbortSignal) => Promise<ReachBackSession>;
  readonly serve: (
    accountId: string,
    request: McpHostRequest,
    signal: AbortSignal,
  ) => Promise<McpHostRequestRespondParams>;
  readonly closeRoutes: (accountId: string) => void;
  readonly servingOf?: (accountId: string) => Promise<McpHostServingServer[]>;
  readonly onServingChange?: (listener: () => void) => () => void;
}

const RECONNECT_START_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const REPORT_REFRESH_MS = 60_000;
const REPORT_BATCH = 256;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export function createReachBackService(deps: ReachBackServiceDeps): {
  start(): void;
  stop(): Promise<void>;
} {
  let running = false;
  let run: AbortController | null = null;
  let serving: string | null = null;
  let loop: Promise<void> = Promise.resolve();
  const unsubscribe: (() => void)[] = [];

  const shouldServe = async (): Promise<string | null> => {
    if (!running || !deps.isEnabled()) return null;
    const accountId = deps.currentAccountId();
    if (accountId === null) return null;
    return (await deps.allowList.list(accountId)).length > 0 ? accountId : null;
  };

  const startReporting = (
    accountId: string,
    session: ReachBackSession,
    signal: AbortSignal,
  ): (() => Promise<void>) => {
    const send = session.report;
    const servingOf = deps.servingOf;
    if (send === undefined || servingOf === undefined)
      return () => Promise.resolve();
    let chain: Promise<void> = Promise.resolve();
    const report = (): void => {
      chain = chain
        .then(async () => {
          if (signal.aborted) return;
          const servers = await servingOf(accountId);
          for (let at = 0; at < servers.length; at += REPORT_BATCH) {
            if (signal.aborted) return;
            const batch = servers.slice(at, at + REPORT_BATCH);
            if ((await send(batch)) === 'not_owned' && batch.length > 1)
              for (const server of batch) {
                if (signal.aborted) return;
                await send([server]);
              }
          }
        })
        .catch((error: unknown) => {
          if (!signal.aborted)
            logMainProcessWarn(
              '[cloud-reach-back] Serving state could not be reported.',
              error,
            );
        });
    };
    const stops = [
      deps.onServingChange?.(report),
      deps.allowList.onChange((changed) => {
        if (changed === accountId) report();
      }),
    ];
    const refresh = setInterval(report, REPORT_REFRESH_MS);
    report();
    return async () => {
      clearInterval(refresh);
      for (const stop of stops) stop?.();
      await chain;
    };
  };

  const serveStream = async (
    accountId: string,
    session: ReachBackSession,
    signal: AbortSignal,
  ): Promise<void> => {
    const inFlight = new Map<string, AbortController>();
    const answers: Promise<void>[] = [];
    const stopReporting = startReporting(accountId, session, signal);
    try {
      for await (const item of session.items) {
        if (signal.aborted) break;
        if (isMcpHostRequestWithdrawal(item)) {
          inFlight.get(item.requestId)?.abort();
          continue;
        }
        const request = new AbortController();
        inFlight.set(item.requestId, request);
        const deadline = setTimeout(
          () => request.abort(),
          Math.max(0, Date.parse(item.deadlineAt) - Date.now()),
        );
        const stop = AbortSignal.any([request.signal, signal]);
        answers.push(
          deps
            .serve(accountId, item, stop)
            .then((answer) =>
              stop.aborted ? undefined : session.respond(answer),
            )
            .catch((error: unknown) =>
              logMainProcessWarn(
                '[cloud-reach-back] A request could not be answered.',
                error,
              ),
            )
            .finally(() => {
              clearTimeout(deadline);
              inFlight.delete(item.requestId);
            }),
        );
      }
    } finally {
      await stopReporting();
      for (const request of inFlight.values()) request.abort();
      await Promise.allSettled(answers);
    }
  };

  const apply = (): void => {
    run?.abort();
    const current = new AbortController();
    run = current;
    loop = loop.then(async () => {
      const accountId = await shouldServe();
      serving = accountId;
      if (accountId === null || current.signal.aborted) return;
      let backoff = RECONNECT_START_MS;
      try {
        while (!current.signal.aborted) {
          let session: ReachBackSession | null = null;
          try {
            session = await deps.open(current.signal);
            backoff = RECONNECT_START_MS;
            const opened = session;
            current.signal.addEventListener(
              'abort',
              () => void opened.close().catch(() => undefined),
              { once: true },
            );
            await serveStream(accountId, session, current.signal);
          } catch (error) {
            if (!current.signal.aborted)
              logMainProcessWarn(
                '[cloud-reach-back] The request stream dropped.',
                error,
              );
          } finally {
            await session?.close().catch(() => undefined);
          }
          if (current.signal.aborted) break;
          await sleep(backoff, current.signal);
          backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
        }
      } finally {
        deps.closeRoutes(accountId);
      }
    });
  };

  const reconsider = (): void => {
    void shouldServe().then((next) => {
      if (next !== serving) apply();
    });
  };

  return {
    start() {
      if (running) return;
      running = true;
      unsubscribe.push(
        deps.onAccountChange(reconsider),
        deps.allowList.onChange(reconsider),
        deps.onEnabledChange(reconsider),
      );
      apply();
    },
    async stop() {
      running = false;
      for (const stop of unsubscribe.splice(0)) stop();
      run?.abort();
      await loop;
    },
  };
}

import { randomUUID } from 'node:crypto';
import {
  decodeTrackerWitness,
  TRACKER_WITNESS_RESOLVER_KEY,
} from '@canopy/desktop-shared/browser/page-trackers';
import { isCDPRecord, readCDPString } from './cdp-decode';
import type { ExecutionContexts } from './execution-contexts';
import {
  bounded,
  releaseObjectGroup,
  remoteValue,
  resolveNodeObject,
  type HostSend,
} from './host-cdp';
import type {
  ControlHistory,
  TrackerMemory,
  TrackerScope,
} from './model-types';
import {
  createTrackerKey,
  decodeTrackerAnswer,
  decodeTrackerSummary,
  isolatedTrackerSource,
  mainWorldTrackerSource,
  TRACKER_WORLD_NAME,
  trackerCallDeclaration,
} from './trackers';

const QUERY_TIMEOUT_MS = 2_000;
const BATCH = 200;

interface Confirmation {
  contextId: number;
  early: boolean;
  key: string;
  witness: 'tracker' | 'preload';
}

const WITNESS_CALL = `function() { const witness = this[${JSON.stringify(TRACKER_WITNESS_RESOLVER_KEY)}]; return typeof witness === 'function' ? witness() : undefined; }`;

export interface PageTrackerDeps {
  send: HostSend;
  isTopDocument?: (frameId: string, sessionId: string) => boolean;
  preloadContexts?: (frameId: string, sessionId: string) => number[];
}

export class PageTrackers {
  private readonly scripts = new Map<string, string[]>();

  private readonly confirmations = new Map<string, Confirmation>();

  public constructor(
    private readonly deps: PageTrackerDeps,
    private readonly contexts: ExecutionContexts,
    public readonly key: string = createTrackerKey(),
  ) {}

  private isTop(frameId: string, sessionId: string): boolean {
    return this.deps.isTopDocument?.(frameId, sessionId) === true;
  }

  public async install(sessionId: string): Promise<boolean> {
    const previous = this.scripts.get(sessionId) ?? [];
    this.scripts.delete(sessionId);
    for (const identifier of [...previous].reverse()) {
      await this.deps
        .send(
          'Page.removeScriptToEvaluateOnNewDocument',
          { identifier },
          sessionId,
        )
        .catch(() => undefined);
    }
    const register = (params: {
      source: string;
      worldName?: string;
    }): Promise<string | undefined> =>
      this.deps
        .send('Page.addScriptToEvaluateOnNewDocument', params, sessionId)
        .then(scriptIdentifier, () => undefined);
    const [mainId, isolatedId] = await Promise.all([
      register({
        source: mainWorldTrackerSource(this.key, { documents: 'child' }),
      }),
      register({
        source: isolatedTrackerSource(this.key),
        worldName: TRACKER_WORLD_NAME,
      }),
    ]);
    if (mainId === undefined) {
      if (isolatedId !== undefined)
        await this.deps
          .send(
            'Page.removeScriptToEvaluateOnNewDocument',
            { identifier: isolatedId },
            sessionId,
          )
          .catch(() => undefined);
      return false;
    }
    this.scripts.set(
      sessionId,
      isolatedId === undefined ? [mainId] : [mainId, isolatedId],
    );
    return isolatedId !== undefined;
  }

  public forgetSession(sessionId: string): void {
    this.scripts.delete(sessionId);
    for (const key of Array.from(this.confirmations.keys())) {
      if (key.startsWith(`${sessionId}\u0000`)) this.confirmations.delete(key);
    }
  }

  public noteFrameNavigated(frameId: string): void {
    for (const key of Array.from(this.confirmations.keys())) {
      if (key.endsWith(`\u0000${frameId}`)) this.confirmations.delete(key);
    }
  }

  private currentConfirmation(
    frameId: string,
    sessionId: string,
  ): Confirmation | undefined {
    const key = `${sessionId}\u0000${frameId}`;
    const confirmation = this.confirmations.get(key);
    if (!confirmation) return undefined;
    const context = this.contexts.get(sessionId, confirmation.contextId);
    const witnessWorld =
      confirmation.witness === 'tracker'
        ? context?.name === TRACKER_WORLD_NAME
        : context?.isolated === true && context.name !== TRACKER_WORLD_NAME;
    if (context?.frameId !== frameId || !witnessWorld) {
      this.confirmations.delete(key);
      return undefined;
    }
    return confirmation;
  }

  private async confirmTop(
    frameId: string,
    sessionId: string,
  ): Promise<Confirmation | undefined> {
    for (const contextId of this.deps.preloadContexts?.(frameId, sessionId) ??
      []) {
      if (this.contexts.get(sessionId, contextId)?.name === TRACKER_WORLD_NAME)
        continue;
      try {
        const response = await this.deps.send(
          'Runtime.callFunctionOn',
          {
            executionContextId: contextId,
            functionDeclaration: WITNESS_CALL,
            returnByValue: true,
          },
          sessionId,
        );
        const witness = decodeTrackerWitness(remoteValue(response));
        if (!witness) continue;
        const confirmation: Confirmation = {
          contextId,
          early: witness.early,
          key: witness.early ? witness.key : '',
          witness: 'preload',
        };
        this.confirmations.set(`${sessionId}\u0000${frameId}`, confirmation);
        return confirmation;
      } catch {}
    }
    return undefined;
  }

  private async confirm(
    frameId: string,
    sessionId: string,
  ): Promise<Confirmation | undefined> {
    const current = this.currentConfirmation(frameId, sessionId);
    if (current) return current;
    if (this.isTop(frameId, sessionId))
      return this.confirmTop(frameId, sessionId);
    for (const contextId of this.contexts.named(
      frameId,
      sessionId,
      TRACKER_WORLD_NAME,
    )) {
      try {
        const response = await this.deps.send(
          'Runtime.callFunctionOn',
          {
            executionContextId: contextId,
            functionDeclaration: trackerCallDeclaration(this.key, 0),
            returnByValue: true,
          },
          sessionId,
        );
        const answer = decodeTrackerSummary(remoteValue(response));
        if (!answer) continue;
        const confirmation: Confirmation = {
          contextId,
          early: answer.early,
          key: this.key,
          witness: 'tracker',
        };
        this.confirmations.set(`${sessionId}\u0000${frameId}`, confirmation);
        return confirmation;
      } catch {}
    }
    return undefined;
  }

  private async holderContext(
    frameId: string,
    sessionId: string,
    holder: TrackerScope,
  ): Promise<{ contextId: number; key: string } | undefined> {
    const witness = await this.confirm(frameId, sessionId);
    if (!witness?.early) return undefined;
    if (holder === 'light')
      return witness.witness === 'tracker'
        ? { contextId: witness.contextId, key: witness.key }
        : undefined;
    const contextId = this.contexts.mainWorld(frameId, sessionId);
    return contextId === undefined
      ? undefined
      : { contextId, key: witness.key };
  }

  public async summary(
    frameId: string,
    sessionId: string,
    holder: TrackerScope,
  ): Promise<TrackerMemory> {
    const operation = (async (): Promise<TrackerMemory> => {
      const holderContext = await this.holderContext(
        frameId,
        sessionId,
        holder,
      );
      if (holderContext === undefined) return 'unknown';
      const response = await this.deps.send(
        'Runtime.callFunctionOn',
        {
          executionContextId: holderContext.contextId,
          functionDeclaration: trackerCallDeclaration(holderContext.key, 0),
          returnByValue: true,
        },
        sessionId,
      );
      const summary = decodeTrackerSummary(remoteValue(response));
      if (!summary?.early) return 'unknown';
      return summary.remembers ? 'some' : 'none';
    })();
    try {
      return await bounded(operation, QUERY_TIMEOUT_MS);
    } catch {
      return 'unknown';
    }
  }

  public async history(
    frameId: string,
    sessionId: string,
    scope: TrackerScope,
    backendNodeIds: number[],
  ): Promise<ControlHistory[] | undefined> {
    if (backendNodeIds.length === 0) return [];
    const group = `canopy-tracker-${randomUUID()}`;
    const operation = (async (): Promise<ControlHistory[] | undefined> => {
      const holderContext = await this.holderContext(frameId, sessionId, scope);
      if (holderContext === undefined) return undefined;
      const { contextId } = holderContext;
      const statuses: ControlHistory[] = [];
      for (let offset = 0; offset < backendNodeIds.length; offset += BATCH) {
        const batch = backendNodeIds.slice(offset, offset + BATCH);
        const objects = await Promise.all(
          batch.map((backendNodeId) =>
            resolveNodeObject(
              this.deps.send,
              sessionId,
              backendNodeId,
              group,
              contextId,
            ),
          ),
        );
        if (objects.some((objectId) => objectId === undefined))
          return undefined;
        const response = await this.deps.send(
          'Runtime.callFunctionOn',
          {
            executionContextId: contextId,
            functionDeclaration: trackerCallDeclaration(
              holderContext.key,
              batch.length,
            ),
            arguments: objects.map((objectId) => ({ objectId })),
            returnByValue: true,
            objectGroup: group,
          },
          sessionId,
        );
        const answer = decodeTrackerAnswer(remoteValue(response), batch.length);
        if (!answer?.early) return undefined;
        statuses.push(...answer.statuses);
      }
      return statuses;
    })();
    try {
      return await bounded(operation, QUERY_TIMEOUT_MS);
    } catch {
      return undefined;
    } finally {
      releaseObjectGroup(this.deps.send, group, [sessionId]);
      void operation
        .finally(() => releaseObjectGroup(this.deps.send, group, [sessionId]))
        .catch(() => undefined);
    }
  }
}

function scriptIdentifier(response: unknown): string | undefined {
  return isCDPRecord(response) ? readCDPString(response.identifier) : undefined;
}

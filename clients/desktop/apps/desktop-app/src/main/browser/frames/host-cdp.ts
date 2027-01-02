import {
  decodeLayoutScroll,
  isCDPRecord,
  readCDPInteger,
  readCDPString,
} from './cdp-decode';

export type HostSend = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) => Promise<unknown>;

export function bounded<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Page model bridge timed out.')),
      timeoutMs,
    );
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export function remoteValue(response: unknown): unknown {
  return isCDPRecord(response) &&
    response.exceptionDetails === undefined &&
    isCDPRecord(response.result)
    ? response.result.value
    : undefined;
}

export function remoteObjectId(response: unknown): string | undefined {
  return isCDPRecord(response) &&
    response.exceptionDetails === undefined &&
    isCDPRecord(response.result)
    ? readCDPString(response.result.objectId)
    : undefined;
}

export async function resolveNodeObject(
  send: HostSend,
  sessionId: string,
  backendNodeId: number,
  objectGroup: string,
  executionContextId?: number,
): Promise<string | undefined> {
  const response = await send(
    'DOM.resolveNode',
    {
      backendNodeId,
      objectGroup,
      ...(executionContextId === undefined ? {} : { executionContextId }),
    },
    sessionId,
  );
  return isCDPRecord(response) && isCDPRecord(response.object)
    ? readCDPString(response.object.objectId)
    : undefined;
}

export function releaseObjectGroup(
  send: HostSend,
  objectGroup: string,
  sessions: Iterable<string>,
): void {
  for (const sessionId of Array.from(sessions)) {
    void send('Runtime.releaseObjectGroup', { objectGroup }, sessionId).catch(
      () => undefined,
    );
  }
}

export const HOST_WORLD_NAME = 'CanopyPageModelHost';

export async function nodeAtViewportPoint(
  send: HostSend,
  sessionId: string,
  point: { x: number; y: number },
): Promise<{ backendNodeId: number; frameId?: string } | undefined> {
  const scroll = decodeLayoutScroll(
    await send('Page.getLayoutMetrics', {}, sessionId).catch(() => undefined),
  );
  if (!scroll) return undefined;
  const hit = await send(
    'DOM.getNodeForLocation',
    {
      x: Math.round(point.x + scroll.x),
      y: Math.round(point.y + scroll.y),
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    },
    sessionId,
  ).catch(() => undefined);
  if (!isCDPRecord(hit)) return undefined;
  const backendNodeId = readCDPInteger(hit.backendNodeId);
  if (backendNodeId === undefined) return undefined;
  const frameId = readCDPString(hit.frameId);
  return frameId === undefined ? { backendNodeId } : { backendNodeId, frameId };
}

import type { LiveShareHostShareEndParams } from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';

type Handler = (params: LiveShareHostShareEndParams) => void;

let handler: Handler | null = null;
const early: LiveShareHostShareEndParams[] = [];
const EARLY_LIMIT = 64;

export function setLiveShareEntryRemovalHandler(next: Handler): void {
  handler = next;
  for (const params of early.splice(0)) next(params);
}

export function endLiveShareOfRemovedEntry(
  params: LiveShareHostShareEndParams,
): void {
  try {
    if (handler) handler(params);
    else if (early.length < EARLY_LIMIT) early.push(params);
    else
      logMainProcessWarn(
        '[live-share] Removal before live share started was not handed over',
      );
  } catch {}
}

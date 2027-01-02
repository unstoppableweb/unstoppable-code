import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import type { AppError, AppErrorCode } from '@canopy/protocol/app-errors';
import {
  recordSurfacedError,
  recordUserVisibleError,
} from '../lib/surfaced-error-port';
import { rememberUserVisibleError } from '../lib/recent-user-visible-error';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';

export type NoticeErrorChokePoint = 'notice' | 'banner';

const REPLAY_HIDDEN_SELECTOR = `.${REPLAY_BLOCK_CLASS}, .${REPLAY_MASK_CLASS}`;

function recordSighting(
  copy: Element,
  chokePoint: NoticeErrorChokePoint,
  identifier: string,
  displayErrorCode: AppErrorCode | undefined,
): void {
  recordSurfacedError({
    chokePoint,
    identifier,
    surface: chokePoint === 'banner' ? 'banner' : 'inline',
    ...(displayErrorCode === undefined ? {} : { displayErrorCode }),
    text: copy.textContent ?? '',
    textIsSensitive:
      copy.closest(REPLAY_HIDDEN_SELECTOR) !== null ||
      copy.querySelector(REPLAY_HIDDEN_SELECTOR) !== null,
  });
}

export function useNoticeErrorRecording({
  enabled,
  chokePoint,
  identifier,
  textKey,
  displayErrorCode,
}: {
  enabled: boolean;
  chokePoint: NoticeErrorChokePoint;
  identifier: string | undefined;
  textKey: string;
  displayErrorCode: AppErrorCode | undefined;
}): RefObject<HTMLDivElement | null> {
  const copyRef = useRef<HTMLDivElement>(null);
  const lastSighting = useRef<string | null>(null);
  useEffect(() => {
    const copy = copyRef.current;
    if (!enabled || !copy || !identifier) {
      lastSighting.current = null;
      return;
    }
    const sighting = `${chokePoint}\u0000${identifier}\u0000${displayErrorCode ?? ''}\u0000${textKey}`;
    if (lastSighting.current === sighting) return;
    lastSighting.current = sighting;
    recordSighting(copy, chokePoint, identifier, displayErrorCode);
  }, [enabled, chokePoint, identifier, textKey, displayErrorCode]);
  return copyRef;
}

const RECORDED_REFERENCES = new Map<string, string>();
const MAX_RECORDED_REFERENCES = 256;
const CANONICAL_LISTENERS = new Set<() => void>();

function subscribeCanonicalReferences(listener: () => void): () => void {
  CANONICAL_LISTENERS.add(listener);
  return (): void => {
    CANONICAL_LISTENERS.delete(listener);
  };
}

export function useAppErrorRecording(
  error: AppError | null,
  {
    enabled,
    chokePoint,
    identifier,
  }: {
    enabled: boolean;
    chokePoint: NoticeErrorChokePoint;
    identifier: string;
  },
): string | null {
  const own = error?.referenceId ?? null;
  const mapped = useSyncExternalStore(
    subscribeCanonicalReferences,
    () => (own === null ? undefined : RECORDED_REFERENCES.get(own)),
    () => undefined,
  );
  const [learned, setLearned] = useState<{
    readonly own: string;
    readonly canonical: string;
  } | null>(null);
  useEffect(() => {
    if (own === null || mapped === undefined || mapped === own) return;
    setLearned((prev) =>
      prev?.own === own && prev.canonical === mapped
        ? prev
        : { own, canonical: mapped },
    );
  }, [own, mapped]);
  useEffect(() => {
    if (!enabled || !error || !identifier) return;
    const referenceId = RECORDED_REFERENCES.get(error.referenceId);
    rememberUserVisibleError(
      referenceId === undefined ? error : { ...error, referenceId },
    );
    if (error.kind === 'input' || error.recordedBy !== undefined) return;
    if (RECORDED_REFERENCES.has(error.referenceId)) return;
    if (RECORDED_REFERENCES.size >= MAX_RECORDED_REFERENCES) {
      const oldest = RECORDED_REFERENCES.keys().next();
      if (!oldest.done) RECORDED_REFERENCES.delete(oldest.value);
    }
    RECORDED_REFERENCES.set(error.referenceId, error.referenceId);
    const report = recordUserVisibleError({
      chokePoint,
      surface: chokePoint === 'banner' ? 'banner' : 'inline',
      identifier,
      error,
    });
    const canonical = report?.error.referenceId;
    if (canonical !== undefined && canonical !== error.referenceId) {
      RECORDED_REFERENCES.set(error.referenceId, canonical);
      for (const listener of CANONICAL_LISTENERS) listener();
    }
  }, [enabled, error, chokePoint, identifier]);
  if (own === null) return null;
  return mapped ?? (learned?.own === own ? learned.canonical : own);
}

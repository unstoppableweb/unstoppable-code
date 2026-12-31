'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { toAppError } from '@canopy/protocol/app-errors';
import type {
  HarnessCompatibility,
  PluginManifestPreview,
  PluginManifestPreviewResult,
} from '@canopy/protocol/plugins';
import { WORKS_WITH_LEVELS } from '@canopy/ui-shared/lib';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';

export function customizeEntryWithManifestPreview(
  entry: UnifiedPluginEntry,
  preview: PluginManifestPreview,
): UnifiedPluginEntry {
  const own = entry.harnessCompatibility;
  const read = preview.compatibility;
  const harnessCompatibility: HarnessCompatibility | undefined = read
    ? {
        version: own?.version ?? read.version,
        rulesVersion: own?.rulesVersion ?? read.rulesVersion,
        harnesses: { ...read.harnesses, ...own?.harnesses },
      }
    : own;
  const results = Object.entries(harnessCompatibility?.harnesses ?? {});
  const harnessRows = entry.harnessRows?.map((row) => {
    if (row.installation !== 'Unknown until added') return row;
    const result = results.find(([harness]) => harness === row.id)?.[1];
    if (result === undefined) return row;
    return {
      ...row,
      installation: WORKS_WITH_LEVELS.has(result.level)
        ? 'Not installed'
        : 'Not supported',
    } satisfies typeof row;
  });
  return {
    ...entry,
    ...(harnessCompatibility ? { harnessCompatibility } : {}),
    ...(harnessRows ? { harnessRows } : {}),
    ...(entry.bundledSkillNames?.length || preview.skills.length === 0
      ? {}
      : { bundledSkillNames: preview.skills }),
  };
}

export interface CustomizeContentsRead {
  readonly state: 'checking' | 'unavailable' | 'partial' | 'read' | 'listing';
  readonly retry?: () => void;
}

type PreviewRead =
  | {
      readonly key: string;
      readonly phase: 'checking';
      readonly kept?: PluginManifestPreview;
    }
  | {
      readonly key: string;
      readonly phase: 'done';
      readonly preview: PluginManifestPreview | null;
      readonly kept?: PluginManifestPreview;
      readonly nothingToRead?: true;
    };

export function CustomizeManifestPreview({
  entry,
  load,
  enabled = true,
  sourceKey = '',
  notAddedYet = entry.state === 'available',
  children,
}: {
  entry: UnifiedPluginEntry;
  notAddedYet?: boolean;
  sourceKey?: string;
  enabled?: boolean;
  load: (options: {
    readonly retry: boolean;
  }) => Promise<PluginManifestPreviewResult | null>;
  children: (
    shown: UnifiedPluginEntry,
    checking: boolean,
    preview: PluginManifestPreview | undefined,
    contents: CustomizeContentsRead | undefined,
  ) => ReactNode;
}): JSX.Element {
  const wanted = enabled && entry.kind === 'plugin' && notAddedYet;
  const key = JSON.stringify([entry.id, sourceKey]);
  const [read, setRead] = useState<PreviewRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retryKey = useRef<string | null>(null);
  const retry = useCallback((): void => {
    retryKey.current = key;
    setAttempt((count) => count + 1);
  }, [key]);
  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  });
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    const keptOf = (
      previous: PreviewRead | null,
    ): PluginManifestPreview | undefined =>
      previous?.key !== key
        ? undefined
        : previous.phase === 'done'
          ? (previous.preview ?? previous.kept)
          : previous.kept;
    const failed = (): void =>
      setRead((previous) => {
        const kept = keptOf(previous);
        return { key, phase: 'done', preview: null, ...(kept ? { kept } : {}) };
      });
    setRead((previous) => {
      const kept = keptOf(previous);
      return { key, phase: 'checking', ...(kept ? { kept } : {}) };
    });
    const fresh = retryKey.current === key;
    retryKey.current = null;
    loader
      .current({ retry: fresh })
      .then((result) => {
        if (cancelled) return;
        if (result?.ok === false && result.reason === 'unsupported_source')
          setRead({ key, phase: 'done', preview: null, nothingToRead: true });
        else if (result?.ok)
          setRead({ key, phase: 'done', preview: result.preview });
        else failed();
      })
      .catch((failure: unknown) => {
        toAppError(failure);
        if (!cancelled) failed();
      });
    return (): void => {
      cancelled = true;
    };
  }, [key, wanted, attempt]);
  const current = wanted && read?.key === key ? read : null;
  const checking = wanted && (current === null || current.phase === 'checking');
  const known =
    current?.phase === 'done'
      ? (current.preview ?? current.kept)
      : current?.kept;
  const shown = known ? customizeEntryWithManifestPreview(entry, known) : entry;
  const contents: CustomizeContentsRead | undefined = !wanted
    ? undefined
    : checking
      ? { state: 'checking' }
      : current?.phase === 'done' && current.nothingToRead === true
        ? { state: 'listing' }
        : current?.phase === 'done' && current.preview === null
          ? { state: 'unavailable', retry }
          : current?.phase === 'done' && current.preview?.partial === true
            ? { state: 'partial', retry }
            : { state: 'read' };
  return <>{children(shown, checking, known, contents)}</>;
}

'use client';
import { useEffect, useState, type JSX } from 'react';
import {
  CuratedPipelinePreviewDialog,
  PipelineTemplatesSection,
} from '@canopy/ui-shared';
import {
  isCuratedPipelineDetail,
  type CuratedPipelineDetail,
  type CuratedPipelineListResponse,
  type CuratedPipelineSummary,
} from '@canopy/protocol/pipeline-catalog';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { CURATED_PIPELINES_PATH } from '@/lib/first-screen/first-screen-paths';
import { useGuestGate } from '@/components/guest-gate';
import { currentGuestReturnPath } from '@/components/remote-control/sidebar/guest-sign-in';
import {
  CURATED_PIPELINE_SIGN_IN_PROMPT,
  useRemoteControlCuratedPipelineList,
  type RemoteControlCuratedPipelineList,
} from './use-remote-control-curated-pipeline-list';

export {
  curatedPipelineListUrl,
  fetchCuratedPipelinePage,
} from './use-remote-control-curated-pipeline-list';

/** Backend-relative — see `lib/backend-api/base.ts`. */
const BASE = CURATED_PIPELINES_PATH;
export async function fetchCuratedPipelineDetail(
  key: string,
  signal?: AbortSignal,
): Promise<CuratedPipelineDetail> {
  const response = await fetchBackendUrl(
    `${BASE}/${encodeURIComponent(key)}/content`,
    { signal },
  );
  if (!response.ok)
    throw new Error(
      response.status === 404
        ? 'This curated workflow is no longer available'
        : 'Could not load workflow details',
    );
  const body: unknown = await response.json();
  if (!isCuratedPipelineDetail(body))
    throw new Error('Unexpected workflow detail response');
  return body;
}
/**
 * Adding a template to a desktop ran over its Portal session, which is
 * retired (CAN-5986): the shared catalog shows Add disabled with this reason,
 * and Download stays available.
 */
const IMPORT_UNAVAILABLE_REASON =
  'Add this workflow from the desktop app, or download it.';

/** Add is never enabled here, so the shared catalog never calls it. */
function importUnavailable(): void {}

/** The selected template's content, read from the cloud catalog. */
function useRemoteControlCuratedPipelineDetail({
  selectedKey,
  seeded,
}: {
  selectedKey: string | null;
  /** A seeded (signed-out) catalog opens no detail. */
  seeded: boolean;
}) {
  const [detail, setDetail] = useState<CuratedPipelineDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    // A selected catalog key starts a new external content request.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDetail(null);
    setDetailError(null);
    if (selectedKey === null || seeded) {
      setDetailLoading(false);
      return () => controller.abort();
    }
    setDetailLoading(true);
    void fetchCuratedPipelineDetail(selectedKey, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setDetail(value);
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setDetailError(
            error instanceof Error
              ? error.message
              : 'Could not load workflow details',
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => controller.abort();
  }, [selectedKey, seeded]);
  const onDownload = (selected: CuratedPipelineDetail): void => {
    const url = URL.createObjectURL(
      new Blob([selected.rawPipeline], {
        type: 'application/yaml;charset=utf-8',
      }),
    );
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${selected.key}.yaml`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  return {
    detail,
    detailLoading,
    detailError,
    onImport: importUnavailable,
    onDownload,
    importDisabledReason: IMPORT_UNAVAILABLE_REASON,
  };
}

export interface RemoteControlCuratedPipelinesProps {
  cloudDisplayName: string;
  /**
   * The server-loaded first page, for a visitor with no account (CAN-2989).
   * When set the catalog is read-only and issues no request at all — the list
   * endpoint is account-scoped — so an empty seed is rendered as empty, never
   * refetched. Opening a pipeline asks the visitor to sign in.
   */
  seed?: CuratedPipelineListResponse;
}

/** Catalog discovery is server-backed and does not depend on a live desktop inventory. */
export function RemoteControlCuratedPipelines({
  cloudDisplayName,
  seed,
}: RemoteControlCuratedPipelinesProps): JSX.Element {
  const seeded = seed !== undefined;
  const guestGate = useGuestGate();
  const list = useRemoteControlCuratedPipelineList({ seed });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const detail = useRemoteControlCuratedPipelineDetail({ selectedKey, seeded });
  return (
    <PipelineTemplatesSection
      catalog={{
        cloudDisplayName,
        ...list,
        ...detail,
        selectedKey,
        onSelect: (row) => {
          if (seeded) {
            guestGate.interceptSignIn({
              ...CURATED_PIPELINE_SIGN_IN_PROMPT,
              callbackUrl: currentGuestReturnPath(),
            });
            return;
          }
          setSelectedKey(row.key);
        },
        onBack: () => setSelectedKey(null),
      }}
    />
  );
}

export interface RemoteControlCuratedPipelinePreviewProps {
  cloudDisplayName: string;
  /** The Browse list's catalog read, which the preview's catalog shares. */
  list: RemoteControlCuratedPipelineList;
  /** `null` while closed; the host keeps it mounted to keep its import lock. */
  selectedKey: string | null;
  onSelect: (row: CuratedPipelineSummary) => void;
  onClose: () => void;
}

/**
 * A curated template opened from Marketplace's Browse list, in the preview
 * the desktop opens from its own Browse list.
 */
export function RemoteControlCuratedPipelinePreview({
  cloudDisplayName,
  list,
  selectedKey,
  onSelect,
  onClose,
}: RemoteControlCuratedPipelinePreviewProps): JSX.Element | null {
  const detail = useRemoteControlCuratedPipelineDetail({
    selectedKey,
    seeded: false,
  });
  return (
    <CuratedPipelinePreviewDialog
      catalog={{
        cloudDisplayName,
        ...list,
        ...detail,
        selectedKey,
        onSelect,
        onBack: onClose,
      }}
    />
  );
}

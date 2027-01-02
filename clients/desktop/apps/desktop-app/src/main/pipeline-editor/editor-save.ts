import * as yaml from 'js-yaml';
import type {
  PipelineEditorSavedRecord,
  PipelineEditorSaveSnapshot,
} from '@canopy/desktop-shared/types';
import type {
  PipelinePromotedReconciliation,
  SharedPipelineDetail,
} from '@canopy/execution-engine/types/pipeline';
import type { WorkflowProvenanceChat } from '@canopy/protocol/pipelines';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';

function withoutDocument(
  detail: SharedPipelineDetail,
): Omit<SharedPipelineDetail, 'rawPipeline'> {
  const { rawPipeline, ...metadata } = detail;
  void rawPipeline;
  return metadata;
}

export type PipelineEditorSaveOutcome =
  | { ok: true; saved?: PipelineEditorSavedRecord }
  | {
      ok: false;
      error: string;
      reconciliationRequired?: PipelinePromotedReconciliation;
    };

export const UNATTENDED_ASSISTANT_SAVE_REFUSED =
  'The workflow assistant saves only in a turn the person started from its chat. The changes stay in the editor; ask the person to review and save them.';

export async function savePipelineEditorSnapshot(
  snapshot: PipelineEditorSaveSnapshot,
  chat?: WorkflowProvenanceChat,
  personTurn = false,
  newPipelineOwner?: string,
): Promise<PipelineEditorSaveOutcome> {
  if (!personTurn)
    return { ok: false, error: UNATTENDED_ASSISTANT_SAVE_REFUSED };
  const { target, pipeline } = snapshot;
  const { saveEditorPipeline, updateSharedPipelineFromEditor } =
    await import('../pipelines/pipeline-handlers');
  if (target.sharedRemoteId) {
    const result = await updateSharedPipelineFromEditor({
      remoteId: target.sharedRemoteId,
      rawPipeline: yaml.dump({ pipeline }, { lineWidth: 120, noRefs: true }),
    });
    if (!result.success) return { ok: false, error: result.error };
    return {
      ok: true,
      saved: { kind: 'shared', detail: withoutDocument(result.data) },
    };
  }
  const expectedRevision =
    target.persistedId && target.source === 'user'
      ? (target.revision ?? 0)
      : undefined;
  const result = await saveEditorPipeline(
    {
      ...(target.persistedId ? { id: target.persistedId } : {}),
      ...(target.draftKey ? { draftKey: target.draftKey } : {}),
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      name: pipeline.name,
      description: pipeline.description ?? '',
      icon: pipeline.icon ?? '',
      content: pipeline,
    },
    'person',
    chat && workflowAuthorForAgentChat(chat),
    undefined,
    newPipelineOwner,
  );
  if (!result.success)
    return {
      ok: false,
      error:
        result.scheduleRefusal === 'needs_confirmation'
          ? `${result.error ?? ''} Ask the person to make this change from the workflow's page, where they can confirm it.`
          : (result.error ?? 'Failed to save workflow'),
      ...(result.promotedPipeline
        ? { reconciliationRequired: result.promotedPipeline }
        : {}),
    };
  return result.data
    ? { ok: true, saved: { kind: 'stored', info: result.data } }
    : { ok: true };
}

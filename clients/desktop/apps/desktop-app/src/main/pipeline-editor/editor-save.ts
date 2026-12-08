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

/** The window gets a share's metadata, never its document again. */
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

/**
 * An unattended turn's save would be an agent's write with no agent marker
 * to restrict its runs (a marker naming the assistant chat is read as the
 * person's), so only a turn the person started saves.
 */
export const UNATTENDED_ASSISTANT_SAVE_REFUSED =
  'The workflow assistant saves only in a turn the person started from its chat. The changes stay in the editor; ask the person to review and save them.';

/**
 * CAN-5822: saves the draft a Pipeline Editor holds, exactly as its Save
 * button does, from main. A stored pipeline goes through
 * `core.pipeline.definition.upsert` with the revision the editor loaded, so
 * an agent's save never overwrites a newer definition; a shared one goes
 * back to its share. `personTurn`: the person started the assistant's turn,
 * so the save is theirs; any other turn's save is refused and writes nothing.
 */
export async function savePipelineEditorSnapshot(
  snapshot: PipelineEditorSaveSnapshot,
  chat?: WorkflowProvenanceChat,
  personTurn = false,
  /** The owner a new draft is saved for: the turn's, not the selected one. */
  newPipelineOwner?: string,
): Promise<PipelineEditorSaveOutcome> {
  if (!personTurn)
    return { ok: false, error: UNATTENDED_ASSISTANT_SAVE_REFUSED };
  const { target, pipeline } = snapshot;
  // Deferred: the pipeline handlers pull in the whole pipeline service graph.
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
  // In a turn the person started, the assistant's save is theirs: it takes
  // the runs over and approves, as their Save does. The history names the
  // assistant.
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
      // CAN-5782: only a person can confirm, on the workflow's page.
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

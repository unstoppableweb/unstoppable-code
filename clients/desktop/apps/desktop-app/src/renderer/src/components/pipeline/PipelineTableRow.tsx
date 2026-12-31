import { ControlButton } from '@canopy/ui-shared/components';
import { Surface } from '@canopy/ui-shared/components';
import { type JSX, useState } from 'react';
import type {
  PipelineExecutionScope,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import {
  CheckIcon,
  CopyIcon,
  DocumentSearchIcon,
  EyeIcon,
  EyeOffIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons';
import {
  DocumentPencilIcon,
  ShareIcon,
  LinkIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { PipelineShareLabel } from './PipelineShareLabel';
import { PipelineTriggerDetails } from './PipelineTriggerBadge';
import { getTriggerMeta } from './pipeline-trigger-meta';
import { PIPELINE_SOURCE_META } from './pipeline-source-meta';
import { PIPELINE_EXECUTION_SCOPE_META } from './pipeline-execution-scope-meta';
import { readPipelineInfoScopes } from '@/lib/pipelineExecutionScope';
import { resolveSharedPipelineUrl } from '@/lib/share-links';
import { pipelineSharePath } from '@canopy/protocol/pipelines';
import { useClipboardCopy } from '@/hooks/useClipboardCopy';
import {
  Tooltip,
  TableActionButton,
  TableActionsCell,
} from '@canopy/ui-shared';
import {
  Badge,
  DataTableCell,
  DataTableRow,
  Heading,
} from '@canopy/ui-shared/components';
import { markdownDescriptionToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';

function ExecutionScopeDetails({
  scope,
}: {
  scope: PipelineExecutionScope;
}): JSX.Element {
  const meta = PIPELINE_EXECUTION_SCOPE_META[scope];

  return (
    <Tooltip label={meta.description}>
      <ControlButton
        type="button"
        aria-label={`${meta.label}: ${meta.description}`}
        presentation="workflow-scope-info"
      >
        <Badge>{meta.label}</Badge>
      </ControlButton>
    </Tooltip>
  );
}

type ShareLinkAction = { sharePath: string };

function resolveShareLinkAction(
  pipeline: PipelineInfo,
): ShareLinkAction | null {
  if (pipeline.publicShare) {
    return { sharePath: pipeline.publicShare.sharePath };
  }
  if (pipeline.source !== 'shared' || !pipeline.remoteId) return null;
  if (
    pipeline.shareScope === 'team' ||
    pipeline.shareScope === 'organization'
  ) {
    return { sharePath: pipelineSharePath(pipeline.remoteId) };
  }
  return null;
}

interface PipelineTableRowProps {
  pipeline: PipelineInfo;
  enabled: boolean;
  onToggleEnabled: (enabled: boolean) => Promise<void>;
  onEdit: (pipeline: PipelineInfo) => void;
  onDelete: (id: string) => Promise<void>;
  onDuplicate: (pipeline: PipelineInfo) => Promise<void>;
  onShare?: (pipeline: PipelineInfo) => void;
  sharePending?: boolean;
}

export function PipelineTableRow({
  pipeline,
  enabled,
  onToggleEnabled,
  onEdit,
  onDelete,
  onDuplicate,
  onShare,
  sharePending = false,
}: PipelineTableRowProps): JSX.Element {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toggling, setToggling] = useState(false);
  const { copied, copy } = useClipboardCopy();
  const description = markdownDescriptionToPlainText(pipeline.description);

  async function handleToggleEnabled(): Promise<void> {
    setToggling(true);
    try {
      await onToggleEnabled(!enabled);
    } finally {
      setToggling(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    try {
      await onDelete(pipeline.id);
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  async function handleDuplicate(): Promise<void> {
    setBusy(true);
    try {
      await onDuplicate(pipeline);
    } finally {
      setBusy(false);
    }
  }

  const isShared = pipeline.source === 'shared';
  const sharedCanUpdate = isShared && pipeline.canUpdate === true;
  const sharedCanDelete = isShared && pipeline.canDelete === true;
  const isReadonly =
    pipeline.source === 'bundled' ||
    pipeline.source === 'curated' ||
    pipeline.source === 'project' ||
    (isShared && !sharedCanUpdate);
  const shareLink = resolveShareLinkAction(pipeline);
  const showDuplicate = pipeline.source !== 'user';
  const triggers = (pipeline.triggerTypes ?? []).filter(
    (type) => getTriggerMeta(type) !== null,
  );
  const sourceMeta = PIPELINE_SOURCE_META[pipeline.source];
  const executionScopes = readPipelineInfoScopes(pipeline);

  return (
    <DataTableRow
      data-testid={`pipeline-row-${pipeline.source === 'curated' ? pipeline.id : `${pipeline.source}:${pipeline.id}`}`}
      dimmed={!enabled}
    >
      <DataTableCell tone="primary">
        <div className="flex items-center gap-3 min-w-0">
          <Surface variant="workflow-icon">{pipeline.icon || '⚡'}</Surface>
          <div className="min-w-0">
            <Heading level={3} variant="title" truncate>
              {pipeline.name}
            </Heading>
            {description && (
              <p className="text-xs fg-secondary mt-0.5 truncate">
                {description}
              </p>
            )}
          </div>
        </div>
      </DataTableCell>

      <DataTableCell>
        <div className="flex items-center gap-1.5 flex-wrap">
          <Badge className="shrink-0">{sourceMeta.label}</Badge>
          {isShared && (
            <PipelineShareLabel
              shareScope={pipeline.shareScope}
              owner={pipeline.owner}
            />
          )}
        </div>
      </DataTableCell>

      <DataTableCell>
        <div
          className="flex items-center gap-1.5 flex-wrap"
          data-testid={`pipeline-scope-${pipeline.id}`}
        >
          {executionScopes.map((scope) => (
            <ExecutionScopeDetails key={`scope-${scope}`} scope={scope} />
          ))}
        </div>
      </DataTableCell>

      <DataTableCell>
        {triggers.length > 0 ? (
          <div className="flex items-center gap-1.5">
            {triggers.map((t) => (
              <PipelineTriggerDetails key={t} type={t} />
            ))}
          </div>
        ) : (
          <span className="text-xs fg-secondary">—</span>
        )}
      </DataTableCell>

      <DataTableCell align="right">
        <TableActionsCell
          onFocusLeave={(): void => setConfirmDelete(false)}
          onEscape={(): boolean => {
            if (!confirmDelete) {
              return false;
            }
            setConfirmDelete(false);
            return true;
          }}
        >
          <TableActionButton
            label={enabled ? 'Disable workflow' : 'Enable workflow'}
            onClick={(): void => {
              void handleToggleEnabled();
            }}
            disabled={toggling}
            testId={`pipeline-toggle-enabled-${pipeline.id}`}
          >
            {enabled ? <EyeIcon size="sm" /> : <EyeOffIcon size="sm" />}
          </TableActionButton>

          {shareLink && (
            <TableActionButton
              label={copied ? 'Copied' : 'Copy share link'}
              onClick={(): void => {
                const { sharePath } = shareLink;
                void resolveSharedPipelineUrl(sharePath).then((url) =>
                  copy(url ?? sharePath),
                );
              }}
              testId={`pipeline-copy-link-${pipeline.id}`}
            >
              {copied ? (
                <CheckIcon size="sm" />
              ) : (
                <LinkIcon size="sm" aria-hidden />
              )}
            </TableActionButton>
          )}

          <TableActionButton
            label={isReadonly ? 'View' : 'Edit'}
            onClick={(): void => onEdit(pipeline)}
            testId={`pipeline-edit-${pipeline.id}`}
          >
            {isReadonly ? (
              <DocumentSearchIcon size="sm" />
            ) : (
              <DocumentPencilIcon size="sm" />
            )}
          </TableActionButton>

          {onShare && (
            <TableActionButton
              label="Share"
              onClick={(): void => onShare(pipeline)}
              disabled={sharePending}
              testId={`pipeline-share-${pipeline.id}`}
            >
              <ShareIcon size="sm" />
            </TableActionButton>
          )}

          {showDuplicate && (
            <TableActionButton
              label="Duplicate"
              onClick={(): void => {
                void handleDuplicate();
              }}
              disabled={busy}
              testId={`pipeline-duplicate-${pipeline.id}`}
            >
              <CopyIcon size="sm" />
            </TableActionButton>
          )}

          {(pipeline.source === 'user' || sharedCanDelete) && (
            <TableActionButton
              label={confirmDelete ? 'Confirm delete' : 'Delete'}
              onClick={(): void => {
                void handleDelete();
              }}
              disabled={busy}
              tone={confirmDelete ? 'destructive' : 'default'}
              testId={`pipeline-delete-${pipeline.id}`}
            >
              <TrashIcon size="sm" />
            </TableActionButton>
          )}
        </TableActionsCell>
      </DataTableCell>
    </DataTableRow>
  );
}

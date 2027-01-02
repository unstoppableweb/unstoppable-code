import { DocumentProse } from '@canopy/ui-shared/components/Markdown';
import {
  useCallback,
  useEffect,
  useId,
  useState,
  type ComponentProps,
  type FormEvent,
  type JSX,
} from 'react';
import type { WorkspaceNoteItem } from '@canopy/desktop-shared/types';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  Stack,
  Button,
  FormField,
  EmptyStateRow,
  ErrorBanner,
  HeaderActionButton,
  ListRow,
  Markdown,
  markdownOptions,
  Surface,
  TextArea,
  TextInput,
  useInActivityCard,
} from '@canopy/ui-shared/components';
import {
  PanelSection,
  type CollapsedIconColor,
} from '@/components/shared/panel-section';
import { DialogModal } from '@/components/shared/DialogModal';
import { raiseActivityFailure } from '@/stores/actionFailureStore';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';
import { refusalText } from '@/lib/inline-app-error';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { buildFileReferenceDisplayPath } from '@/lib/fileMentionSearch';
import {
  dispatchWorkspaceItemMention,
  InlineDeleteConfirm,
  ItemMetaInfo,
  MentionIcon,
  PlusIcon,
  RowActionButton,
  TrashIcon,
  useInlineDelete,
} from './workspace-items-shared';
import { WorkspaceMarkdownItemsCardList } from './WorkspaceMarkdownItemsCardList';

function isSafeMarkdownImageSource(source: string): boolean {
  const value = source.trim();
  if (value.length === 0 || /^[\\/]{2}/.test(value)) return false;

  const protocolMatch = /^([a-z][a-z\d+.-]*):/i.exec(value);
  if (protocolMatch === null) return true;

  const protocol = protocolMatch[1].toLowerCase();
  return protocol === 'blob' || protocol === 'data';
}

function SafeMarkdownImage({
  src,
  alt,
}: ComponentProps<'img'>): JSX.Element | null {
  if (typeof src !== 'string' || !isSafeMarkdownImageSource(src)) {
    return alt ? <span>{alt}</span> : null;
  }
  return <img src={src} alt={alt} />;
}

const WORKSPACE_ITEM_MARKDOWN_OPTIONS = markdownOptions({
  img: SafeMarkdownImage,
});

export interface WorkspaceMarkdownItemsSectionProps {
  projectId: string;
  worktreeId: string;
  kind: 'note' | 'prompt';
  title: string;
  icon: JSX.Element;
  noun: string;
  mentionRepoName: string;
  testIdPrefix: string;
}

interface EditorModalProps {
  heading: string;
  noun: string;
  initialTitle: string;
  initialContent: string;
  onClose: () => void;
  onSave: (item: { title: string; content: string }) => Promise<boolean>;
}

function EditorModal({
  heading,
  noun,
  initialTitle,
  initialContent,
  onClose,
  onSave,
}: EditorModalProps): JSX.Element {
  const [title, setTitle] = useState(initialTitle);
  const [content, setContent] = useState(initialContent);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | AppError | null>(null);
  const titleId = useId();
  const contentId = useId();
  const formId = useId();

  const dirty = title !== initialTitle || content !== initialContent;

  const handleSave = useCallback(
    async (event?: FormEvent): Promise<void> => {
      event?.preventDefault();
      if (!title.trim() || saving) return;
      setSaving(true);
      setSaveError(null);
      let saved = false;
      let refusal: AppError | undefined;
      try {
        saved = await onSave({ title: title.trim(), content });
      } catch (error) {
        refusal = toAppError(resolveClientAppError(error));
      }
      if (saved) {
        onClose();
        return;
      }
      setSaveError(`Couldn't save the ${noun}. Try again.`);
      if (refusal?.code === 'input.not_accepted') setSaveError(refusal);
      setSaving(false);
    },
    [title, content, noun, saving, onSave, onClose],
  );

  return (
    <DialogModal
      onClose={onClose}
      title={heading}
      maxWidth="md"
      closeOnBackdrop={!dirty && !saving}
      closeButtonDisabled={saving}
      footer={
        <>
          <Button size="compact" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            size="compact"
            disabled={!title.trim()}
            loading={saving}
            loadingLabel="Saving…"
          >
            Save
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e): void => void handleSave(e)}>
        <Stack gap="item">
          <FormField label="Title" id={titleId}>
            <TextInput
              id={titleId}
              type="text"
              value={title}
              onChange={(e): void => setTitle(e.target.value)}
              readOnly={saving}
              autoFocus
            />
          </FormField>
          <FormField label="Content" id={contentId}>
            <div className={`${POSTHOG_REPLAY_BLOCK_CLASS} w-full`}>
              <TextArea
                id={contentId}
                value={content}
                onChange={(e): void => setContent(e.target.value)}
                readOnly={saving}
                onKeyDown={(e): void => {
                  if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }}
                placeholder="Write in Markdown…"
                rows={10}
              />
            </div>
          </FormField>
          <ErrorBanner
            errorSource="editor-modal-save"
            className=""
            error={saveError}
          />
        </Stack>
      </form>
    </DialogModal>
  );
}

interface ViewerModalProps {
  item: WorkspaceNoteItem;
  content: string;
  noun: string;
  onClose: () => void;
  onEdit?: () => void;
}

function ViewerModal({
  item,
  content,
  noun,
  onClose,
  onEdit,
}: ViewerModalProps): JSX.Element {
  return (
    <DialogModal
      onClose={onClose}
      title={item.title}
      subtitle={`Updated ${new Date(item.updatedAt).toLocaleDateString()}`}
      maxWidth="lg"
      {...(onEdit === undefined
        ? {}
        : {
            footer: (
              <Button size="compact" onClick={onEdit}>
                Edit
              </Button>
            ),
          })}
    >
      <div className="overflow-y-auto">
        <DocumentProse variant="workspace-item" replay="block">
          {content ? (
            <Markdown options={WORKSPACE_ITEM_MARKDOWN_OPTIONS}>
              {content}
            </Markdown>
          ) : (
            <p className="italic fg-secondary">No {noun} content</p>
          )}
        </DocumentProse>
      </div>
    </DialogModal>
  );
}

interface ItemRowProps {
  item: WorkspaceNoteItem;
  kind: 'note' | 'prompt';
  mentionRepoName: string;
  testIdPrefix: string;
  onView: (item: WorkspaceNoteItem) => void;
  onDelete: (item: WorkspaceNoteItem) => Promise<void>;
  readOnly?: boolean;
}

function ItemRow({
  item,
  kind,
  mentionRepoName,
  testIdPrefix,
  onView,
  onDelete,
  readOnly = false,
}: ItemRowProps): JSX.Element {
  const del = useInlineDelete(
    useCallback(() => onDelete(item), [item, onDelete]),
  );

  const handleMention = useCallback(
    (): void => mentionWorkspaceItem(item, kind, mentionRepoName),
    [item, kind, mentionRepoName],
  );

  return (
    <Surface
      variant="subtle"
      corner="8"
      className="group relative"
      data-testid={`${testIdPrefix}-item`}
    >
      <ListRow
        onClick={(): void => onView(item)}
        actionsReveal={!del.confirming}
        actions={
          readOnly ? undefined : del.confirming ? (
            <InlineDeleteConfirm
              onConfirm={del.confirm}
              onCancel={del.cancel}
              deleting={del.deleting}
            />
          ) : (
            <>
              <ItemMetaInfo createdAt={item.createdAt} origin={item.origin} />
              <RowActionButton label="Mention in chat" onClick={handleMention}>
                <MentionIcon />
              </RowActionButton>
              <RowActionButton
                label={`Delete ${kind}`}
                destructive
                onClick={del.request}
              >
                <TrashIcon />
              </RowActionButton>
            </>
          )
        }
      >
        {item.title}
      </ListRow>
    </Surface>
  );
}

function mentionWorkspaceItem(
  item: WorkspaceNoteItem,
  kind: 'note' | 'prompt',
  mentionRepoName: string,
): void {
  dispatchWorkspaceItemMention({
    displayPath: buildFileReferenceDisplayPath(
      {
        kind,
        filename: item.title,
        relativePath: item.title,
        absolutePath: item.absolutePath,
      },
      1,
    ),
    absolutePath: item.absolutePath,
    repoName: mentionRepoName,
    kind,
  });
}

const EMPTY_ITEMS: readonly WorkspaceNoteItem[] = [];

// eslint-disable-next-line react-refresh/only-export-components
export function useWorkspaceMarkdownItemsHeaderChrome({
  projectId,
  kind,
  noun,
}: Pick<WorkspaceMarkdownItemsSectionProps, 'projectId' | 'kind' | 'noun'>): {
  subtitle: string | undefined;
  collapsedIconColor: CollapsedIconColor;
} {
  const count = useWorkspaceItemsStore((state) =>
    kind === 'note'
      ? (state.notes[projectId]?.length ?? 0)
      : (state.prompts[projectId]?.length ?? 0),
  );
  return {
    subtitle:
      count > 0 ? `${count} ${noun}${count !== 1 ? 's' : ''}` : undefined,
    collapsedIconColor: count > 0 ? 'amber' : 'muted',
  };
}

export function WorkspaceMarkdownItemsSection({
  projectId,
  worktreeId,
  kind,
  title,
  icon,
  noun,
  mentionRepoName,
  testIdPrefix,
}: WorkspaceMarkdownItemsSectionProps): JSX.Element {
  const readOnly = useWorkspaceIsReadOnly();
  const inCard = useInActivityCard();
  const headerChrome = useWorkspaceMarkdownItemsHeaderChrome({
    projectId,
    kind,
    noun,
  });
  const items = useWorkspaceItemsStore((s) =>
    kind === 'note'
      ? (s.notes[projectId] ?? EMPTY_ITEMS)
      : (s.prompts[projectId] ?? EMPTY_ITEMS),
  );
  const store = useWorkspaceItemsStore;

  useEffect(() => {
    const state = store.getState();
    void (kind === 'note'
      ? state.loadNotes(projectId)
      : state.loadPrompts(projectId));
  }, [projectId, kind, store]);

  const [creating, setCreating] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const [viewing, setViewing] = useState<{
    item: WorkspaceNoteItem;
    content: string;
  } | null>(null);
  const [editing, setEditing] = useState<{
    item: WorkspaceNoteItem;
    content: string;
  } | null>(null);

  const handleCreate = useCallback(
    async (draft: { title: string; content: string }): Promise<boolean> => {
      const state = store.getState();
      if (kind === 'note') {
        const saved = await state.saveNote({
          projectId,
          title: draft.title,
          content: draft.content,
          originWorktreeId: worktreeId,
        });
        return saved !== null;
      } else {
        const saved = await state.savePrompt({
          projectId,
          title: draft.title,
          content: draft.content,
          originWorktreeId: worktreeId,
        });
        return saved !== null;
      }
    },
    [kind, projectId, store, worktreeId],
  );

  const handleView = useCallback(
    (item: WorkspaceNoteItem): void => {
      void (async (): Promise<void> => {
        const state = store.getState();
        const result =
          kind === 'note'
            ? await state.readNote(projectId, item.id)
            : await state.readPrompt(projectId, item.id);
        setOpenFailed(result === null);
        if (result === null) return;
        setViewing({ item: result.meta, content: result.content });
      })();
    },
    [kind, projectId, store, worktreeId],
  );

  const handleDelete = useCallback(
    async (item: WorkspaceNoteItem): Promise<void> => {
      setOpenFailed(false);
      const state = store.getState();
      const shown = { projectId, expectedRevision: item.revision };
      await (
        kind === 'note'
          ? state.deleteNote({ ...shown, noteId: item.id })
          : state.deletePrompt({ ...shown, promptId: item.id })
      ).catch((error: unknown): void => {
        raiseActivityFailure(
          { projectId, worktreeId },
          {
            source: 'activity-item-delete',
            message:
              refusalText(toAppError(resolveClientAppError(error))) ??
              `Couldn't delete the ${noun}. Try again.`,
            caught: error,
          },
        );
      });
    },
    [kind, noun, projectId, store, worktreeId],
  );

  const handleEditSave = useCallback(
    async (draft: { title: string; content: string }): Promise<boolean> => {
      if (editing === null) return false;
      const state = store.getState();
      if (kind === 'note') {
        const saved = await state.saveNote({
          projectId,
          noteId: editing.item.id,
          expectedRevision: editing.item.revision,
          title: draft.title,
          content: draft.content,
        });
        return saved !== null;
      } else {
        const saved = await state.savePrompt({
          projectId,
          promptId: editing.item.id,
          expectedRevision: editing.item.revision,
          title: draft.title,
          content: draft.content,
        });
        return saved !== null;
      }
    },
    [editing, kind, projectId, store],
  );

  return (
    <PanelSection
      icon={icon}
      title={title}
      subtitle={headerChrome.subtitle}
      collapsedIconColor={headerChrome.collapsedIconColor}
      hasExpandableContent={items.length > 0}
      actionOnlyCard={!readOnly}
      actionOnlyLabel={readOnly ? undefined : `Add ${noun}`}
      headerAction={
        readOnly ? undefined : (
          <HeaderActionButton
            iconOnly
            onClick={(): void => {
              setOpenFailed(false);
              setCreating(true);
            }}
            aria-label={`Add ${noun}`}
            data-testid={`${testIdPrefix}-add`}
          >
            <PlusIcon />
          </HeaderActionButton>
        )
      }
    >
      {inCard ? (
        <WorkspaceMarkdownItemsCardList
          items={items}
          kind={kind}
          noun={noun}
          testIdPrefix={testIdPrefix}
          openFailed={openFailed}
          onView={handleView}
          {...(readOnly
            ? {}
            : {
                onMention: (item: WorkspaceNoteItem): void =>
                  mentionWorkspaceItem(item, kind, mentionRepoName),
                onDelete: handleDelete,
              })}
        />
      ) : (
        <>
          <ErrorBanner
            errorSource="workspace-item-open"
            className=""
            error={openFailed ? `Couldn't open the ${noun}. Try again.` : null}
          />
          <div className="max-h-75 overflow-y-auto">
            {items.length === 0 ? (
              <EmptyStateRow title={`No ${noun}s yet`} />
            ) : (
              <Stack gap="tight">
                {items.map((item) => (
                  <ItemRow
                    key={`${item.id}/${item.revision}`}
                    item={item}
                    kind={kind}
                    mentionRepoName={mentionRepoName}
                    testIdPrefix={testIdPrefix}
                    onView={handleView}
                    onDelete={handleDelete}
                    readOnly={readOnly}
                  />
                ))}
              </Stack>
            )}
          </div>
        </>
      )}

      {creating && (
        <EditorModal
          heading={`New ${noun}`}
          noun={noun}
          initialTitle=""
          initialContent=""
          onClose={(): void => setCreating(false)}
          onSave={handleCreate}
        />
      )}

      {viewing !== null && editing === null && (
        <ViewerModal
          item={viewing.item}
          content={viewing.content}
          noun={noun}
          onClose={(): void => setViewing(null)}
          {...(readOnly
            ? {}
            : {
                onEdit: (): void => {
                  setEditing(viewing);
                  setViewing(null);
                },
              })}
        />
      )}

      {editing !== null && (
        <EditorModal
          heading={`Edit ${noun}`}
          noun={noun}
          initialTitle={editing.item.title}
          initialContent={editing.content}
          onClose={(): void => setEditing(null)}
          onSave={handleEditSave}
        />
      )}
    </PanelSection>
  );
}

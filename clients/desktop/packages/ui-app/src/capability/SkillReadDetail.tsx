'use client';

import { type JSX, type ReactNode, useEffect, useRef, useState } from 'react';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type {
  InstalledSkillInfo,
  SkillContentResponse,
} from '@canopy/protocol';
import {
  Button,
  CapabilityDetailLayout,
  DetailFact,
  DetailHeader,
  DetailHostRelated,
  DetailMoreMenu,
  DetailPageActions,
  ExecutionActionButton,
  MarketplaceShareButton,
  SkillFilePreview,
  SkillFileTabBar,
  SkillFileTree,
  SkillMarkdownBody,
  SkillUpdateNotice,
  SkillUpdateStatus,
  SkillVersionFact,
  hasSkillUpdateStatus,
  useItemStateMarks,
  skillUpdateMenuItem,
  visibleFrontmatterEntries,
  type DetailMoreMenuItem,
  type MarkdownOptions,
} from '@canopy/ui-shared/components';
import {
  TrashIcon,
  SparkleIcon,
  DocumentPencilIcon as AppCatalogDocumentPencilIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  SKILL_MAIN_FILE,
  marketplaceTitleCase,
  skillFileLabel,
  type MarketplaceShareAction,
  type SkillUpdateAction,
} from '@canopy/ui-shared/lib';
import { MarkdownFrontmatterContent } from '../code/file/MarkdownFrontmatterContent';
import {
  EDIT_WITH_AI_LABEL,
  SkillEditWithAIButton,
  type SkillEditWithAIState,
} from './SkillEditWithAIButton';
import {
  installedShareProvenance,
  installedShareStatusFact,
  type InstalledShareProvenanceOptions,
} from './installed-share-provenance';
import { Surface } from '@canopy/ui-shared/components';

export { SKILL_MAIN_FILE } from '@canopy/ui-shared/lib';

export interface SkillReadFileContent {
  content: string;
  truncated: boolean;
  binary: boolean;
}

export interface SkillReadDetailHeader {
  title: string;
  titleId?: string;
  description?: string;
  version?: string;
  meta?: readonly ReactNode[];
  facts?: { source?: readonly ReactNode[]; updated?: string };
  logo?: ReactNode;
  publisher?: ReactNode;
  sourceChanged?: boolean;
}

const UPDATED_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

function headerDate(
  ...timestamps: readonly (string | undefined)[]
): string | undefined {
  for (const timestamp of timestamps) {
    if (!timestamp) continue;
    const date = new Date(timestamp);
    if (Number.isFinite(date.getTime()))
      return UPDATED_DATE_FORMAT.format(date);
  }
  return undefined;
}

export function installedSkillDetailHeader(
  name: string,
  content: SkillContentResponse | null,
  installed:
    | Pick<
        InstalledSkillInfo,
        | 'source'
        | 'installedAt'
        | 'updatedAt'
        | 'builtIn'
        | 'custom'
        | 'description'
        | 'installedFromShare'
      >
    | undefined,
  titleId?: string,
  displayName?: string,
  provenance?: InstalledShareProvenanceOptions,
): SkillReadDetailHeader {
  const frontmatterDescription = content?.frontmatter.description;
  const description =
    typeof frontmatterDescription === 'string' && frontmatterDescription
      ? frontmatterDescription
      : installed?.description || undefined;
  const version = content?.frontmatter.version;
  const shared =
    installed && !installed.builtIn && installed.installedFromShare
      ? installedShareProvenance(installed.installedFromShare, provenance)
      : null;
  const source = installed?.builtIn
    ? 'Built-in'
    : installed?.custom
      ? 'Custom'
      : installed?.source;
  const updatedDate = headerDate(installed?.updatedAt);
  const updatedFact = updatedDate ? `Updated ${updatedDate}` : undefined;
  const installedDate = headerDate(
    installed?.installedAt,
    installed?.updatedAt,
  );
  const statusFact = shared
    ? installedShareStatusFact(shared.updateAvailable, installedDate)
    : null;
  return {
    title: displayName?.trim() || marketplaceTitleCase(name),
    ...(titleId ? { titleId } : {}),
    ...(description ? { description } : {}),
    ...(typeof version === 'string' || typeof version === 'number'
      ? { version: `v${String(version).replace(/^v/i, '')}` }
      : {}),
    meta: shared
      ? [
          ...shared.facts,
          ...(statusFact ? [statusFact] : []),
          ...(shared.sourceLink ? [shared.sourceLink] : []),
        ]
      : [source, updatedFact].filter(
          (fact): fact is string => typeof fact === 'string' && fact !== '',
        ),
    facts: {
      source: shared
        ? [
            ...shared.facts,
            ...(installedDate ? [`Installed ${installedDate}`] : []),
            ...(shared.sourceLink ? [shared.sourceLink] : []),
          ]
        : source
          ? [source]
          : [],
      ...(updatedDate ? { updated: updatedDate } : {}),
    },
    ...(shared?.updateAvailable ? { sourceChanged: true } : {}),
  };
}

export interface SkillReadDetailProps {
  skill: Pick<InstalledSkillInfo, 'sourceId' | 'name'>;
  inset?: 'page' | 'dialog';
  header?: SkillReadDetailHeader;
  hostHeader?: Pick<SkillReadDetailHeader, 'title' | 'description'>;
  notice?: ReactNode;
  content: SkillContentResponse | null;
  contentTruncatedNotice?: string;
  files: string[];
  filesTruncated?: boolean;
  loading: boolean;
  error: string;
  readFile: (path: string) => Promise<SkillReadFileContent>;
  initialFilePath?: string;
  onEdit?: () => void;
  editWithAI?: SkillEditWithAIState;
  onAdd?: () => void;
  primaryAction?: ReactNode;
  leadingMenuItems?: readonly DetailMoreMenuItem[];
  shareAction?: MarketplaceShareAction;
  onRemove?: () => void;
  removeKind?: 'delete' | 'remove';
  removePending?: boolean;
  updateAction?: SkillUpdateAction;
  leadingContent?: ReactNode;
  relatedContent?: ReactNode;
  statusContent?: ReactNode;
  versionError?: string;
  worksWith?: ReactNode;
  shareUpdate?: { run: () => void };
  actionsNotice?: ReactNode;
  onViewStateChange?: (state: SkillReadDetailViewState) => void;
}

export interface SkillReadDetailViewState {
  treeOpen: boolean;
  openTabs: string[];
  activeFile: string;
}

interface FileState {
  loading: boolean;
  error: string;
  data: SkillReadFileContent | null;
}

const HEADER_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'version',
]);

const BODY_HEADING_CLASS = 'text-m font-semibold';
const BODY_SUBHEADING_CLASS = 'text-s font-semibold';
export const HEADER_BODY_MARKDOWN_OPTIONS: MarkdownOptions = {
  overrides: {
    h1: { component: 'h2', props: { className: BODY_HEADING_CLASS } },
    h2: { props: { className: BODY_HEADING_CLASS } },
    h3: { props: { className: BODY_SUBHEADING_CLASS } },
    h4: { props: { className: BODY_SUBHEADING_CLASS } },
    h5: { props: { className: BODY_SUBHEADING_CLASS } },
    h6: { props: { className: BODY_SUBHEADING_CLASS } },
  },
};

function headingKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function withoutRepeatedTitle(body: string, names: readonly string[]): string {
  const match =
    /^(?:[ \t]*\r?\n)*[ \t]{0,3}#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(
      body,
    );
  if (!match) return body;
  const keys = new Set(names.map(headingKey));
  return keys.has(headingKey(match[1])) ? body.slice(match[0].length) : body;
}

function withoutRepeatedDescription(
  body: string,
  description: string | undefined,
): string {
  if (!description) return body;
  const match =
    /^(?:[ \t]*\r?\n)*[ \t]{0,3}((?![ \t`~#>*+\-=_<|]|\d+[.)])[^\n]+(?:\r?\n(?!\s*\r?\n)(?![ \t]*(?:[`~#>*+\-=_<|]|\d+[.)]))[^\n]+)*)(?:\r?\n(?=[ \t]*(?:\r?\n|$))|$)/.exec(
      body,
    );
  if (!match) return body;
  const key = headingKey(match[1]);
  return key !== '' && key === headingKey(description)
    ? body.slice(match[0].length)
    : body;
}

export function skillContentUnderHeader<
  T extends { frontmatter: Record<string, unknown>; body: string },
>(
  content: T,
  header: { title: string; description?: string },
  names: readonly string[] = [],
): T {
  const lines = content.body.replace(/\r\n?/g, '\n');
  const body = withoutRepeatedDescription(
    withoutRepeatedTitle(lines, [header.title, ...names]),
    header.description,
  );
  return {
    ...content,
    frontmatter: Object.fromEntries(
      Object.entries(content.frontmatter).filter(
        ([key]) => !HEADER_FRONTMATTER_KEYS.has(key),
      ),
    ),
    body: body === lines ? content.body : body,
  };
}

function editWithAIMenuItem(state: SkillEditWithAIState): DetailMoreMenuItem {
  return state.available
    ? {
        id: 'edit-with-ai',
        label: EDIT_WITH_AI_LABEL,
        icon: <SparkleIcon />,
        testId: 'skill-read-detail-edit-with-ai',
        onSelect: state.onSelect,
        ...(state.pending ? { disabled: true } : {}),
      }
    : {
        id: 'edit-with-ai',
        label: EDIT_WITH_AI_LABEL,
        icon: <SparkleIcon />,
        testId: 'skill-read-detail-edit-with-ai',
        onSelect: (): void => {},
        disabled: true,
        reason: state.reason,
      };
}

const LOADING_FILE_STATE: FileState = { loading: true, error: '', data: null };

export function SkillReadDetail({
  skill,
  inset = 'page',
  header,
  hostHeader,
  notice,
  content,
  contentTruncatedNotice,
  files,
  filesTruncated = false,
  loading,
  error,
  readFile,
  initialFilePath,
  onEdit,
  editWithAI,
  onAdd,
  primaryAction,
  leadingMenuItems = [],
  shareAction,
  onRemove,
  removeKind = 'remove',
  removePending = false,
  updateAction,
  leadingContent,
  relatedContent,
  statusContent,
  versionError,
  actionsNotice,
  worksWith,
  shareUpdate,
  onViewStateChange,
}: SkillReadDetailProps): JSX.Element {
  const layout = useItemStateMarks();
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [showTree, setShowTree] = useState(false);
  const [fileStates, setFileStates] = useState<Record<string, FileState>>({});
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const requestVersion = useRef(0);

  useEffect(() => {
    onViewStateChange?.({
      treeOpen: showTree,
      openTabs,
      activeFile: activeFile ?? SKILL_MAIN_FILE,
    });
  }, [activeFile, onViewStateChange, openTabs, showTree]);

  useEffect(() => {
    requestVersion.current += 1;
    setOpenTabs([]);
    setActiveFile(null);
    setShowTree(false);
    setFileStates({});
    setCollapsed(new Set());
  }, [skill.sourceId, skill.name]);

  const openFile = (path: string): void => {
    if (path === SKILL_MAIN_FILE) {
      setActiveFile(null);
      return;
    }
    setOpenTabs((previous) =>
      previous.includes(path) ? previous : [...previous, path],
    );
    setActiveFile(path);
    if (Object.prototype.hasOwnProperty.call(fileStates, path)) return;
    const version = requestVersion.current;
    setFileStates((previous) => ({ ...previous, [path]: LOADING_FILE_STATE }));
    void readFile(path).then(
      (data): void => {
        if (requestVersion.current !== version) return;
        setFileStates((previous) => ({
          ...previous,
          [path]: { loading: false, error: '', data },
        }));
      },
      (reason: unknown): void => {
        if (requestVersion.current !== version) return;
        setFileStates((previous) => ({
          ...previous,
          [path]: {
            loading: false,
            error: reason instanceof Error ? reason.message : String(reason),
            data: null,
          },
        }));
      },
    );
  };

  useEffect(() => {
    if (!initialFilePath || !files.includes(initialFilePath)) return;
    openFile(initialFilePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files, initialFilePath, skill.sourceId, skill.name]);

  const isMultiFile = files.length > 1;
  const removeLabel = removeKind === 'delete' ? 'Delete' : 'Remove';
  const editWithAIButton = editWithAI ? (
    <SkillEditWithAIButton
      state={editWithAI}
      dataTestId="skill-read-detail-edit-with-ai"
    />
  ) : null;
  const editButton = onEdit ? (
    <Button
      type="button"
      size="compact"
      onClick={onEdit}
      data-testid="skill-read-detail-edit"
    >
      <AppCatalogDocumentPencilIcon size="sm" aria-hidden />
      Edit
    </Button>
  ) : null;
  const shareButton = shareAction ? (
    <MarketplaceShareButton
      action={shareAction}
      name={skill.name}
      placement="detail"
      dataTestId="skill-read-detail-share"
    />
  ) : undefined;
  const primary =
    primaryAction !== undefined ? (
      primaryAction
    ) : onAdd ? (
      <ExecutionActionButton
        label="Add"
        ariaLabel="Add"
        variant="primary"
        placement="detail"
        onClick={onAdd}
        dataTestId="skill-read-detail-add"
        stopKeyDownPropagation={false}
      />
    ) : undefined;
  const checkItem = skillUpdateMenuItem(updateAction);
  const menuName = header?.title ?? skill.name;
  const menu = (items: DetailMoreMenuItem[]): JSX.Element | null =>
    items.length > 0 ? (
      <DetailMoreMenu
        name={menuName}
        items={items}
        triggerTestId="skill-read-detail-more"
        menuTestId="skill-read-detail-menu"
      />
    ) : null;

  let topRow: ReactNode;
  if (header) {
    const menuItems: DetailMoreMenuItem[] = [
      ...leadingMenuItems,
      ...(checkItem ? [checkItem] : []),
      ...(editWithAI ? [editWithAIMenuItem(editWithAI)] : []),
      ...(onRemove
        ? [
            {
              id: 'remove',
              label: removeLabel,
              icon: <TrashIcon />,
              testId: 'skill-read-detail-remove',
              onSelect: onRemove,
              disabled: removePending,
              destructive: true,
            },
          ]
        : []),
    ];
    const headerActions =
      menuItems.length > 0 || editButton || shareButton || primary ? (
        <>
          {menu(menuItems)}
          {editButton}
          {shareButton}
          {primary}
        </>
      ) : undefined;
    const sourceFacts = header.facts?.source ?? [];
    topRow = layout ? (
      <>
        {leadingContent}
        <div className="pb-6">
          <CapabilityDetailLayout
            dataTestId="skill-read-detail-header"
            includeHostRelated={false}
            logo={header.logo}
            title={header.title}
            titleId={header.titleId}
            publisher={header.publisher}
            actions={headerActions}
            actionsNotice={actionsNotice}
            description={header.description}
            descriptionReplay="block"
            facts={{
              status: statusContent,
              source:
                sourceFacts.length > 0 ? (
                  <DetailFact label="Source" testId="skill-detail-source">
                    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
                      {sourceFacts.map((fact, index) => (
                        <span
                          key={index}
                          className="inline-flex items-center gap-1.5"
                        >
                          {index > 0 ? <span aria-hidden="true">·</span> : null}
                          {fact}
                        </span>
                      ))}
                    </span>
                  </DetailFact>
                ) : undefined,
              updated: header.facts?.updated ? (
                <DetailFact label="Updated" testId="skill-detail-updated">
                  {header.facts.updated}
                </DetailFact>
              ) : undefined,
              version: (
                <SkillVersionFact
                  action={updateAction}
                  version={header.version}
                  onRemove={onRemove}
                  refreshError={versionError}
                  onShareUpdate={shareUpdate?.run}
                  sourceChanged={header.sourceChanged}
                />
              ),
            }}
            factsFooter={notice}
            worksWith={worksWith}
          />
        </div>
      </>
    ) : (
      <>
        {leadingContent}
        <div className="pb-6">
          <DetailHeader
            dataTestId="skill-read-detail-header"
            title={header.title}
            titleId={header.titleId}
            description={
              header.description ? (
                <span className={REPLAY_BLOCK_CLASS}>{header.description}</span>
              ) : undefined
            }
            meta={[
              ...(header.version
                ? [
                    <span key="version" className={REPLAY_BLOCK_CLASS}>
                      {header.version}
                    </span>,
                  ]
                : []),
              ...(header.meta ?? []),
              ...(hasSkillUpdateStatus(updateAction)
                ? [<SkillUpdateStatus key="update" action={updateAction} />]
                : []),
            ]}
            actions={headerActions}
            notice={
              notice ?? (
                <SkillUpdateNotice action={updateAction} onRemove={onRemove} />
              )
            }
          />
        </div>
      </>
    );
  } else {
    const dialogMenuItems: DetailMoreMenuItem[] = [
      ...leadingMenuItems,
      ...(checkItem ? [checkItem] : []),
    ];
    const actions = (onEdit ||
      editWithAI ||
      onAdd ||
      shareAction ||
      onRemove ||
      dialogMenuItems.length > 0) && (
      <DetailPageActions
        secondary={
          dialogMenuItems.length > 0 || onRemove || editWithAI || onEdit ? (
            <>
              {menu(dialogMenuItems)}
              {onRemove && (
                <Button
                  type="button"
                  variant="ghost-destructive"
                  size="compact"
                  onClick={onRemove}
                  disabled={removePending}
                  data-testid="skill-read-detail-remove"
                >
                  <TrashIcon size="sm" aria-hidden />
                  {removeLabel}
                </Button>
              )}
              {editWithAIButton}
              {editButton}
            </>
          ) : undefined
        }
        share={shareButton}
        primary={primary}
      />
    );
    const updateNotice = updateAction ? (
      <div className="pb-4 empty:hidden">
        <SkillUpdateNotice action={updateAction} onRemove={onRemove} />
      </div>
    ) : null;
    topRow = (
      <>
        {leadingContent || actions ? (
          <div className="pb-2 flex shrink-0 flex-wrap items-start justify-between gap-2 empty:hidden">
            {leadingContent}
            {actions}
          </div>
        ) : null}
        {updateNotice}
      </>
    );
  }

  const pageHeader = header ?? hostHeader;
  const shownContent =
    pageHeader && content
      ? skillContentUnderHeader(content, pageHeader, [skill.name])
      : content;
  const bodyMarkdownOptions = pageHeader
    ? HEADER_BODY_MARKDOWN_OPTIONS
    : undefined;
  const bodyRepeatsHeader =
    pageHeader !== undefined &&
    content !== null &&
    content.body.trim() !== '' &&
    shownContent?.body.trim() === '' &&
    visibleFrontmatterEntries(shownContent.frontmatter).length === 0;

  const truncationNotice =
    contentTruncatedNotice !== undefined && contentTruncatedNotice !== '' ? (
      <div className="pb-4 empty:hidden">
        <Surface variant="subtle">
          <p
            className="px-4 py-3 text-s fg-secondary"
            role="note"
            data-testid="skill-read-detail-truncated"
          >
            {contentTruncatedNotice}
          </p>
        </Surface>
      </div>
    ) : null;

  const rootClass =
    inset === 'dialog'
      ? 'flex min-h-0 flex-1 flex-col overflow-hidden px-6 pb-6 focus-rings-inset'
      : 'flex min-h-0 flex-1 flex-col overflow-hidden px-5 pb-5 focus-rings-inset';

  if (!isMultiFile) {
    return (
      <div data-testid="skill-read-detail" className={rootClass}>
        {topRow}
        {truncationNotice}
        <div className="min-w-0 flex-1 overflow-y-auto">
          {bodyRepeatsHeader && !loading && !error ? null : (
            <div className={REPLAY_BLOCK_CLASS}>
              <MarkdownFrontmatterContent
                markdownOptions={bodyMarkdownOptions}
                loading={loading}
                error={error}
                content={shownContent}
                emptyText="This skill has no content."
              />
            </div>
          )}
          {relatedContent}
          <DetailHostRelated />
        </div>
      </div>
    );
  }

  return (
    <div data-testid="skill-read-detail" className={rootClass}>
      {topRow}
      {truncationNotice}
      {loading ||
      error ||
      !shownContent ||
      visibleFrontmatterEntries(shownContent.frontmatter).length > 0 ? (
        <div
          className={`${REPLAY_BLOCK_CLASS} shrink-0 max-h-64 overflow-y-auto`}
        >
          <MarkdownFrontmatterContent
            loading={loading}
            error={error}
            content={
              shownContent
                ? { frontmatter: shownContent.frontmatter, body: '' }
                : null
            }
            emptyText=""
          />
        </div>
      ) : null}
      {filesTruncated && (
        <p className="pb-2 text-xs fg-secondary italic">
          Hidden files, links, and files over the limit aren&apos;t listed.
        </p>
      )}
      <SkillFileTabBar
        tabs={openTabs.map((path) => ({
          key: path,
          label: skillFileLabel(path),
          title: path,
        }))}
        activeKey={activeFile}
        onSelectMain={() => setActiveFile(null)}
        onSelectTab={openFile}
        onCloseTab={(path) => {
          setOpenTabs((tabs) => tabs.filter((tab) => tab !== path));
          setActiveFile((active) => (active === path ? null : active));
        }}
        treeToggle={{
          open: showTree,
          onToggle: () => setShowTree((open) => !open),
        }}
      />
      <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
        {showTree && (
          <Surface
            variant="outline"
            className="flex w-56 shrink-0 overflow-hidden"
          >
            <div className="min-w-0 flex-1 overflow-y-auto">
              <SkillFileTree
                files={files}
                activePath={activeFile}
                onSelectFile={openFile}
                collapsed={collapsed}
                onToggleDirectory={(path) =>
                  setCollapsed((previous) => {
                    const next = new Set(previous);
                    if (next.has(path)) next.delete(path);
                    else next.add(path);
                    return next;
                  })
                }
              />
            </div>
          </Surface>
        )}
        <div
          className={`${activeFile === null ? '' : `${REPLAY_BLOCK_CLASS} `}min-w-0 flex-1 overflow-y-auto`}
        >
          {activeFile === null ? (
            <>
              {shownContent?.body.trim() ? (
                <div className={REPLAY_BLOCK_CLASS}>
                  <SkillMarkdownBody
                    markdown={shownContent.body}
                    options={bodyMarkdownOptions}
                  />
                </div>
              ) : bodyRepeatsHeader ? null : (
                <p className="text-s fg-secondary text-center py-8">
                  This skill has no content.
                </p>
              )}
              {relatedContent}
              <DetailHostRelated />
            </>
          ) : (
            <SkillFilePreview
              filePath={activeFile}
              state={fileStates[activeFile] ?? LOADING_FILE_STATE}
            />
          )}
        </div>
      </div>
    </div>
  );
}

import { ControlButton } from '@canopy/ui-shared/components';
import {
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  ChangedFileInfo,
  FileDiffSource,
} from '@canopy/desktop-shared/types';
import { Surface, DiffFileTreeRow } from '@canopy/ui-shared/components';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon as CentralFolderIcon,
  InfoIcon,
  MessageIcon,
} from '@canopy/ui-shared/icons';
import {
  ChevronRightMediumIcon as AppCatalogChevronRightMediumIcon,
  ChevronLeftMediumIcon as AppCatalogChevronLeftMediumIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { normalizeRepoKey } from '@/components/code-review/codeReviewLayout';
import { ResizeHandle } from '@/components/shared/ResizeHandle';
import { Button } from '@canopy/ui-shared/components';

type FileContextMenu = (
  file: ChangedFileInfo,
  source: FileDiffSource,
  point: { clientX: number; clientY: number },
) => void;

interface FileEntry {
  file: ChangedFileInfo;
  source: FileDiffSource;
}

/** Per-file annotation/open-comment counts for the review file-tree badges. */
export interface FileBadgeCounts {
  annotations: number;
  comments: number;
}

function fileBadgeKey(file: ChangedFileInfo): string {
  return `${normalizeRepoKey(file.repoId)}:${file.path}`;
}

/**
 * Row test id, disambiguated by group only where it has to be.
 *
 * A path can appear in both groups — a file committed on the branch and then
 * modified again in the working tree. Keying on `repoId:path` alone
 * produced two DOM nodes with the same id, which is a Playwright strict-mode
 * failure (CAN-2551). The React key and the selection check already include the
 * source.
 *
 * Only the committed row takes the suffix. Every existing selector across the
 * archived viewer, code review, and the file viewer addresses an uncommitted
 * row, so leaving that shape alone fixes the collision without a rename sweep
 * through specs this change has nothing to do with.
 */
function fileRowTestId(file: ChangedFileInfo, source: FileDiffSource): string {
  const key = fileBadgeKey(file);
  return source === 'committed' ? `${key}:committed` : key;
}

/**
 * Full status/path/rename/count description, so a row truncated by the tree's
 * folder indentation still exposes its whole meaning on hover and to assistive
 * technology.
 */
function fileRowTitle(file: ChangedFileInfo): string {
  const pathText =
    file.previousPath !== undefined
      ? `${file.previousPath} → ${file.path}`
      : file.path;
  return `${file.status}: ${pathText} (+${file.insertions} −${file.deletions})`;
}

interface TreeNode {
  name: string;
  fullPath: string;
  children: TreeNode[];
  entries: FileEntry[];
  fileCount: number;
}

function buildTree(
  uncommitted: ChangedFileInfo[],
  committed: ChangedFileInfo[],
): TreeNode {
  const root: TreeNode = {
    name: '',
    fullPath: '',
    children: [],
    entries: [],
    fileCount: 0,
  };

  const addFile = (file: ChangedFileInfo, source: FileDiffSource): void => {
    const prefix = file.repoName ? `${file.repoName}/` : '';
    const fullPath = `${prefix}${file.path}`;
    const segments = fullPath.split(/[\\/]/);
    const fileName = segments.pop();
    if (!fileName) return;

    let current = root;
    let pathSoFar = '';
    for (const segment of segments) {
      pathSoFar = pathSoFar ? `${pathSoFar}/${segment}` : segment;
      let child = current.children.find((c) => c.name === segment);
      if (!child) {
        child = {
          name: segment,
          fullPath: pathSoFar,
          children: [],
          entries: [],
          fileCount: 0,
        };
        current.children.push(child);
      }
      current = child;
    }

    current.entries.push({ file, source });
  };

  for (const file of uncommitted) {
    addFile(file, 'uncommitted');
  }
  for (const file of committed) {
    addFile(file, 'committed');
  }

  // Sort children and entries alphabetically
  const sortNode = (node: TreeNode): void => {
    node.children.sort((a, b) => a.name.localeCompare(b.name));
    node.entries.sort((a, b) => a.file.path.localeCompare(b.file.path));
    for (const child of node.children) {
      sortNode(child);
    }
  };
  sortNode(root);

  const computeFileCounts = (node: TreeNode): number => {
    let count = node.entries.length;
    for (const child of node.children) {
      count += computeFileCounts(child);
    }
    node.fileCount = count;
    return count;
  };
  computeFileCounts(root);

  return root;
}

interface FolderRowProps {
  node: TreeNode;
  depth: number;
  expanded: boolean;
  onToggle: () => void;
}

function FolderRow({
  node,
  depth,
  expanded,
  onToggle,
}: FolderRowProps): JSX.Element {
  const fileCount = node.fileCount;
  return (
    <ControlButton
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      presentation="diff-file"
      appearance={{ width: 'content', tone: 'secondary' }}
      style={{ paddingLeft: `${depth * 16 + 8}px` }}
    >
      {expanded ? (
        <ChevronDownIcon size="sm" />
      ) : (
        <ChevronRightIcon size="sm" />
      )}
      <CentralFolderIcon size="sm" className="shrink-0 fg-secondary" />
      <span className="whitespace-nowrap">{node.name}</span>
      {!expanded && (
        <span className="ml-auto shrink-0 pl-2 text-3xs fg-secondary">
          {fileCount}
        </span>
      )}
    </ControlButton>
  );
}

interface FileNodeRowProps {
  entry: FileEntry;
  depth: number;
  isSelected: boolean;
  onSelect: (file: ChangedFileInfo, source: FileDiffSource) => void;
  onFileContextMenu?: FileContextMenu;
  badge?: FileBadgeCounts;
  showFullPath?: boolean;
}

function FileNodeRow({
  entry,
  depth,
  isSelected,
  onSelect,
  onFileContextMenu,
  showFullPath = false,
  badge,
}: FileNodeRowProps): JSX.Element {
  const fileName = showFullPath
    ? `${entry.file.repoName ? `${entry.file.repoName}/` : ''}${entry.file.path}`
    : (entry.file.path.split(/[\\/]/).pop() ?? entry.file.path);

  return (
    <DiffFileTreeRow
      testId={`diff-file-tree-row-${fileRowTestId(entry.file, entry.source)}`}
      details={fileRowTitle(entry.file)}
      layout={showFullPath ? 'tree-full-path' : 'tree'}
      indentation={depth * 16 + 8}
      file={{
        filePath: entry.file.path,
        label: fileName,
        status: entry.file.status,
        selected: isSelected,
        insertions: entry.file.insertions,
        deletions: entry.file.deletions,
      }}
      onSelect={() => onSelect(entry.file, entry.source)}
      onContextMenu={
        onFileContextMenu
          ? (event) => {
              event.preventDefault();
              onFileContextMenu(entry.file, entry.source, event);
            }
          : undefined
      }
      trailing={
        <>
          {badge && badge.annotations > 0 && (
            <span
              data-testid="review-file-annotation-badge"
              title={`${badge.annotations} annotation${badge.annotations === 1 ? '' : 's'}`}
              className="flex items-center gap-0.5 text-3xs fg-info"
            >
              <InfoIcon size="sm" />
              {badge.annotations}
            </span>
          )}
          {badge && badge.comments > 0 && (
            <span
              data-testid="review-file-comment-badge"
              title={`${badge.comments} open comment${badge.comments === 1 ? '' : 's'}`}
              className="flex items-center gap-0.5 text-3xs fg-accent"
            >
              <MessageIcon size="sm" />
              {badge.comments}
            </span>
          )}
        </>
      }
    />
  );
}

interface TreeRendererProps {
  node: TreeNode;
  depth: number;
  selectedFile: ChangedFileInfo | null;
  selectedSource: FileDiffSource | null;
  onSelectFile: (file: ChangedFileInfo, source: FileDiffSource) => void;
  onFileContextMenu?: FileContextMenu;
  expandedPaths: Set<string>;
  onTogglePath: (path: string) => void;
  fileBadges?: Map<string, FileBadgeCounts>;
}

function TreeRenderer({
  node,
  depth,
  selectedFile,
  selectedSource,
  onSelectFile,
  onFileContextMenu,
  expandedPaths,
  onTogglePath,
  fileBadges,
}: TreeRendererProps): JSX.Element {
  return (
    <>
      {node.children.map((child) => {
        const isExpanded = expandedPaths.has(child.fullPath);
        return (
          <div key={`folder-${child.fullPath}`}>
            <FolderRow
              node={child}
              depth={depth}
              expanded={isExpanded}
              onToggle={() => onTogglePath(child.fullPath)}
            />
            {isExpanded && (
              <TreeRenderer
                node={child}
                depth={depth + 1}
                selectedFile={selectedFile}
                selectedSource={selectedSource}
                onSelectFile={onSelectFile}
                onFileContextMenu={onFileContextMenu}
                expandedPaths={expandedPaths}
                onTogglePath={onTogglePath}
                fileBadges={fileBadges}
              />
            )}
          </div>
        );
      })}
      {node.entries.map((entry) => {
        const key = `${entry.file.repoId ?? 'r'}:${entry.file.path}:${entry.source}`;
        const isSelected =
          selectedFile !== null &&
          selectedSource !== null &&
          selectedFile.path === entry.file.path &&
          selectedFile.repoId === entry.file.repoId &&
          selectedSource === entry.source;
        return (
          <FileNodeRow
            key={key}
            entry={entry}
            depth={depth}
            isSelected={isSelected}
            onSelect={onSelectFile}
            onFileContextMenu={onFileContextMenu}
            badge={fileBadges?.get(fileBadgeKey(entry.file))}
          />
        );
      })}
    </>
  );
}

function collectAllPaths(node: TreeNode): Set<string> {
  const paths = new Set<string>();
  for (const child of node.children) {
    paths.add(child.fullPath);
    const childPaths = Array.from(collectAllPaths(child));
    for (const p of childPaths) {
      paths.add(p);
    }
  }
  return paths;
}

interface DiffFileTreeProps {
  uncommitted: ChangedFileInfo[];
  committed: ChangedFileInfo[];
  selectedFile: ChangedFileInfo | null;
  selectedSource: FileDiffSource | null;
  onSelectFile: (file: ChangedFileInfo, source: FileDiffSource) => void;
  onFileContextMenu?: FileContextMenu;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** Current expanded width of the tree, in pixels. */
  width: number;
  /** Clamp a raw dragged width to the caller's allowed range. */
  clampWidth: (value: number) => number;
  /** Fires once on drag mouseup with the final (already clamped) width. */
  onWidthCommit: (width: number) => void;
  /**
   * Optional per-file annotation/open-comment counts, keyed
   * `${normalizeRepoKey(file.repoId)}:${file.path}` (see
   * `@/components/code-review/codeReviewLayout`). Renders small count chips
   * in each file row when present; no behavior change when absent.
   */
  fileBadges?: Map<string, FileBadgeCounts>;
  /**
   * Unfiltered file count for the header when the passed lists are already
   * label-filtered. Defaults to the passed lists' length.
   */
  totalFileCount?: number;
  /**
   * Rows still shown under an active label filter. When it is below
   * `totalFileCount` the header reads `N Files (S)`.
   */
  visibleFileCount?: number;
  /** Filter control rendered to the right of the header counter. */
  headerAccessory?: ReactNode;
  resizable?: boolean;
  hideHeader?: boolean;
  listView?: boolean;
  collapseAllRequest?: number;
  expandAllRequest?: number;
  revealFileRequest?: number;
}

export function DiffFileTree({
  uncommitted,
  committed,
  selectedFile,
  selectedSource,
  onSelectFile,
  onFileContextMenu,
  collapsed,
  onToggleCollapsed,
  width,
  clampWidth,
  onWidthCommit,
  fileBadges,
  totalFileCount,
  visibleFileCount,
  headerAccessory,
  resizable = true,
  hideHeader = false,
  listView = false,
  collapseAllRequest = 0,
  expandAllRequest = 0,
  revealFileRequest = 0,
}: DiffFileTreeProps): JSX.Element {
  const tree = useMemo(
    () => buildTree(uncommitted, committed),
    [uncommitted, committed],
  );
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() =>
    collectAllPaths(tree),
  );

  const knownPaths = useRef(collectAllPaths(tree));
  const lastExpandRequest = useRef(expandAllRequest);
  useEffect(() => {
    setExpandedPaths((prev) => {
      const allPaths = collectAllPaths(tree);
      const expandAll = lastExpandRequest.current !== expandAllRequest;
      lastExpandRequest.current = expandAllRequest;
      const merged = new Set(prev);
      for (const p of Array.from(allPaths)) {
        if (expandAll || !knownPaths.current.has(p)) merged.add(p);
      }
      knownPaths.current = allPaths;
      return merged;
    });
  }, [tree, expandAllRequest]);

  const handleTogglePath = useCallback((path: string): void => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  // Horizontal resize. Mirrors the smoothing approach in `CommentsTray`:
  // dragging the right-edge handle writes the panel's `width` directly to the
  // DOM (rAF-batched) instead of re-rendering the whole tree on every move,
  // and `onWidthCommit` fires once on mouseup so the caller can persist it.
  const panelRef = useRef<HTMLDivElement>(null);
  const lastCollapseRequest = useRef(collapseAllRequest);
  useEffect(() => {
    if (lastCollapseRequest.current !== collapseAllRequest)
      setExpandedPaths(new Set());
    lastCollapseRequest.current = collapseAllRequest;
  }, [collapseAllRequest]);
  useEffect(() => {
    if (!revealFileRequest || !selectedFile) return;
    const segments =
      `${selectedFile.repoName ? `${selectedFile.repoName}/` : ''}${selectedFile.path}`.split(
        /[\\/]/,
      );
    segments.pop();
    setExpandedPaths((previous) => {
      const next = new Set(previous);
      for (let length = 1; length <= segments.length; length++)
        next.add(segments.slice(0, length).join('/'));
      return next;
    });
    const frame = requestAnimationFrame(() => {
      panelRef.current
        ?.querySelector<HTMLElement>('[data-selected="true"]')
        ?.scrollIntoView({ block: 'nearest' });
    });
    return (): void => cancelAnimationFrame(frame);
  }, [revealFileRequest, selectedFile]);
  const pendingWidthRef = useRef(width);
  const isResizingRef = useRef(false);
  const resizeRafRef = useRef<number | null>(null);

  useEffect(() => {
    pendingWidthRef.current = width;
  }, [width]);

  useEffect(
    () => (): void => {
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current);
      }
    },
    [],
  );

  const applyWidth = useCallback((value: number): void => {
    const el = panelRef.current;
    if (el) {
      el.style.width = `${value}px`;
    }
  }, []);

  const scheduleWidthPaint = useCallback(
    (value: number): void => {
      pendingWidthRef.current = value;
      if (resizeRafRef.current !== null) {
        return;
      }
      resizeRafRef.current = requestAnimationFrame(() => {
        resizeRafRef.current = null;
        applyWidth(pendingWidthRef.current);
      });
    },
    [applyWidth],
  );

  const handleResizeDrag = useCallback(
    (clientX: number): void => {
      const el = panelRef.current;
      if (!el) {
        return;
      }
      const rect = el.getBoundingClientRect();
      isResizingRef.current = true;
      // The handle sits at the panel's right edge, so the width is the
      // distance from its left edge to the pointer.
      scheduleWidthPaint(clampWidth(clientX - rect.left));
    },
    [clampWidth, scheduleWidthPaint],
  );

  const handleResizeCommit = useCallback((): void => {
    const committedWidth = clampWidth(pendingWidthRef.current);
    pendingWidthRef.current = committedWidth;
    if (resizeRafRef.current !== null) {
      cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    }
    applyWidth(committedWidth);
    isResizingRef.current = false;
    onWidthCommit(committedWidth);
  }, [applyWidth, clampWidth, onWidthCommit]);

  const totalFiles = totalFileCount ?? uncommitted.length + committed.length;
  const visibleFiles =
    visibleFileCount ?? uncommitted.length + committed.length;

  if (collapsed) {
    return (
      <Surface variant="section" boundary="right" className="w-10 shrink-0">
        <div
          data-testid="diff-file-tree"
          className="flex shrink-0 flex-col items-center py-2"
        >
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            onClick={onToggleCollapsed}
            aria-label="Expand file tree"
          >
            <AppCatalogChevronRightMediumIcon size="sm" />
          </Button>
        </div>
      </Surface>
    );
  }

  return (
    <>
      <Surface
        variant="section"
        boundary="right"
        ref={panelRef}
        data-testid="diff-file-tree"
        data-view={listView ? 'list' : 'tree'}
        paneWidth={isResizingRef.current ? pendingWidthRef.current : width}
        className="flex shrink-0 flex-col"
      >
        {!hideHeader && (
          <Surface variant="section" boundary="bottom" className="shrink-0">
            <div className="flex shrink-0 items-center justify-between px-3 py-2">
              <div className="flex min-w-0 items-center gap-1">
                <span
                  className="truncate text-3xs font-medium fg-secondary"
                  data-testid="diff-file-tree-header-count"
                >
                  {`${totalFiles} File${totalFiles === 1 ? '' : 's'}${visibleFiles < totalFiles ? ` (${visibleFiles})` : ''}`}
                </span>
                {headerAccessory}
              </div>
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                onClick={onToggleCollapsed}
                aria-label="Collapse file tree"
              >
                <AppCatalogChevronLeftMediumIcon size="sm" />
              </Button>
            </div>
          </Surface>
        )}
        {/* `overflow-auto` (both axes): deeply nested paths are never
            truncated — the rows size to `w-max` and scroll horizontally
            instead. */}
        <div className="min-h-0 flex-1 overflow-auto px-1 py-1">
          {listView ? (
            [
              ...uncommitted.map((file) => ({
                file,
                source: 'uncommitted' as const,
              })),
              ...committed.map((file) => ({
                file,
                source: 'committed' as const,
              })),
            ]
              .sort((a, b) =>
                `${a.file.repoName ?? ''}/${a.file.path}`.localeCompare(
                  `${b.file.repoName ?? ''}/${b.file.path}`,
                ),
              )
              .map((entry) => (
                <FileNodeRow
                  key={`${fileRowTestId(entry.file, entry.source)}:${entry.source}`}
                  entry={entry}
                  depth={0}
                  showFullPath
                  isSelected={
                    selectedFile?.path === entry.file.path &&
                    selectedFile.repoId === entry.file.repoId &&
                    selectedSource === entry.source
                  }
                  onSelect={onSelectFile}
                  onFileContextMenu={onFileContextMenu}
                  badge={fileBadges?.get(fileBadgeKey(entry.file))}
                />
              ))
          ) : (
            <TreeRenderer
              node={tree}
              depth={0}
              selectedFile={selectedFile}
              selectedSource={selectedSource}
              onSelectFile={onSelectFile}
              onFileContextMenu={onFileContextMenu}
              expandedPaths={expandedPaths}
              onTogglePath={handleTogglePath}
              fileBadges={fileBadges}
            />
          )}
        </div>
      </Surface>
      {resizable && (
        <ResizeHandle
          orientation="horizontal"
          onDrag={handleResizeDrag}
          onCommit={handleResizeCommit}
          ariaLabel="Resize file tree"
        />
      )}
    </>
  );
}

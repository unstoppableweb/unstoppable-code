import type {
  RepoFileIndex,
  WorkspaceAttachmentItem,
  WorkspaceNoteItem,
  WorkspacePromptItem,
} from '@canopy/desktop-shared/types';
import type { FileMentionOption } from '@canopy/ui-rich/types';
import { PROMPT_MENTION_KIND } from '@canopy/desktop-shared/lib/prompt-mention-expansion';
import { searchFiles } from './fuzzySearch';

export const NOTE_MENTION_KIND = 'note';
export { PROMPT_MENTION_KIND };
export const ATTACHMENT_MENTION_KIND = 'attachment';

export interface FileReferenceDisplayPathInput {
  relativePath: string;
  absolutePath: string;
  filename?: string;
  repoName?: string;
  rootKind?: RepoFileIndex['rootKind'];
  isAttachment?: boolean;
  kind?: string;
}

export function buildFileReferenceDisplayPath(
  file: FileReferenceDisplayPathInput,
  repoCount: number,
): string {
  if (file.kind === PROMPT_MENTION_KIND) {
    return `Prompt: ${file.filename ?? file.relativePath}`;
  }
  if (
    file.kind === NOTE_MENTION_KIND ||
    file.kind === ATTACHMENT_MENTION_KIND ||
    file.isAttachment ||
    file.rootKind === 'attachments'
  ) {
    return file.absolutePath;
  }
  if (
    file.repoName &&
    repoCount > 1 &&
    !file.relativePath.startsWith(`${file.repoName}/`)
  ) {
    return `${file.repoName}/${file.relativePath}`;
  }
  return file.relativePath;
}

export interface WorkspaceItemMentionSources {
  notes: readonly WorkspaceNoteItem[];
  prompts: readonly WorkspacePromptItem[];
  attachments: readonly WorkspaceAttachmentItem[];
}

export const EMPTY_NOTE_ITEMS: readonly WorkspaceNoteItem[] = [];
export const EMPTY_PROMPT_ITEMS: readonly WorkspacePromptItem[] = [];
export const EMPTY_ATTACHMENT_ITEMS: readonly WorkspaceAttachmentItem[] = [];

function fuzzyIncludes(query: string, haystack: string): boolean {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const target = haystack.toLowerCase();
  return tokens.every((token) => target.includes(token));
}

export function searchWorkspaceItemMentions(
  query: string,
  sources: WorkspaceItemMentionSources,
  limitPerGroup = 5,
): FileMentionOption[] {
  const options: FileMentionOption[] = [];

  for (const note of sources.notes) {
    if (!fuzzyIncludes(query, note.title)) continue;
    options.push({
      repoId: 'canopy:notes',
      repoName: 'Notes',
      relativePath: note.id,
      filename: note.title,
      absolutePath: note.absolutePath,
      kind: NOTE_MENTION_KIND,
    });
    if (options.length >= limitPerGroup) break;
  }

  const promptStart = options.length;
  for (const prompt of sources.prompts) {
    if (!fuzzyIncludes(query, prompt.title)) continue;
    options.push({
      repoId: 'canopy:prompts',
      repoName: 'Prompts',
      relativePath: prompt.id,
      filename: prompt.title,
      absolutePath: prompt.absolutePath,
      kind: PROMPT_MENTION_KIND,
    });
    if (options.length - promptStart >= limitPerGroup) break;
  }

  const attachmentStart = options.length;
  for (const attachment of sources.attachments) {
    if (!fuzzyIncludes(query, attachment.filename)) continue;
    options.push({
      repoId: 'canopy:attachments',
      repoName: 'Attachments',
      relativePath: attachment.filename,
      filename: attachment.filename,
      absolutePath: attachment.absolutePath,
      isAttachment: true,
      kind: ATTACHMENT_MENTION_KIND,
    });
    if (options.length - attachmentStart >= limitPerGroup) break;
  }

  return options;
}

export function searchFileMentions(
  query: string,
  repos: RepoFileIndex[],
  limit = 50,
): FileMentionOption[] {
  return searchFiles(query, repos, limit).map<FileMentionOption>((file) => ({
    repoId: file.repoId,
    repoName: file.repoName,
    relativePath: file.relativePath,
    filename: file.filename,
    absolutePath: file.absolutePath,
    matchedIndices: file.matchedIndices,
    ...(file.rootKind === 'attachments' ? { isAttachment: true } : {}),
  }));
}

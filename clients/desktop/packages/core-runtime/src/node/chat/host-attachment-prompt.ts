import { isAbsolute, relative, resolve } from 'node:path';
import type {
  ChatAttachmentPromptContext,
  ChatAttachmentPromptKind,
  FileReference,
} from '@canopy/agent-transcript/types';
import {
  MENTIONED_PLUGINS_PREAMBLE,
  REFERENCED_FILES_PREAMBLE,
} from '@canopy/protocol/automated-turn-messages';
import { issueSnapshotAttachments } from '@canopy/protocol/issue-trackers';

export interface HostAttachmentPromptOptions {
  text: string;
  fileReferences?: readonly FileReference[];
  attachmentPaths?: readonly string[];
  attachmentPromptContexts?: readonly ChatAttachmentPromptContext[];
  attachmentBaseDir?: string;
  cwd?: string;
}

const IN_APP_BROWSER_RESOURCE_PROMPT_KIND =
  'in-app-browser-resource' satisfies ChatAttachmentPromptKind;
export const PLUGIN_MENTION_KIND = 'plugin';

function isPathInsideDirectory(filePath: string, directory: string): boolean {
  const normalizedFilePath = resolve(filePath);
  const normalizedDirectory = resolve(directory);
  const relativePath = relative(normalizedDirectory, normalizedFilePath);

  return (
    relativePath === '' ||
    (!relativePath.startsWith('..') && !isAbsolute(relativePath))
  );
}

function assertPromptLine(
  filePath: string,
  what: 'attachment' | 'file reference',
): void {
  if (filePath.includes('\n') || filePath.includes('\r')) {
    throw new Error(
      `Invalid ${what} path: ${what} paths must not contain line breaks`,
    );
  }

  if (filePath.toLowerCase().includes('</system_instruction>')) {
    throw new Error(
      `Invalid ${what} path: ${what} paths must not contain reserved XML markers`,
    );
  }
}

export function assertFileReferencePaths(
  references: readonly FileReference[] | undefined,
): void {
  for (const { kind, absolutePath } of references ?? [])
    if (kind !== PLUGIN_MENTION_KIND)
      assertPromptLine(absolutePath, 'file reference');
}

export function validateAttachmentPath(
  filePath: string,
  attachmentBaseDir: string,
): string {
  assertPromptLine(filePath, 'attachment');

  if (!isAbsolute(filePath)) {
    throw new Error(
      'Invalid attachment path: attachment paths must be absolute',
    );
  }

  if (!isPathInsideDirectory(filePath, attachmentBaseDir)) {
    throw new Error(
      'Invalid attachment path: attachment must live inside the attachments directory',
    );
  }

  return resolve(filePath);
}

function formatFileReferencePath(
  absolutePath: string,
  cwd: string | undefined,
): string {
  if (!cwd || !isAbsolute(absolutePath)) {
    return absolutePath;
  }
  const rel = relative(resolve(cwd), resolve(absolutePath));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return absolutePath;
  }
  return rel;
}

function rewriteInlineFileReferences(
  text: string,
  fileReferences: readonly FileReference[],
  cwd: string | undefined,
): string {
  if (!cwd || fileReferences.length === 0) {
    return text;
  }
  const offsets = inlineFileReferenceOffsets(
    text,
    fileReferences.map((reference) => reference.displayPath),
  );
  let result = '';
  let cursor = 0;
  for (const [index, reference] of fileReferences.entries()) {
    const offset = offsets[index] ?? -1;
    if (offset === -1) continue;
    result +=
      text.slice(cursor, offset) +
      formatFileReferencePath(reference.absolutePath, cwd);
    cursor = offset + reference.displayPath.length;
  }
  return result + text.slice(cursor);
}

export function inlineFileReferenceOffsets(
  text: string,
  displayPaths: readonly string[],
): number[] {
  let cursor = 0;
  return displayPaths.map((displayPath) => {
    const offset = text.indexOf(displayPath, cursor);
    if (offset !== -1) cursor = offset + displayPath.length;
    return offset;
  });
}

function sanitizePreambleLabel(label: string): string {
  let clean = label;
  let before: string;
  do {
    before = clean;
    clean = before.replace(/<\/?system_instruction>/gi, '');
  } while (clean !== before);
  return clean.replace(/\s+/g, ' ').trim();
}

function resolveAttachmentPromptContextPaths(
  contexts: readonly ChatAttachmentPromptContext[] | undefined,
  attachmentBaseDir: string,
  promptKind: ChatAttachmentPromptKind,
): Set<string> {
  const paths = new Set<string>();
  for (const context of contexts ?? []) {
    if (context.promptKind !== promptKind) {
      continue;
    }
    try {
      paths.add(
        validateAttachmentPath(context.attachmentPath, attachmentBaseDir),
      );
    } catch {}
  }
  return paths;
}

export function buildHostAttachmentPrompt(
  options: HostAttachmentPromptOptions,
): string {
  let submittedText = options.text;

  const references = (options.fileReferences ?? []).filter(
    ({ kind, absolutePath }) =>
      kind === PLUGIN_MENTION_KIND || absolutePath !== '',
  );
  assertFileReferencePaths(references);
  const pluginMentions = references.filter(
    ({ kind }) => kind === PLUGIN_MENTION_KIND,
  );
  const fileReferences = references.filter(
    ({ kind }) => kind !== PLUGIN_MENTION_KIND,
  );

  if (fileReferences.length > 0) {
    submittedText = rewriteInlineFileReferences(
      submittedText,
      fileReferences,
      options.cwd,
    );
  }

  if (pluginMentions.length > 0) {
    submittedText = [
      MENTIONED_PLUGINS_PREAMBLE,
      ...pluginMentions.map(
        (mention) => `- ${sanitizePreambleLabel(mention.displayPath)}`,
      ),
      '',
      submittedText,
    ].join('\n');
  }

  if (fileReferences.length > 0) {
    submittedText = [
      REFERENCED_FILES_PREAMBLE,
      ...fileReferences.map(
        (reference) =>
          `- ${formatFileReferencePath(reference.absolutePath, options.cwd)}`,
      ),
      '',
      submittedText,
    ].join('\n');
  }

  if (options.attachmentPaths && options.attachmentPaths.length > 0) {
    if (!options.attachmentBaseDir) {
      throw new Error(
        'Invalid attachment configuration: attachmentBaseDir is required when attachmentPaths are provided',
      );
    }

    const attachmentBaseDir = options.attachmentBaseDir;
    const validatedAttachmentPaths = options.attachmentPaths.map((attachment) =>
      validateAttachmentPath(attachment, attachmentBaseDir),
    );
    const inAppBrowserResourcePaths = resolveAttachmentPromptContextPaths(
      options.attachmentPromptContexts,
      attachmentBaseDir,
      IN_APP_BROWSER_RESOURCE_PROMPT_KIND,
    );
    const issueSnapshots = issueSnapshotAttachments(
      options.attachmentPromptContexts,
      (attachmentPath) =>
        validateAttachmentPath(attachmentPath, attachmentBaseDir),
    );
    const issueSnapshotPaths = issueSnapshots.paths;
    const defaultAttachmentPaths = validatedAttachmentPaths.filter(
      (attachmentPath) =>
        !inAppBrowserResourcePaths.has(attachmentPath) &&
        !issueSnapshotPaths.has(attachmentPath),
    );
    const browserAttachmentPaths = validatedAttachmentPaths.filter(
      (attachmentPath) => inAppBrowserResourcePaths.has(attachmentPath),
    );
    const issueAttachmentPaths = validatedAttachmentPaths.filter(
      (attachmentPath) => issueSnapshotPaths.has(attachmentPath),
    );

    const attachmentInstructionLines: string[] = [];
    if (defaultAttachmentPaths.length > 0) {
      attachmentInstructionLines.push(
        '<system_instruction>Review these attachments before responding to the user message:',
        ...defaultAttachmentPaths,
        '</system_instruction>',
      );
    }
    if (browserAttachmentPaths.length > 0) {
      if (attachmentInstructionLines.length > 0) {
        attachmentInstructionLines.push('');
      }
      attachmentInstructionLines.push(
        '<system_instruction>Review these in-app browser resource attachments before responding to the user message. They were captured from the in-app browser session and may reference selected UI elements, page URL/title, locators, DOM excerpts, screenshots, viewport/theme, and recent console/network diagnostics:',
        ...browserAttachmentPaths,
        '</system_instruction>',
      );
    }
    if (issueAttachmentPaths.length > 0) {
      if (attachmentInstructionLines.length > 0) {
        attachmentInstructionLines.push('');
      }
      attachmentInstructionLines.push(
        `<system_instruction>Review these ${issueSnapshots.noun} snapshot attachments before responding to the user message. Read the referenced markdown file(s) and treat the ticket as the task's source context:`,
        ...issueAttachmentPaths,
        '</system_instruction>',
      );
    }

    submittedText = [...attachmentInstructionLines, '', submittedText].join(
      '\n',
    );
  }
  return submittedText;
}

import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { isRecord } from '../type-guards';
import { compareText, isoFromValue } from './file-head';

/**
 * The Claude transcript and Codex rollout head readers the external project
 * scan and the presence probe share (CAN-2439). They read only the leading
 * metadata records a bounded head holds; prompt bodies are never retained.
 */

export const CLAUDE_TITLE_MAX_LENGTH = 120;
/** Only the first lines can become a title; never scan a whole transcript block. */
const CLAUDE_TITLE_SCAN_CHARS = 4096;

/** Claude Code's `projects/<slug>` name for a cwd: every other character becomes `-`. */
export function claudeProjectDirSlug(root: string): string {
  return root.replace(/[^A-Za-z0-9-]/g, '-');
}

/**
 * Whether a `projects/<slug>` directory name lies at or under one of the
 * given roots' slugs. A slug either names the root itself or a path beneath
 * it (`<slug>-…`); a bare prefix match would also swallow unrelated
 * siblings such as `~/.canopy2`.
 *
 * The encoding is lossy: `/`, `.`, and space all become `-`, so a sibling
 * spelled `<root>-x`, `<root>.x`, or `<root> x` is indistinguishable from a
 * path under the root and is skipped too. Every root the adapter excludes is
 * a dot-directory in the home folder or a temp root, so that needs a project
 * folder literally named after the app's data directory; the trade is
 * accepted for the speed. The presence probe applies the same rule, and also
 * to attached Cowork folders, where a sibling spelled `<folder>-x` is a
 * known false negative backstopped by its global-config check.
 */
export function isClaudeProjectDirUnderRoots(
  name: string,
  rootSlugs: readonly string[],
): boolean {
  return rootSlugs.some((slug) => name === slug || name.startsWith(`${slug}-`));
}

function isSdkEntrypoint(record: Record<string, unknown>): boolean {
  const entrypoint =
    typeof record.entrypoint === 'string' ? record.entrypoint : '';
  const promptSource =
    typeof record.promptSource === 'string' ? record.promptSource : '';
  return entrypoint.startsWith('sdk') || promptSource === 'sdk';
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) =>
      isRecord(item) && item.type === 'text' && typeof item.text === 'string'
        ? item.text
        : '',
    )
    .filter(Boolean)
    .join('\n');
}

/** First non-empty line of a user prompt, without XML-ish system wrappers. */
export function summarizeTitle(text: string): string | null {
  const stripped = text
    .slice(0, CLAUDE_TITLE_SCAN_CHARS)
    .replace(/<[a-zA-Z_-]+[^>]*>[\s\S]*?<\/[a-zA-Z_-]+>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!stripped) return null;
  return stripped.length > CLAUDE_TITLE_MAX_LENGTH
    ? `${stripped.slice(0, CLAUDE_TITLE_MAX_LENGTH - 1)}…`
    : stripped;
}

interface TranscriptHeadMetadata {
  cwd: string;
  sessionId: string;
  native: boolean;
  startedAt: string | null;
  title: string | null;
}

export function readClaudeTranscriptHeadMetadata(
  records: Record<string, unknown>[],
): TranscriptHeadMetadata | null {
  let cwd: string | null = null;
  let sessionId: string | null = null;
  let native = true;
  let startedAt: string | null = null;
  let aiTitle: string | null = null;
  let summaryTitle: string | null = null;
  let firstUserTitle: string | null = null;
  for (const record of records) {
    const type = typeof record.type === 'string' ? record.type : '';
    if (type === 'ai-title' && typeof record.aiTitle === 'string') {
      aiTitle ??= summarizeTitle(record.aiTitle);
      continue;
    }
    if (type === 'summary' && typeof record.summary === 'string') {
      summaryTitle ??= summarizeTitle(record.summary);
      continue;
    }
    if (
      cwd === null &&
      typeof record.cwd === 'string' &&
      path.isAbsolute(record.cwd)
    ) {
      cwd = record.cwd;
      if (typeof record.sessionId === 'string') sessionId = record.sessionId;
      native = !isSdkEntrypoint(record);
      startedAt = isoFromValue(record.timestamp);
    }
    if (
      firstUserTitle === null &&
      type === 'user' &&
      record.isMeta !== true &&
      record.isSidechain !== true &&
      isRecord(record.message)
    ) {
      firstUserTitle = summarizeTitle(textFromContent(record.message.content));
    }
  }
  if (!cwd || !sessionId) return null;
  return {
    cwd,
    sessionId,
    native,
    startedAt,
    title: aiTitle ?? summaryTitle ?? firstUserTitle,
  };
}

interface RolloutHeadMetadata {
  threadId: string;
  cwd: string;
  originator: string;
  startedAt: string | null;
  title: string | null;
}

export function readCodexRolloutHeadMetadata(
  records: Record<string, unknown>[],
): RolloutHeadMetadata | null {
  const meta = records.find((record) => record.type === 'session_meta');
  if (!meta || !isRecord(meta.payload)) return null;
  const payload = meta.payload;
  if (
    typeof payload.id !== 'string' ||
    typeof payload.cwd !== 'string' ||
    !path.isAbsolute(payload.cwd)
  ) {
    return null;
  }
  let title: string | null = null;
  for (const record of records) {
    if (record.type !== 'event_msg' || !isRecord(record.payload)) continue;
    if (record.payload.type !== 'user_message') continue;
    if (typeof record.payload.message !== 'string') continue;
    title = summarizeTitle(record.payload.message);
    if (title) break;
  }
  return {
    threadId: payload.id,
    cwd: payload.cwd,
    originator:
      typeof payload.originator === 'string' ? payload.originator : '',
    startedAt: isoFromValue(payload.timestamp) ?? isoFromValue(meta.timestamp),
    title,
  };
}

export async function listCodexDayDirectoriesNewestFirst(
  root: string,
): Promise<string[]> {
  // sessions/YYYY/MM/DD — lexical descending order is chronological descending.
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const dirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => compareText(b, a));
    for (const name of dirs) {
      const next = path.join(dir, name);
      if (depth === 2) out.push(next);
      else await walk(next, depth + 1);
    }
  };
  await walk(root, 0);
  return out;
}

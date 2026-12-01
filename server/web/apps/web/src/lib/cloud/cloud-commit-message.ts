// ---------------------------------------------------------------------------
// A commit message for a cloud worktree's changes (REG-3025). Server-only.
//
// One bounded request through the web model gateway over the changed file
// list; never throws. Any failure answers `Update <n> files`.
// ---------------------------------------------------------------------------

import { loggerFor } from '@/lib/logger';
import { GatewayLlmJson } from '@/lib/memory/llm';

const MESSAGE_MODEL = 'anthropic/claude-haiku-4.5';
const MESSAGE_MAX_TOKENS = 200;
const MESSAGE_TIMEOUT_MS = 10_000;
const MAX_FILES = 200;
const MAX_SUBJECT_CHARS = 72;
const MAX_MESSAGE_CHARS = 2_000;

const SYSTEM_PROMPT = [
  'You write a git commit message for the listed file changes.',
  'Return one structured object with a `message` field.',
  'The first line is an imperative summary of at most 72 characters, with no trailing period.',
  'Add a blank line and a short body only when the summary cannot say enough.',
].join(' ');

const MESSAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['message'],
  properties: { message: { type: 'string' } },
} as const;

export interface CommitMessageFile {
  readonly path: string;
  readonly status: string;
}

export type CommitMessageCompletion = (
  system: string,
  user: string,
) => Promise<unknown>;

export function fallbackCommitMessage(
  files: readonly CommitMessageFile[],
): string {
  if (files.length === 1 && files[0] !== undefined) {
    return `Update ${files[0].path}`.slice(0, MAX_SUBJECT_CHARS);
  }
  return files.length === 0 ? 'Update files' : `Update ${files.length} files`;
}

async function completeThroughGateway(
  system: string,
  user: string,
): Promise<unknown> {
  const llm = new GatewayLlmJson(
    {},
    {
      timeoutMs: MESSAGE_TIMEOUT_MS,
      maxRetries: 0,
      budget: { maxRequests: 1, usedRequests: 0 },
      typedErrors: true,
    },
  );
  return (
    await llm.complete<unknown>({
      model: MESSAGE_MODEL,
      system,
      user,
      schema: MESSAGE_SCHEMA,
      maxTokens: MESSAGE_MAX_TOKENS,
    })
  ).value;
}

function messageOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const message: unknown = Reflect.get(value, 'message');
  if (typeof message !== 'string') return null;
  const trimmed = message.trim();
  if (trimmed === '') return null;
  const [subject = '', ...rest] = trimmed.split('\n');
  return [subject.slice(0, MAX_SUBJECT_CHARS), ...rest]
    .join('\n')
    .slice(0, MAX_MESSAGE_CHARS);
}

export async function generateCommitMessage(
  files: readonly CommitMessageFile[],
  complete: CommitMessageCompletion = completeThroughGateway,
): Promise<string> {
  const user = files
    .slice(0, MAX_FILES)
    .map((file) => `${file.status} ${file.path}`)
    .join('\n');
  try {
    const message = messageOf(await complete(SYSTEM_PROMPT, user));
    if (message !== null) return message;
  } catch (error) {
    loggerFor('cloud-commit-message').warn('commit message generation failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return fallbackCommitMessage(files);
}

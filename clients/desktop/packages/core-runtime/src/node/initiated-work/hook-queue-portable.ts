import { isAbsolute, join, relative, sep } from 'node:path';
import {
  CoreHookQueueChatPayloadSchema,
  CoreHookQueuePipelinePayloadSchema,
  type CanopyJsonValue,
  type CoreHookQueuePayload,
} from '@canopy/protocol/canopy-core';
import type { HookQueueKind } from './hook-queue-store';

/*
 * Queued hook details without absolute paths (CAN-9909 H2 Part A): a file
 * reference or a workflow's folder is kept relative to the worktree `base`,
 * and only a location below `base` is accepted either way.
 */

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  );
}

/** `absolute` as a `/`-separated path below `base`, or null. */
function below(base: string, absolute: unknown): string | null {
  if (typeof absolute !== 'string' || !isAbsolute(absolute)) return null;
  const path = relative(base, absolute);
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path))
    return null;
  return path.split(sep).join('/');
}

function without(
  value: Record<string, unknown>,
  ...keys: string[]
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !keys.includes(key)),
  );
}

function inside(base: string, path: string): string | null {
  const absolute = join(base, ...path.split('/'));
  return below(base, absolute) === null ? null : absolute;
}

/** Desktop details (absolute paths) as wire details, or null if any is outside `base`. */
export function toPortableHookQueuePayload(
  kind: HookQueueKind,
  saved: unknown,
  base: string,
): CoreHookQueuePayload | null {
  if (!record(saved)) return null;
  if (kind === 'pipeline') {
    const path = below(base, saved.cwd);
    if (path === null || !record(saved.action)) return null;
    const { action } = saved;
    const parsed = CoreHookQueuePipelinePayloadSchema.safeParse({
      ...without(saved, 'cwd'),
      portable: 1,
      location: { kind: 'worktree', path },
      action: defined({
        type: action.type,
        source: action.source,
        id: action.id,
        inputs: action.inputs,
        executionContext: action.executionContext,
      }),
    });
    return parsed.success ? { kind, pipeline: parsed.data } : null;
  }
  let references: unknown[] | undefined;
  if (saved.fileReferences !== undefined) {
    if (!Array.isArray(saved.fileReferences)) return null;
    references = [];
    for (const file of saved.fileReferences as unknown[]) {
      if (!record(file) || typeof file.absolutePath !== 'string') return null;
      const plugin = file.absolutePath.startsWith('plugin://');
      const path = plugin ? null : below(base, file.absolutePath);
      if (!plugin && path === null) return null;
      references.push(
        defined({
          location: plugin
            ? { kind: 'plugin', uri: file.absolutePath }
            : { kind: 'worktree', path },
          displayPath:
            file.displayPath === file.absolutePath
              ? undefined
              : file.displayPath,
          repoName: file.repoName,
          kind: file.kind,
          textStart: file.textStart,
        }),
      );
    }
  }
  const config = record(saved.modelConfig) ? saved.modelConfig : {};
  const parsed = CoreHookQueueChatPayloadSchema.safeParse(
    defined({
      ...saved,
      portable: 1,
      fileReferences: references,
      modelConfig: {
        thinkingLevel: config.thinkingLevel,
        speed: config.speed,
        fastMode: config.fastMode,
      },
    }),
  );
  return parsed.success ? { kind, chat: parsed.data } : null;
}

/** Wire details as desktop details below `base`, or null if any escapes it. */
export function fromPortableHookQueuePayload(
  payload: CoreHookQueuePayload,
  base: string,
): CanopyJsonValue | null {
  if (payload.kind === 'pipeline') {
    const { pipeline } = payload;
    const cwd = inside(base, pipeline.location.path);
    const rest = without(pipeline, 'portable', 'location');
    return cwd === null
      ? null
      : (JSON.parse(JSON.stringify({ ...rest, cwd })) as CanopyJsonValue);
  }
  const { fileReferences } = payload.chat;
  const rest = without(payload.chat, 'portable', 'fileReferences');
  const references: Record<string, unknown>[] = [];
  for (const file of fileReferences ?? []) {
    const absolutePath =
      file.location.kind === 'plugin'
        ? file.location.uri
        : inside(base, file.location.path);
    if (absolutePath === null) return null;
    references.push(
      defined({
        displayPath: file.displayPath ?? absolutePath,
        absolutePath,
        repoName: file.repoName,
        kind: file.kind,
        textStart: file.textStart,
      }),
    );
  }
  return JSON.parse(
    JSON.stringify({
      ...rest,
      ...(fileReferences ? { fileReferences: references } : {}),
    }),
  ) as CanopyJsonValue;
}

/** Saved details: portable ones as they are, legacy ones checked against `base()`. */
export async function savedHookQueuePayload(
  kind: HookQueueKind,
  saved: unknown,
  base: () => Promise<string | null>,
): Promise<CoreHookQueuePayload | null> {
  if (record(saved) && saved.portable === 1) {
    if (kind === 'chat') {
      const parsed = CoreHookQueueChatPayloadSchema.safeParse(saved);
      return parsed.success ? { kind, chat: parsed.data } : null;
    }
    const parsed = CoreHookQueuePipelinePayloadSchema.safeParse(saved);
    return parsed.success ? { kind, pipeline: parsed.data } : null;
  }
  const root = await base().catch(() => null);
  return root ? toPortableHookQueuePayload(kind, saved, root) : null;
}

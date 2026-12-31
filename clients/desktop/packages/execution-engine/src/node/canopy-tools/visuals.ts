import { randomUUID } from 'node:crypto';
import {
  VISUAL_HTML_MAX_BYTES,
  VISUAL_TITLE_MAX_LENGTH,
  clampVisualHeight,
  isValidVisualHeights,
} from '@canopy/agent-transcript/lib/visual-ref';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  CORE_CHAT_VISUAL_STAGE_GRANTS,
  type CanopyQueryDefinitionMap,
  type CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
  type CoreChatVisualStageParams,
  type WorkerVisualPageParams,
  type WorkerVisualPageResult,
} from '@canopy/protocol/canopy-core';
import {
  VISUAL_PREVIEW_BUDGETS,
  VISUAL_PREVIEW_LIMITS,
} from '../../lib/visual-preview-limits';
import type {
  CanopyToolExecutorContext,
  CanopyToolTextResult,
} from './executor-ports';
import { previewVisualSchema, showVisualSchema } from './input-schemas';
import type { CanopyToolCallerHost } from './session-operations';

export type CanopyToolVisualKey = 'show_visual' | 'preview_visual';

export function isCanopyToolVisualKey(key: string): key is CanopyToolVisualKey {
  return key === 'show_visual' || key === 'preview_visual';
}

export type CanopyToolVisualMeasureRequest = Omit<
  Extract<WorkerVisualPageParams, { mode: 'measure' }>,
  'scope' | 'mode'
>;
export type CanopyToolVisualPreviewRequest = Omit<
  Extract<WorkerVisualPageParams, { mode: 'preview' }>,
  'scope' | 'mode'
>;
export type CanopyToolVisualMeasured = Extract<
  WorkerVisualPageResult,
  { mode: 'measure' }
>;
export type CanopyToolVisualPreviewed = Extract<
  WorkerVisualPageResult,
  { mode: 'preview' }
>;

export type CanopyToolVisualImages =
  | {
      readonly ok: true;
      readonly value: {
        readonly html: string;
        readonly unresolvedImagePaths: readonly string[];
      };
    }
  | { readonly ok: false; readonly reason: 'tooLarge' | 'tooManyImages' };

export interface CanopyToolVisualPorts {
  enabled(): boolean;
  inlineImages(html: string): Promise<CanopyToolVisualImages>;
  measure(
    request: CanopyToolVisualMeasureRequest,
    signal: AbortSignal,
  ): Promise<CanopyToolVisualMeasured>;
  preview(
    request: CanopyToolVisualPreviewRequest,
    signal: AbortSignal | undefined,
  ): Promise<CanopyToolVisualPreviewed>;
  stage(visual: CoreChatVisualStageParams['visual']): Promise<unknown>;
}

export const PREVIEW_VISUAL_UNAVAILABLE_TEXT =
  "Preview isn't available in this chat: its host has no render engine for visuals. ShowVisual still shows a visual, without measured heights.";

const IMAGE_FAILURES: Readonly<Record<'tooLarge' | 'tooManyImages', string>> = {
  tooLarge:
    'The visual exceeds the 4 MiB prepared-document limit. Downscale images and try again.',
  tooManyImages:
    'A visual can contain at most 32 distinct local images. Remove some images and try again.',
};

const DISPLAY_NAMES: Readonly<Record<CanopyToolVisualKey, string>> = {
  show_visual: 'ShowVisual',
  preview_visual: 'PreviewVisual',
};

function failure(text: string): CanopyToolTextResult {
  return { text, isError: true };
}

function isVisualText(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code === 0 ||
      (code < 32 && code !== 9 && code !== 10 && code !== 13) ||
      code === 127
    )
      return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!Number.isFinite(next) || next < 0xdc00 || next > 0xdfff)
        return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function validateVisualHtml(
  rawHtml: string,
): { ok: true; html: string } | { ok: false; error: string } {
  const html = rawHtml.replace(/^\uFEFF/, '');
  if (!isVisualText(html))
    return {
      ok: false,
      error: 'The visual must be a text HTML document, not binary data.',
    };
  const size = Buffer.byteLength(html, 'utf8');
  if (size < 1 || size > VISUAL_HTML_MAX_BYTES)
    return {
      ok: false,
      error:
        'The HTML document must be at most 512,000 UTF-8 bytes. Shorten it and try again.',
    };
  return { ok: true, html };
}

export function executeCanopyToolVisual(
  key: CanopyToolVisualKey,
  rawArgs: unknown,
  ports: CanopyToolVisualPorts | undefined,
  context: CanopyToolExecutorContext = {},
): Promise<CanopyToolTextResult> {
  if (!ports)
    return Promise.resolve(
      failure(`${DISPLAY_NAMES[key]} isn't available in this chat.`),
    );
  if (!ports.enabled())
    return Promise.resolve(failure('Visuals are turned off.'));
  return key === 'show_visual'
    ? showVisual(rawArgs, ports, context)
    : previewVisual(rawArgs, ports, context);
}

function acceptedHeights(
  result: CanopyToolVisualMeasured | undefined,
  widths: readonly number[],
  maxHeight: number,
): [number, number][] | undefined {
  if (result?.status !== 'ok' || !isValidVisualHeights(result.heights))
    return undefined;
  if (result.heights.length !== widths.length) return undefined;
  const byWidth = new Map<number, number>();
  for (const [width, height] of result.heights) {
    if (
      !widths.includes(width) ||
      byWidth.has(width) ||
      height < 80 ||
      height > maxHeight
    )
      return undefined;
    byWidth.set(width, height);
  }
  return widths.map((width): [number, number] => [
    width,
    byWidth.get(width) ?? maxHeight,
  ]);
}

async function measureHeights(
  ports: CanopyToolVisualPorts,
  html: string,
  maxHeight: number,
): Promise<[number, number][] | undefined> {
  const controller = new AbortController();
  const widths = VISUAL_PREVIEW_LIMITS.measureWidths;
  const deadlineMs = VISUAL_PREVIEW_LIMITS.measureDeadlineMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve): void => {
    timer = setTimeout((): void => resolve(undefined), deadlineMs);
  });
  const measurement = Promise.resolve()
    .then(() =>
      ports.measure(
        { prepared: { html }, maxHeight, widths: [...widths], deadlineMs },
        controller.signal,
      ),
    )
    .catch((): undefined => undefined);
  try {
    const result = await Promise.race([measurement, timeout]);
    return acceptedHeights(result, widths, maxHeight);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

async function showVisual(
  rawArgs: unknown,
  ports: CanopyToolVisualPorts,
  context: CanopyToolExecutorContext,
): Promise<CanopyToolTextResult> {
  const parsed = showVisualSchema.safeParse(rawArgs);
  if (!parsed.success)
    return failure('Check the HTML, title, and height for ShowVisual.');
  const { title, height } = parsed.data;
  const valid = validateVisualHtml(parsed.data.html);
  if (!valid.ok) return failure(valid.error);
  if (!title || title.length > VISUAL_TITLE_MAX_LENGTH)
    return failure('Give the visual a title of 1 to 120 characters.');
  const inlined = await ports.inlineImages(valid.html);
  if (!inlined.ok) return failure(IMAGE_FAILURES[inlined.reason]);
  const { html, unresolvedImagePaths } = inlined.value;
  if (unresolvedImagePaths.length > 0)
    return failure(
      `These images could not be read: ${unresolvedImagePaths.join(', ')}. Use paths inside the workspace, or remove them.`,
    );
  const maxHeight = clampVisualHeight(height);
  const heights = await measureHeights(ports, html, maxHeight);
  const visualId = `vis_${randomUUID().toLowerCase()}`;
  try {
    await ports.stage({
      visualId,
      html,
      title,
      maxHeight,
      ...(heights ? { heights } : {}),
      ...(context.codexCallId ? { codexCallId: context.codexCallId } : {}),
    });
  } catch {
    return failure(
      'The visual could not be shown in this chat. Check that the chat is still open, then try again.',
    );
  }
  return {
    text: `${visualId} Shown to the user above your reply. Don't announce, describe, or restate it; add only what it doesn't show.`,
  };
}

function boundedLine(value: string): string {
  return value.slice(0, VISUAL_PREVIEW_LIMITS.diagnostics.chars);
}

function formatDiagnostics(result: CanopyToolVisualPreviewed): string[] {
  const lines: string[] = [];
  for (const item of result.console)
    lines.push(
      `Console ${item.level} (untrusted page output): ${boundedLine(item.message)}`,
    );
  if (result.omitted.console)
    lines.push(`${result.omitted.console} more console messages omitted.`);
  for (const item of result.cspViolations)
    lines.push(
      `CSP violation (untrusted page output): ${boundedLine(item.directive)} blocked ${boundedLine(item.blockedUri)}`,
    );
  if (result.omitted.cspViolations)
    lines.push(`${result.omitted.cspViolations} more CSP violations omitted.`);
  for (const url of result.blockedRequests)
    lines.push(`Blocked request: ${boundedLine(url)}`);
  if (result.omitted.blockedRequests)
    lines.push(
      `${result.omitted.blockedRequests} more blocked requests omitted.`,
    );
  if (result.blockedRequests.length || result.omitted.blockedRequests)
    lines.push(
      'Blocked requests are not a complete network log; WebRTC and preconnect can bypass it.',
    );
  return lines;
}

async function previewVisual(
  rawArgs: unknown,
  ports: CanopyToolVisualPorts,
  context: CanopyToolExecutorContext,
): Promise<CanopyToolTextResult> {
  const parsed = previewVisualSchema.safeParse(rawArgs);
  if (!parsed.success)
    return failure('Check the HTML, width, and appearance for PreviewVisual.');
  const { appearance, width = VISUAL_PREVIEW_LIMITS.defaultWidth } =
    parsed.data;
  const imageBudgetBytes =
    context.imageBudgetBytes ?? VISUAL_PREVIEW_BUDGETS.acpImageBytes;
  const valid = validateVisualHtml(parsed.data.html);
  if (!valid.ok) return failure(valid.error);
  const inlined = await ports.inlineImages(valid.html);
  if (!inlined.ok) return failure(IMAGE_FAILURES[inlined.reason]);
  const { html, unresolvedImagePaths } = inlined.value;
  let result: CanopyToolVisualPreviewed;
  try {
    result = await ports.preview(
      {
        prepared: { html },
        width,
        ...(appearance ? { appearance } : {}),
        imageBudgetBytes,
      },
      context.signal,
    );
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    if (error.payload.kind === 'capability_unavailable')
      return failure(PREVIEW_VISUAL_UNAVAILABLE_TEXT);
    if (error.payload.kind === 'cancelled')
      return failure('Preview was stopped.');
    throw error;
  }
  const lines = [
    result.status === 'ok'
      ? `Preview rendered at ${width}px. Content height: ${result.contentHeight}px; captured height: ${result.capturedHeight}px.`
      : result.status === 'busy'
        ? 'Preview is busy. Try again shortly.'
        : result.status === 'timeout'
          ? 'Preview timed out. Simplify the HTML and try again.'
          : result.status === 'aborted'
            ? 'Preview was stopped.'
            : 'Preview failed. Check the HTML and try again.',
    result.image
      ? `Screenshot: ${result.image.mime}, ${result.image.width}×${result.image.height}, ${result.image.bytes} bytes.`
      : imageBudgetBytes === VISUAL_PREVIEW_BUDGETS.acpImageBytes
        ? "A screenshot isn't available for this model."
        : `Screenshot omitted: ${result.imageOmittedReason ?? 'no image was captured'}.`,
    ...unresolvedImagePaths.map(
      (path) => `Unresolved image path: ${boundedLine(path)}`,
    ),
    ...formatDiagnostics(result),
  ];
  const maxTextBytes = VISUAL_PREVIEW_BUDGETS.codexTextBytes;
  let text = lines.join('\n');
  if (Buffer.byteLength(text, 'utf8') > maxTextBytes) {
    while (
      lines.length > 2 &&
      Buffer.byteLength(
        `${lines.join('\n')}\nMore diagnostics omitted.`,
        'utf8',
      ) > maxTextBytes
    )
      lines.pop();
    text = `${lines.join('\n')}\nMore diagnostics omitted.`;
  }
  return {
    text,
    ...(result.status !== 'ok' ? { isError: true } : {}),
    ...(result.image ? { imageDataUrl: result.image.dataUrl } : {}),
  };
}

export async function stageCanopyToolVisual(
  dispatcher: Pick<
    CanopyDispatcher<
      CanopyQueryDefinitionMap,
      typeof CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS
    >,
    'instruction'
  >,
  host: CanopyToolCallerHost,
  chat: { projectId: string; worktreeId: string; chatId: string },
  visual: CoreChatVisualStageParams['visual'],
): Promise<void> {
  const idempotencyKey = `agent-visual-stage:${chat.chatId}:${visual.visualId}`;
  await dispatcher.instruction(
    'core.chat.visual.stage',
    {
      recipient: {
        workspaceId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
      },
      visual,
      _meta: { idempotencyKey },
    },
    {
      caller: {
        principalId: 'desktop-agent-visuals',
        clientInstanceId: host.clientInstanceId,
        authorityId: host.authorityId,
        interfaceKind: 'mcp',
        grants: [CORE_CHAT_VISUAL_STAGE_GRANTS.write],
      },
      metadata: { idempotencyKey },
    },
  );
}

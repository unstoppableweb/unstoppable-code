import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import { VISUAL_PREVIEW_BUDGETS } from '@canopy/execution-engine/lib/visual-preview-limits';
import type { CanopyToolHostFamilies } from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import type { CanopyToolCallerHost } from '@canopy/execution-engine/node/canopy-tools/session-operations';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import {
  executeCanopyToolVisual,
  isCanopyToolVisualKey,
  stageCanopyToolVisual,
  type CanopyToolVisualImages,
  type CanopyToolVisualPorts,
} from '@canopy/execution-engine/node/canopy-tools/visuals';
import {
  AGENT_SECRET_REDACTION_MIN_LENGTH,
  agentSecretRedactionPlaceholder,
  agentSecretValueForms,
  type AgentSecretValues,
} from '@canopy/protocol/agent-secrets';
import {
  CORE_CHAT_VISUAL_STAGE_GRANTS,
  WORKER_VISUAL_LIMITS,
  type CanopyQueryDefinitionMap,
  type CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
  type WorkerVisualPageResult,
} from '@canopy/protocol/canopy-core';
import { interfaceRequestRefused } from './agent-interface-requests';
import {
  daemonSecretHiding,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import type { DaemonVisualRenderer } from './agent-visual-requests';
import {
  DAEMON_TURN_TOOL_BETWEEN_TURNS,
  limitedToolOperations,
  type DaemonToolTurn,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { inlineConfinedVisualImages } from './shared-artifact-source-html';

const STAGE_ROW: Readonly<Record<string, readonly string[]>> = {
  'core.chat.visual.stage': [CORE_CHAT_VISUAL_STAGE_GRANTS.write],
};

export const DAEMON_VISUAL_UNHIDDEN =
  "Saved secrets couldn't be hidden in this visual, so it wasn't drawn or shown. Continue without it.";

const VISUAL_TOOL_KEYS: readonly CanopyToolKey[] = [
  'show_visual',
  'preview_visual',
];

export interface DaemonTurnVisualPorts {
  readonly canonicalDataRoot: string;
  readonly dispatcher: () => CanopyDispatcher;
  readonly enabled: () => boolean;
  readonly imageRoots: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<readonly string[]>;
  readonly render: DaemonVisualRenderer;
}

export function daemonTurnVisualToolKeys(
  ports: Pick<DaemonTurnVisualPorts, 'enabled'>,
): readonly CanopyToolKey[] {
  return ports.enabled() ? VISUAL_TOOL_KEYS : [];
}

export function createDaemonVisualImageRoots(
  files: Pick<DaemonChatFileRoots, 'listFileRoots' | 'resolveAttachmentsRoot'>,
  codexHome: () => string | null | undefined,
): DaemonTurnVisualPorts['imageRoots'] {
  return async (scope) => {
    const [roots, attachments] = await Promise.all([
      files.listFileRoots?.(scope),
      files.resolveAttachmentsRoot?.(scope),
    ]);
    const home = codexHome();
    return [
      ...(roots ?? []).map(({ absolutePath }) => absolutePath),
      ...(attachments ? [attachments] : []),
      ...(home ? [join(home, 'generated_images')] : []),
    ];
  };
}

async function canonicalRoots(
  read: () => Promise<readonly string[]>,
): Promise<string[]> {
  const roots = await read().catch((): readonly string[] => []);
  const canonical = await Promise.all(
    roots.map((root) => realpath(root).catch((): undefined => undefined)),
  );
  return canonical.filter((root): root is string => root !== undefined);
}

function pageOf<Mode extends WorkerVisualPageResult['mode']>(
  mode: Mode,
  result: WorkerVisualPageResult,
): Extract<WorkerVisualPageResult, { mode: Mode }> {
  const isPage = (
    page: WorkerVisualPageResult,
  ): page is Extract<WorkerVisualPageResult, { mode: Mode }> =>
    page.mode === mode;
  if (!isPage(result))
    throw new Error('The render result does not match the request.');
  return result;
}

const HTML_REFERENCES: readonly (readonly [string, readonly string[]])[] = [
  ['&', ['&amp;']],
  ['<', ['&lt;']],
  ['>', ['&gt;']],
  ['"', ['&quot;', '&#34;']],
  ["'", ['&#39;', '&#x27;', '&apos;', '&#039;']],
];

function htmlSpellings(value: string): readonly string[] {
  if (value.length < AGENT_SECRET_REDACTION_MIN_LENGTH) return [];
  let spellings = [value];
  for (const [character, references] of HTML_REFERENCES)
    if (value.includes(character))
      spellings = spellings.flatMap((spelling) => [
        spelling,
        ...references.map((each) => spelling.split(character).join(each)),
      ]);
  return spellings.slice(1);
}

function hidingHtmlSpellings(secrets: DaemonTurnSecrets): DaemonTurnSecrets {
  const { guard } = secrets;
  return {
    ...secrets,
    guard: {
      ...guard,
      valuesToHide: (chat, root) =>
        guard
          .valuesToHide(chat, root)
          .flatMap((group) => [
            group,
            ...Object.entries(group).flatMap(([name, value]) =>
              htmlSpellings(value).map((spelling) => ({ [name]: spelling })),
            ),
          ]),
    },
  };
}

const HTML_REFERENCE = /&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));?/gi;
const NAMED_CHARACTERS: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

interface NamedSpan extends TextSpan {
  readonly name: string;
}

function numberedCharacter(code: number): string {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
}

function decodeHtmlReferences(html: string): {
  readonly text: string;
  readonly written: (index: number) => TextSpan;
} {
  const references: (TextSpan & {
    readonly at: number;
    readonly size: number;
  })[] = [];
  let shorter = 0;
  const text = html.replace(
    HTML_REFERENCE,
    (
      reference: string,
      decimal: string | undefined,
      hex: string | undefined,
      named: string | undefined,
      start: number,
    ) => {
      const character = named
        ? (NAMED_CHARACTERS[named.toLowerCase()] ?? reference)
        : numberedCharacter(hex ? parseInt(hex, 16) : Number(decimal));
      const end = start + reference.length;
      const size = character.length;
      references.push({ start, end, at: start - shorter, size });
      shorter += reference.length - size;
      return character;
    },
  );
  return {
    text,
    written: (index) => {
      let low = 0;
      let high = references.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if ((references[middle]?.at ?? Infinity) <= index) low = middle + 1;
        else high = middle;
      }
      const last = references[low - 1];
      if (!last) return { start: index, end: index + 1 };
      if (index < last.at + last.size) return last;
      const start = last.end + index - last.at - last.size;
      return { start, end: start + 1 };
    },
  };
}

function spansOfValues(
  text: string,
  groups: readonly AgentSecretValues[],
): NamedSpan[] {
  const spans: NamedSpan[] = [];
  for (const group of groups)
    for (const [name, value] of Object.entries(group))
      for (const form of agentSecretValueForms(value))
        for (
          let start = text.indexOf(form);
          start !== -1;
          start = text.indexOf(form, start + 1)
        )
          spans.push({ name, start, end: start + form.length });
  return spans.sort((a, b) => a.start - b.start || b.end - a.end);
}

function hideShownValues(
  html: string,
  groups: readonly AgentSecretValues[],
): string {
  const { text, written } = decodeHtmlReferences(html);
  if (text === html) return html;
  let hidden = '';
  let kept = 0;
  let shown = 0;
  for (const { name, start, end } of spansOfValues(text, groups)) {
    if (end <= shown) continue;
    if (start >= shown)
      hidden += `${html.slice(kept, written(start).start)}${agentSecretRedactionPlaceholder(name)}`;
    shown = end;
    kept = written(end - 1).end;
  }
  return hidden + html.slice(kept);
}

function previewImageBudget(session: DaemonTurnToolSession): number {
  const { provider } = session;
  const noImages =
    provider === 'cursor' ||
    (provider === 'opencode' && session.supportsPreviewImages?.() !== true);
  return noImages
    ? VISUAL_PREVIEW_BUDGETS.acpImageBytes
    : VISUAL_PREVIEW_BUDGETS.claudeImageBytes;
}

export function createDaemonTurnVisualTools(
  ports: DaemonTurnVisualPorts,
  caller: CanopyToolCallerHost,
  secrets?: DaemonTurnSecrets,
): (
  session: DaemonTurnToolSession,
  others?: CanopyToolHostFamilies,
) => CanopyToolHostFamilies {
  const operations = limitedToolOperations<
    CanopyQueryDefinitionMap,
    typeof CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS
  >(STAGE_ROW, ports.dispatcher);
  const hidden = secrets && hidingHtmlSpellings(secrets);
  return (session, others) => {
    const { projectId, worktreeId, chatId } = session;
    const scope = { projectId, worktreeId };
    const running = (): DaemonToolTurn => {
      const turn = session.active() ? session.turn?.() : undefined;
      if (!turn || turn.signal.aborted)
        throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
      return turn;
    };
    const valuesToHide = (
      cwd: string,
    ): readonly AgentSecretValues[] | undefined => {
      if (!secrets) return [];
      try {
        return secrets.guard.valuesToHide({ ...scope, chatId }, cwd);
      } catch {
        return undefined;
      }
    };
    const withoutSecrets = (text: string, cwd: string): string => {
      const hide = daemonSecretHiding(hidden, { ...scope, chatId }, cwd);
      const values = valuesToHide(cwd);
      const cleaned = values && hide(hideShownValues(text, values))?.value;
      if (typeof cleaned !== 'string')
        throw interfaceRequestRefused(DAEMON_VISUAL_UNHIDDEN);
      return cleaned;
    };
    const portsOf = (
      turn: DaemonToolTurn,
      stopped: AbortSignal,
    ): CanopyToolVisualPorts => ({
      enabled: ports.enabled,
      inlineImages: async (html): Promise<CanopyToolVisualImages> => {
        const paths = await canonicalRoots(() => ports.imageRoots(scope));
        const inlined = await inlineConfinedVisualImages(html, turn.cwd, {
          unresolved: 'report',
          maxPreparedBytes: WORKER_VISUAL_LIMITS.preparedMaxBytes,
          roots: { paths },
          canonicalDataRoot: ports.canonicalDataRoot,
        });
        if (inlined.ok)
          return {
            ok: true,
            value: {
              ...inlined.value,
              html: withoutSecrets(inlined.value.html, turn.cwd),
            },
          };
        return {
          ok: false,
          reason:
            inlined.reason === 'tooManyImages' ? 'tooManyImages' : 'tooLarge',
        };
      },
      measure: async (request, signal) =>
        pageOf(
          'measure',
          await ports.render(
            { scope: {}, mode: 'measure', ...request },
            AbortSignal.any([stopped, signal]),
          ),
        ),
      preview: async (request) =>
        pageOf(
          'preview',
          await ports.render(
            { scope: {}, mode: 'preview', ...request },
            stopped,
          ),
        ),
      stage: (visual) => {
        if (stopped.aborted || running().messageId !== turn.messageId)
          throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
        return stageCanopyToolVisual(
          operations,
          caller,
          { ...scope, chatId },
          { ...visual, title: withoutSecrets(visual.title, turn.cwd) },
        );
      },
    });
    return {
      execute: (key, rawArgs, context) => {
        if (!isCanopyToolVisualKey(key))
          return others?.execute(key, rawArgs, context);
        const turn = running();
        const stopped = context?.signal
          ? AbortSignal.any([turn.signal, context.signal])
          : turn.signal;
        return executeCanopyToolVisual(key, rawArgs, portsOf(turn, stopped), {
          ...context,
          imageBudgetBytes: previewImageBudget(session),
        });
      },
    };
  };
}

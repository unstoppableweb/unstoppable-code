'use client';

import type { PortableChildRow, TranscriptBlockEntry } from '@canopy/app-core';
import { Fragment, type ReactNode } from 'react';
import {
  isDelegatedAgentCallBlock,
  persistedParts,
  type PersistedChatBlock,
  type PersistedChatMessage,
} from '@canopy/agent-transcript';
import { isPersistedToolOutputReference } from '@canopy/agent-transcript/transcript-storage';
import type { DelegationMessageAuthor } from '@canopy/protocol/delegation';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import {
  ChatPartView,
  DelegationChildRowNotice,
  repeatsCardResult,
  type DelegationChildRowDisplay,
  type DelegationChildRowEntry,
} from '@canopy/ui-app';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface ChildMessageEnvelope {
  readonly id: string;
  readonly role: PersistedChatMessage['role'];
  readonly timestamp: number;
  readonly blocks: readonly unknown[];
  readonly hidden?: unknown;
  readonly delegationAuthor?: unknown;
}

/** The portable envelope is not itself a validated persisted message. */
function isChildMessage(value: unknown): value is ChildMessageEnvelope {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    (value.role === 'user' ||
      value.role === 'assistant' ||
      value.role === 'system') &&
    typeof value.timestamp === 'number' &&
    Number.isFinite(value.timestamp) &&
    Array.isArray(value.blocks)
  );
}

function authorOf(value: unknown): DelegationMessageAuthor | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === 'user') return { kind: 'user' };
  if (
    value.kind !== 'agent' ||
    typeof value.depth !== 'number' ||
    !Number.isFinite(value.depth)
  )
    return undefined;
  return {
    kind: 'agent',
    depth: value.depth,
    ...(typeof value.delegationId === 'string'
      ? { delegationId: value.delegationId }
      : {}),
    ...(typeof value.description === 'string'
      ? { description: value.description }
      : {}),
  };
}

/** Copy only validated display fields; unknown blocks become notices, not casts. */
function childBlock(value: unknown): PersistedChatBlock | undefined {
  if (!isRecord(value)) return undefined;
  if (
    (value.type === 'text' || value.type === 'thinking') &&
    typeof value.text === 'string'
  ) {
    return { type: value.type, text: value.text };
  }
  if (
    value.type === 'tool_use' &&
    typeof value.toolUseId === 'string' &&
    typeof value.toolName === 'string' &&
    typeof value.input === 'string'
  ) {
    const display = value.display;
    return {
      type: 'tool_use',
      toolUseId: value.toolUseId,
      toolName: value.toolName,
      input: value.input,
      ...(isRecord(display) &&
      typeof display.toolName === 'string' &&
      typeof display.input === 'string'
        ? { display: { toolName: display.toolName, input: display.input } }
        : {}),
    };
  }
  if (
    value.type === 'tool_result' &&
    typeof value.toolUseId === 'string' &&
    typeof value.toolName === 'string' &&
    typeof value.output === 'string' &&
    typeof value.isError === 'boolean'
  ) {
    if (
      value.fullOutputRef !== undefined &&
      !isPersistedToolOutputReference(value.fullOutputRef)
    )
      return undefined;
    return {
      type: 'tool_result',
      toolUseId: value.toolUseId,
      toolName: value.toolName,
      output: value.output,
      isError: value.isError,
      ...(isPersistedToolOutputReference(value.fullOutputRef)
        ? { fullOutputRef: value.fullOutputRef }
        : {}),
      ...(value.outputTruncated === true ? { outputTruncated: true } : {}),
    };
  }
  if (
    value.type === 'image' &&
    typeof value.alt === 'string' &&
    (typeof value.path === 'string' || typeof value.dataUrl === 'string')
  ) {
    return {
      type: 'image',
      path: typeof value.path === 'string' ? value.path : '',
      alt: value.alt,
      ...(typeof value.dataUrl === 'string' ? { dataUrl: value.dataUrl } : {}),
    };
  }
  if (isDelegatedAgentCallBlock(value)) return value;
  return undefined;
}

interface PreparedPart {
  part: RemoteControlChatPart;
  matched?: boolean;
}
interface PreparedRow {
  readonly entry: DelegationChildRowEntry;
  readonly message?: PersistedChatMessage;
  readonly parts: PreparedPart[];
  readonly omitted: boolean;
}

function prepareRow(entry: DelegationChildRowEntry): PreparedRow {
  const raw = entry.row.row;
  if (
    !isChildMessage(raw) ||
    raw.id !== entry.row.id ||
    raw.role !== entry.row.role ||
    raw.timestamp !== entry.row.timestamp
  ) {
    return { entry, parts: [], omitted: true };
  }
  const author = authorOf(raw.delegationAuthor);
  let omitted = false;
  // Keep a placeholder for unsupported blocks so conversion retains raw ordinals.
  const blocks: PersistedChatBlock[] = raw.blocks.map((block) => {
    const parsed = childBlock(block);
    if (parsed) return parsed;
    omitted = true;
    return { type: 'text', text: '' };
  });
  const message: PersistedChatMessage = {
    id: raw.id,
    role: raw.role,
    timestamp: raw.timestamp,
    blocks,
    ...(author ? { delegationAuthor: author } : {}),
  };
  // One page is already byte-bounded. Do not reapply the small seed limits.
  const parts =
    raw.hidden === true
      ? []
      : persistedParts(message, undefined, {
          includeText: true,
          unfoldToolResults: true,
          textMaxChars: 1_048_576,
          partTextMaxChars: 1_048_576,
          objectMaxDepth: 64,
          objectMaxKeys: 1_048_576,
          arrayMaxItems: 1_048_576,
          includeLocalImageSources: true,
        }).filter(
          (part) =>
            !(
              part.kind === 'text' &&
              isRecord(part.data) &&
              part.data.text === ''
            ),
        );
  return { entry, message, omitted, parts: parts.map((part) => ({ part })) };
}

/** Adapts one chronological visible window, never searching outside it for calls. */
export function renderRemoteControlDelegationChildRows(
  entries: readonly DelegationChildRowEntry[],
  display?: DelegationChildRowDisplay,
): ReactNode {
  const rows = entries.map(prepareRow);
  const unmatched = new Map<string, PreparedPart[]>();
  for (const row of rows) {
    for (const prepared of row.parts) {
      const part = prepared.part;
      if (!isRecord(part.data) || typeof part.data.toolUseId !== 'string')
        continue;
      const id = part.data.toolUseId;
      if (part.kind === 'tool_use') {
        const calls = unmatched.get(id) ?? [];
        calls.push(prepared);
        unmatched.set(id, calls);
      } else if (part.kind === 'tool_result') {
        const call = unmatched.get(id)?.pop();
        if (!call || !isRecord(call.part.data)) continue;
        call.part = {
          ...call.part,
          data: {
            ...call.part.data,
            result: {
              ...part.data,
              ...(part.outputLocator
                ? { outputLocator: part.outputLocator }
                : {}),
            },
          },
        };
        prepared.matched = true;
      }
    }
  }
  return rows.map(({ entry, message, parts, omitted }) => {
    const visible = parts.filter(
      ({ part, matched }) =>
        !matched &&
        !(
          part.kind === 'text' &&
          isRecord(part.data) &&
          typeof part.data.text === 'string' &&
          repeatsCardResult(part.data.text, display)
        ),
    );
    const author = message?.delegationAuthor;
    // As on desktop, only a row with a delegation author names who wrote it.
    const label = author?.kind === 'user' ? 'You' : author?.description;
    return (
      <Fragment key={entry.key}>
        {visible.length > 0 && label && (
          <p className="px-2.5 py-1 text-xs fg-secondary">
            <span
              className={
                author?.kind === 'agent' && author.description
                  ? REPLAY_BLOCK_CLASS
                  : undefined
              }
            >
              {label}
            </span>
          </p>
        )}
        {visible.map(({ part }, index) => (
          <ChatPartView key={index} part={part} live={false} />
        ))}
        {omitted && <DelegationChildRowNotice />}
      </Fragment>
    );
  });
}

/** Reuse the host's validated persisted-part renderer without creating locators. */
export function renderRemoteControlDelegationChildBlock(
  entry: TranscriptBlockEntry,
  row: PortableChildRow,
): ReactNode {
  if (entry.kind === 'notice') return <DelegationChildRowNotice />;
  const block = childBlock(entry.block);
  if (!block) return <DelegationChildRowNotice />;
  const parts = persistedParts(
    { id: row.id, role: row.role, timestamp: row.timestamp, blocks: [block] },
    undefined,
    {
      includeText: true,
      unfoldToolResults: true,
      textMaxChars: 1_048_576,
      partTextMaxChars: 1_048_576,
      objectMaxDepth: 64,
      objectMaxKeys: 1_048_576,
      arrayMaxItems: 1_048_576,
      includeLocalImageSources: true,
      outputLocators: false,
    },
  );
  return (
    <div className={REPLAY_BLOCK_CLASS}>
      {parts.map((part, index) => (
        <ChatPartView
          key={`${entry.ordinal}:${index}`}
          part={part}
          live={false}
        />
      ))}
    </div>
  );
}

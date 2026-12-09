'use client';

import type { JSX } from 'react';
import type {
  BotContentFinding,
  SharedBotScreenedPart,
} from '@canopy/protocol/bots';
import { ChoiceField, CodeBlock } from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SHARE_COPY } from '../bots-copy';

export interface BotShareExclusionRow {
  readonly kind: 'plugin' | 'routine';
  readonly label: string;
  readonly reason: keyof typeof BOT_SHARE_COPY.exclusionReason;
}

export interface BotShareIncludedListProps {
  readonly instructions: string;
  readonly pluginCount: number;
  readonly includePlugins: boolean;
  readonly onIncludePluginsChange: (next: boolean) => void;
  readonly excluded: readonly BotShareExclusionRow[];
  readonly blocked: readonly BotContentFinding[];
  readonly warnings: readonly BotContentFinding[];
  readonly disabled?: boolean;
}

const PREVIEW_LINES = 8;

/** Instructions lines with a finding, by kind; secrets win over warnings. */
function instructionFindings(
  findings: readonly BotContentFinding[],
): Map<number, BotContentFinding['kind']> {
  const lines = new Map<number, BotContentFinding['kind']>();
  for (const finding of findings) {
    if (finding.part !== 'instructions') continue;
    if (lines.get(finding.line) !== 'secret')
      lines.set(finding.line, finding.kind);
  }
  return lines;
}

/** The field a finding outside the instructions is in, as the person reads it. */
function fieldLabel(
  part: Exclude<SharedBotScreenedPart, 'instructions'>,
): string {
  return typeof part === 'string'
    ? BOT_SHARE_COPY.field[part]
    : BOT_SHARE_COPY.field.routine(part.routine);
}

/**
 * What a shared Bot carries (CAN-9525): its instructions (always, with any
 * line the share check flagged), its plugins (optional) and, later, its
 * routines, then what stays behind and why.
 */
export function BotShareIncludedList({
  instructions,
  pluginCount,
  includePlugins,
  onIncludePluginsChange,
  excluded,
  blocked,
  warnings,
  disabled = false,
}: BotShareIncludedListProps): JSX.Element {
  const flagged = instructionFindings([...blocked, ...warnings]);
  const lines = instructions.split(/\r\n|\r|\n/);
  // Always show the flagged lines, even past the preview's first lines.
  const shown = lines
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ line }) => line <= PREVIEW_LINES || flagged.has(line));
  // Rule F: every warning shows. Instructions lines are highlighted and
  // named by line; other fields are named by field.
  const warningLines = warnings.filter(
    (finding) => finding.part === 'instructions',
  );
  const fieldWarnings = warnings.flatMap((finding) =>
    finding.part === 'instructions' || finding.kind === 'secret'
      ? []
      : [BOT_SHARE_COPY.fieldWarning[finding.kind](fieldLabel(finding.part))],
  );
  return (
    <div
      className="flex flex-col gap-3 text-s"
      data-testid="bot-share-included"
    >
      <div className="flex flex-col gap-1">
        <span className="fg-primary">{BOT_SHARE_COPY.instructions}</span>
        {instructions.trim().length === 0 ? (
          <span className="text-xs fg-tertiary">
            {BOT_SHARE_COPY.instructionsEmpty}
          </span>
        ) : (
          // Bot content, which may hold a flagged secret: never recorded.
          <div className={REPLAY_BLOCK_CLASS}>
            <CodeBlock
              variant="tint"
              size="xs"
              font="sans"
              className="max-h-40"
              data-testid="bot-share-instructions-preview"
            >
              {shown.map(({ text, line }) => {
                const kind = flagged.get(line);
                return (
                  <div
                    key={line}
                    data-line={line}
                    {...(kind === undefined ? {} : { 'data-finding': kind })}
                    // The line a finding names stands out; the dialog's own
                    // feedback says why (a secret blocks Share).
                    className={
                      kind === undefined ? undefined : 'font-medium fg-warning'
                    }
                  >
                    {text.length === 0 ? ' ' : text}
                  </div>
                );
              })}
            </CodeBlock>
          </div>
        )}
        {warningLines.map((finding) =>
          finding.kind === 'secret' ? null : (
            <span
              key={`${finding.kind}-${String(finding.line)}`}
              className="text-xs fg-warning"
              data-testid="bot-share-warning"
            >
              {BOT_SHARE_COPY.warning[finding.kind](finding.line)}
            </span>
          ),
        )}
        {[...new Set(fieldWarnings)].map((message) => (
          <span
            key={message}
            className="text-xs fg-warning"
            data-testid="bot-share-warning"
          >
            {message}
          </span>
        ))}
      </div>
      <ChoiceField
        checked={includePlugins}
        disabled={disabled}
        onChange={(event): void =>
          onIncludePluginsChange(event.currentTarget.checked)
        }
        data-testid="bot-share-include-plugins"
        label={BOT_SHARE_COPY.plugins}
        description={BOT_SHARE_COPY.pluginCount(pluginCount)}
      />
      {/* CAN-9528 shares routines; remove this row's lock there. */}
      <ChoiceField
        checked={false}
        disabled
        data-testid="bot-share-include-routines"
        label={BOT_SHARE_COPY.routines}
        description={BOT_SHARE_COPY.comingSoon}
      />
      {excluded.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="bot-share-excluded">
          <span className="text-xs fg-tertiary">
            {BOT_SHARE_COPY.notIncluded}
          </span>
          <ul className="flex flex-col gap-0.5">
            {excluded.map((row) => (
              <li
                key={`${row.kind}-${row.label}-${row.reason}`}
                className="flex min-w-0 items-baseline gap-2 fg-tertiary"
              >
                {/* Local skill, plugin and server names: masked in session
                    replay; the reason stays readable. */}
                <span className={`truncate ${REPLAY_MASK_CLASS}`}>
                  {row.label}
                </span>
                <span className="text-xs">
                  {BOT_SHARE_COPY.exclusionReason[row.reason]}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

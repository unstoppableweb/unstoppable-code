'use client';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import {
  BOT_AVATAR_DESCRIPTION_MAX,
  BOT_AVATAR_DESCRIPTION_TOO_LONG,
  BOT_AVATAR_GENERATE_ERRORS,
  type BotAvatarGenerateResponse,
} from '@canopy/protocol/bot-avatar-generation';
import { botImageSource, type BotImageGlyph } from '@canopy/protocol/bot-glyph';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Button } from '../../primitives/Button';
import { FieldError, TextInput } from '../../primitives/Field';
import { Notice } from '../../primitives/Notice';
import { rasterizeAvatarSvg, sanitizeAvatarSvg } from './bot-avatar-svg';

/**
 * The host's avatar generation (CAN-9946): the model's SVG for a
 * description, or why there is none. Aborting `signal` cancels it.
 */
export type BotAvatarGenerator = (
  description: string,
  signal: AbortSignal,
) => Promise<BotAvatarGenerateResponse>;

export interface BotAvatarGenerateProps {
  readonly generate: BotAvatarGenerator;
  readonly onUse: (glyph: BotImageGlyph) => void;
  readonly disabled?: boolean;
}

interface Attempt {
  readonly id: number;
  readonly controller: AbortController;
}

/**
 * The picker's Generate tab: describe, Generate, then Use or Try again. Only
 * the current attempt's result shows; switching tabs or closing the picker
 * cancels it. Errors are fixed copy that never repeats the description.
 */
export function BotAvatarGenerate({
  generate,
  onUse,
  disabled = false,
}: BotAvatarGenerateProps): JSX.Element {
  const id = useId();
  const [description, setDescription] = useState('');
  const [running, setRunning] = useState(false);
  const [preview, setPreview] = useState<BotImageGlyph | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef<Attempt | null>(null);
  const countRef = useRef(0);
  const trimmed = description.trim();
  const tooLong = trimmed.length > BOT_AVATAR_DESCRIPTION_MAX;

  useEffect(
    () => (): void => {
      attemptRef.current?.controller.abort();
      attemptRef.current = null;
    },
    [],
  );

  const current = (attempt: Attempt): boolean =>
    attemptRef.current?.id === attempt.id;

  const start = async (): Promise<void> => {
    if (disabled || trimmed.length === 0 || tooLong) return;
    attemptRef.current?.controller.abort();
    countRef.current += 1;
    const attempt: Attempt = {
      id: countRef.current,
      controller: new AbortController(),
    };
    attemptRef.current = attempt;
    setRunning(true);
    setError(null);
    let result: BotAvatarGenerateResponse;
    try {
      result = await generate(trimmed, attempt.controller.signal);
    } catch {
      result = { ok: false, reason: 'failed' };
    }
    let glyph: BotImageGlyph | null = null;
    if (result.ok && current(attempt)) {
      const svg = sanitizeAvatarSvg(result.svg);
      glyph = svg === null ? null : await rasterizeAvatarSvg(svg);
    }
    if (!current(attempt)) return;
    attemptRef.current = null;
    setRunning(false);
    if (glyph !== null) setPreview(glyph);
    else if (result.ok) setError(BOT_AVATAR_GENERATE_ERRORS.no_image);
    else if (result.reason !== 'cancelled')
      setError(BOT_AVATAR_GENERATE_ERRORS[result.reason]);
  };

  const cancel = (): void => {
    attemptRef.current?.controller.abort();
    attemptRef.current = null;
    setRunning(false);
  };

  const hintId = `${id}-hint`;
  const source = preview === null ? null : botImageSource(preview);
  return (
    <div className="flex flex-col gap-4 px-4 py-4">
      <div className="flex flex-col gap-1">
        <TextInput
          value={description}
          aria-label="Describe the avatar"
          placeholder="Describe the avatar"
          aria-invalid={tooLong}
          aria-describedby={tooLong ? hintId : undefined}
          disabled={disabled}
          onChange={(event): void => setDescription(event.target.value)}
          onKeyDown={(event): void => {
            if (
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              !running
            ) {
              event.preventDefault();
              void start();
            }
          }}
        />
        {tooLong ? (
          <FieldError id={hintId}>{BOT_AVATAR_DESCRIPTION_TOO_LONG}</FieldError>
        ) : null}
      </div>
      <div className="flex justify-center">
        {/* While running, the Generate button carries the loading state. */}
        <div
          className="size-32 overflow-hidden rounded-full bg-muted"
          data-testid="bot-avatar-generate-preview"
        >
          {source !== null && !running ? (
            <img
              src={source}
              alt=""
              draggable={false}
              className={`h-full w-full object-cover ${REPLAY_BLOCK_CLASS}`}
            />
          ) : null}
        </div>
      </div>
      {error !== null ? (
        <Notice intent="attention" announcement="assertive">
          {error}
        </Notice>
      ) : null}
      {running ? (
        <div className="flex gap-2">
          <Button variant="secondary" onClick={cancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            className="flex-1"
            loading
            loadingLabel="Generating"
          >
            Generate
          </Button>
        </div>
      ) : preview !== null ? (
        <div className="flex gap-2">
          <Button
            variant="secondary"
            className="flex-1"
            disabled={disabled || trimmed.length === 0 || tooLong}
            onClick={(): void => void start()}
          >
            Try again
          </Button>
          <Button
            variant="primary"
            className="flex-1"
            disabled={disabled}
            onClick={(): void => onUse(preview)}
          >
            Use
          </Button>
        </div>
      ) : (
        <Button
          variant="primary"
          className="w-full"
          disabled={disabled || trimmed.length === 0 || tooLong}
          onClick={(): void => void start()}
        >
          Generate
        </Button>
      )}
    </div>
  );
}

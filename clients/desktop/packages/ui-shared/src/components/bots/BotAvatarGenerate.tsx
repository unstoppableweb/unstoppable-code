'use client';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type JSX,
  type KeyboardEvent,
} from 'react';
import {
  BOT_AVATAR_DESCRIPTION_MAX,
  BOT_AVATAR_DESCRIPTION_TOO_LONG,
  BOT_AVATAR_GENERATE_ERRORS,
  type BotAvatarGenerateResponse,
} from '@canopy/protocol/bot-avatar-generation';
import { botImageSource, type BotImageGlyph } from '@canopy/protocol/bot-glyph';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Button } from '../../primitives/Button';
import { FieldError, TextArea, TextInput } from '../../primitives/Field';
import { FormField } from '../../primitives/FormField';
import { Notice } from '../../primitives/Notice';
import {
  colorAvatarBackground,
  rasterizeAvatarSvg,
  sanitizeAvatarSvg,
} from './bot-avatar-svg';

export type BotAvatarGenerator = (
  description: string,
  signal: AbortSignal,
) => Promise<BotAvatarGenerateResponse>;

export interface BotAvatarGenerateProps {
  readonly generate: BotAvatarGenerator;
  readonly onUse: (glyph: BotImageGlyph) => void;
  readonly previewControl?: {
    readonly value: BotImageGlyph | null;
    readonly background: string | undefined;
    readonly onChange: (glyph: BotImageGlyph) => void;
  };
  readonly disabled?: boolean;
}

export function BotAvatarGenerate({
  generate,
  onUse,
  previewControl,
  disabled = false,
}: BotAvatarGenerateProps): JSX.Element {
  const id = useId();
  const [description, setDescription] = useState('');
  const [running, setRunning] = useState(false);
  const [localPreview, setLocalPreview] = useState<BotImageGlyph | null>(null);
  const preview = previewControl ? previewControl.value : localPreview;
  const setPreview = previewControl?.onChange ?? setLocalPreview;
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef<AbortController | null>(null);
  const trimmed = description.trim();
  const tooLong = trimmed.length > BOT_AVATAR_DESCRIPTION_MAX;

  useEffect(
    () => (): void => {
      attemptRef.current?.abort();
      attemptRef.current = null;
    },
    [],
  );

  const beginAttempt = (): AbortSignal => {
    attemptRef.current?.abort();
    attemptRef.current = new AbortController();
    return attemptRef.current.signal;
  };

  const start = async (): Promise<void> => {
    if (disabled || trimmed.length === 0 || tooLong) return;
    const signal = beginAttempt();
    setRunning(true);
    setError(null);
    let result: BotAvatarGenerateResponse;
    try {
      result = await generate(trimmed, signal);
    } catch {
      result = { ok: false, reason: 'failed' };
    }
    let glyph: BotImageGlyph | null = null;
    if (result.ok && !signal.aborted) {
      const svg = sanitizeAvatarSvg(
        result.svg,
        previewControl ? 'transparent' : 'keep',
      );
      glyph =
        svg === null
          ? null
          : await rasterizeAvatarSvg(
              svg,
              previewControl ? 'foreground' : 'bitmap',
            );
    }
    if (signal.aborted) return;
    attemptRef.current = null;
    setRunning(false);
    if (glyph !== null) setPreview(glyph);
    else if (result.ok) setError(BOT_AVATAR_GENERATE_ERRORS.no_image);
    else if (result.reason !== 'cancelled')
      setError(BOT_AVATAR_GENERATE_ERRORS[result.reason]);
  };

  const cancel = (): void => {
    attemptRef.current?.abort();
    attemptRef.current = null;
    setRunning(false);
  };

  const usePreview = async (glyph: BotImageGlyph): Promise<void> => {
    if (!previewControl) {
      onUse(glyph);
      return;
    }
    if (!previewControl.background || attemptRef.current) return;
    const signal = beginAttempt();
    const colored = await colorAvatarBackground(
      glyph,
      previewControl.background,
    );
    if (signal.aborted) return;
    attemptRef.current = null;
    if (colored) onUse(colored);
    else setError(BOT_AVATAR_GENERATE_ERRORS.no_image);
  };

  const hintId = `${id}-hint`;
  const source = localPreview === null ? null : botImageSource(localPreview);
  const field = {
    value: description,
    disabled,
    'aria-invalid': tooLong,
    'aria-describedby': tooLong ? hintId : undefined,
    onChange: (
      event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
    ): void => setDescription(event.target.value),
    onKeyDown: (event: KeyboardEvent): void => {
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing &&
        !running
      ) {
        event.preventDefault();
        void start();
      }
    },
  };
  return (
    <div className="flex flex-col gap-4 px-4 py-4">
      <div className="flex flex-col gap-1">
        {previewControl ? (
          <FormField label="Describe the avatar">
            {(control) => (
              <TextArea
                {...field}
                id={control.id}
                autoFocus
                rows={3}
                placeholder="A conductor with wild white hair and a baton"
              />
            )}
          </FormField>
        ) : (
          <TextInput
            {...field}
            aria-label="Describe the avatar"
            placeholder="Describe the avatar"
          />
        )}
        {tooLong ? (
          <FieldError id={hintId}>{BOT_AVATAR_DESCRIPTION_TOO_LONG}</FieldError>
        ) : null}
      </div>
      {!previewControl && (
        <div className="flex justify-center">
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
      )}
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
            disabled={
              disabled ||
              (previewControl !== undefined && !previewControl.background)
            }
            onClick={(): void => void usePreview(preview)}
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

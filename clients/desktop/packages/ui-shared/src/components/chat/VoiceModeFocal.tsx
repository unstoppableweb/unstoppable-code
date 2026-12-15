'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { BotGlyph } from '../bots/BotGlyph';
import { MicOffIcon, VoiceModeIcon } from '../../icons/AppIcons';
import { useReducedMotion } from '../../lib/reduced-motion';
import type { VoiceModeRowPhase } from './voice-mode-turn-line';

/**
 * Who voice mode talks to, as its view and bar draw it: the chat's Bot
 * glyph, or the product mark (Home, a chat without a Bot, an unknown Bot).
 * The host draws the product mark, since only it knows the active brand;
 * without one the voice mode glyph stands in.
 */
export type VoiceModeIdentity =
  | { readonly kind: 'bot'; readonly glyph: BotGlyphValue }
  | {
      readonly kind: 'product';
      readonly renderMark?: (size: number) => ReactNode;
    };

/** The identity at the bar's 32px or the focal's 64px. */
export function VoiceModeIdentityGlyph({
  identity,
  size,
}: {
  readonly identity: VoiceModeIdentity;
  readonly size: 'bar' | 'focal';
}): JSX.Element {
  if (identity.kind === 'bot') {
    return (
      <BotGlyph value={identity.glyph} size={size === 'bar' ? 'md' : 'xl'} />
    );
  }
  const mark = identity.renderMark?.(size === 'bar' ? 20 : 40);
  return (
    <span
      aria-hidden
      className={`inline-flex shrink-0 items-center justify-center fg-primary ${
        size === 'bar' ? 'h-8 w-8' : 'h-16 w-16'
      }`}
    >
      {mark ?? <VoiceModeIcon size={size === 'bar' ? 'xl' : '2xl'} />}
    </span>
  );
}

export interface VoiceModeFocalProps {
  readonly phase: VoiceModeRowPhase;
  /** Download progress while `preparing`; null before the first. */
  readonly percent: number | null;
  /** The microphone's level now, from 0 to 1. */
  readonly readLevel: () => number;
  /** The voice agent's playback level now, from 0 to 1. */
  readonly readOutputLevel: () => number;
  /** Work the person handed to the chat's agent is still running. */
  readonly handoffWorking: boolean;
  readonly identity: VoiceModeIdentity;
}

/** How far the ring swells at full voice. */
const RING_SWELL = 0.22;
/** How long one slow breath lasts while the agent thinks, in ms. */
const BREATH_MS = 2_400;
const PROGRESS_SIZE = 160;
const PROGRESS_STROKE = 3;

/** Whether the page is showing, followed live. */
function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || !document.hidden,
  );
  useEffect(() => {
    const update = (): void => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return (): void => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

/** Whether `node` is on screen; true where IntersectionObserver is missing. */
function useOnScreen(node: HTMLElement | null): boolean {
  const [onScreen, setOnScreen] = useState(true);
  useEffect(() => {
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setOnScreen(entry.isIntersecting);
    });
    observer.observe(node);
    return (): void => observer.disconnect();
  }, [node]);
  return onScreen;
}

/**
 * Voice mode's focal point (CAN-8468): the chat's identity inside a ring
 * that says who is talking. The ring swells with the microphone while the
 * person talks and with the agent's voice while it speaks, breathes slowly
 * and turns dashed while the agent thinks or works on a handoff, becomes a
 * progress ring while the voices download, and rests with a mic-off badge
 * while muted. Only `transform` and `opacity` change, written straight to
 * the ring each frame, so it never re-renders or re-lays out the view. No
 * frame loop runs while muted, offscreen, with the page hidden, or under
 * reduced motion; the dashed and muted styles still show the state.
 *
 * The ring stays in this one file, so the design-review fallback (an
 * enlarged waveform, no ring) is a swap here alone.
 */
export function VoiceModeFocal({
  phase,
  percent,
  readLevel,
  readOutputLevel,
  handoffWorking,
  identity,
}: VoiceModeFocalProps): JSX.Element {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const ring = useRef<HTMLSpanElement | null>(null);
  const reducedMotion = useReducedMotion();
  const visible = useDocumentVisible();
  const onScreen = useOnScreen(node);
  const muted = phase === 'muted';
  const preparing = phase === 'preparing';
  const thinking =
    phase === 'thinking' || (phase === 'listening' && handoffWorking);
  const live =
    phase === 'listening' || phase === 'speaking' || phase === 'thinking';
  const animate = live && !reducedMotion && visible && onScreen;

  useEffect(() => {
    const target = ring.current;
    if (!target) return undefined;
    if (!animate) {
      target.style.transform = '';
      target.style.opacity = '';
      return undefined;
    }
    let level = 0;
    let frame = 0;
    const draw = (now: number): void => {
      const heard =
        phase === 'speaking'
          ? readOutputLevel()
          : phase === 'listening' && !handoffWorking
            ? readLevel()
            : // A slow breath while the agent thinks or works.
              0.3 * (0.5 + 0.5 * Math.sin((now / BREATH_MS) * Math.PI * 2));
      const clamped = Math.min(1, Math.max(0, heard));
      // Rise quickly with the voice and settle slowly, as a meter does.
      level += (clamped - level) * (clamped > level ? 0.3 : 0.06);
      target.style.transform = `scale(${1 + level * RING_SWELL})`;
      target.style.opacity = String(0.55 + 0.45 * level);
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return (): void => window.cancelAnimationFrame(frame);
  }, [animate, phase, handoffWorking, readLevel, readOutputLevel]);

  const radius = (PROGRESS_SIZE - PROGRESS_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  const progress = Math.min(100, Math.max(0, percent ?? 0));
  return (
    <div
      ref={setNode}
      data-testid="voice-mode-focal"
      data-phase={phase}
      data-animating={animate ? '' : undefined}
      className="relative flex h-40 w-40 shrink-0 items-center justify-center"
    >
      {preparing ? (
        <svg
          aria-hidden
          width={PROGRESS_SIZE}
          height={PROGRESS_SIZE}
          viewBox={`0 0 ${PROGRESS_SIZE} ${PROGRESS_SIZE}`}
          className="absolute inset-0 fg-accent"
          data-testid="voice-mode-focal-progress"
        >
          <circle
            cx={PROGRESS_SIZE / 2}
            cy={PROGRESS_SIZE / 2}
            r={radius}
            fill="none"
            // The track is the arc's ink, faint, as one color at two
            // strengths (see `ProgressRing`).
            stroke="currentColor"
            strokeOpacity={0.2}
            strokeWidth={PROGRESS_STROKE}
          />
          <circle
            cx={PROGRESS_SIZE / 2}
            cy={PROGRESS_SIZE / 2}
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth={PROGRESS_STROKE}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference - (progress / 100) * circumference}
            transform={`rotate(-90 ${PROGRESS_SIZE / 2} ${PROGRESS_SIZE / 2})`}
            className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
          />
        </svg>
      ) : (
        <span
          ref={ring}
          aria-hidden
          data-testid="voice-mode-focal-ring"
          className={`absolute inset-2 rounded-full border-2 will-change-[transform,opacity] ${
            thinking
              ? 'border-dashed border-line-secondary'
              : muted || phase === 'starting'
                ? 'border-line-secondary'
                : 'border-line-accent bg-accent-subtle'
          }`}
        />
      )}
      <span className="relative">
        <VoiceModeIdentityGlyph identity={identity} size="focal" />
      </span>
      {muted ? (
        <span
          aria-hidden
          data-testid="voice-mode-focal-muted"
          className="absolute right-6 bottom-6 flex h-8 w-8 items-center justify-center rounded-full bg-destructive-subtle fg-destructive-strong"
        >
          <MicOffIcon size="md" />
        </span>
      ) : null}
    </div>
  );
}

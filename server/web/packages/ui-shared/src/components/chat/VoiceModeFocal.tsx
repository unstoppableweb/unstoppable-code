'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { BotGlyph } from '../bots/BotGlyph';
import { MicOffIcon, VoiceModeIcon } from '../../icons/AppIcons';
import { useReducedMotion } from '../../lib/reduced-motion';
import type { VoiceModeRowPhase } from './voice-mode-turn-line';

interface VoiceModeProductIdentity {
  readonly kind: 'product';
  readonly renderMark?: (size: number) => ReactNode;
}

export type VoiceModeIdentity =
  | {
      readonly kind: 'bot';
      readonly glyph: BotGlyphValue;
      readonly botId?: string;
      readonly unset?: VoiceModeProductIdentity;
    }
  | VoiceModeProductIdentity;

export function VoiceModeIdentityGlyph({
  identity,
  size,
}: {
  readonly identity: VoiceModeIdentity;
  readonly size: 'bar' | 'focal';
}): JSX.Element {
  if (identity.kind === 'bot') {
    return (
      <BotGlyph
        key={identity.glyph.kind}
        value={identity.glyph}
        size={size === 'bar' ? 'md' : 'xl'}
        {...(identity.botId === undefined || identity.unset
          ? {}
          : { botId: identity.botId })}
        fallback={
          identity.unset && (
            <VoiceModeIdentityGlyph identity={identity.unset} size={size} />
          )
        }
      />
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
  readonly percent: number | null;
  readonly readLevel: () => number;
  readonly readOutputLevel: () => number;
  readonly handoffWorking: boolean;
  readonly identity: VoiceModeIdentity;
}

const RING_SWELL = 0.22;
const BREATH_MS = 2_400;
const PROGRESS_SIZE = 160;
const PROGRESS_STROKE = 3;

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
            : 0.3 * (0.5 + 0.5 * Math.sin((now / BREATH_MS) * Math.PI * 2));
      const clamped = Math.min(1, Math.max(0, heard));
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

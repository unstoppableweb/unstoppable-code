'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export const STREAMING_SOURCE_QUIET_MS = 1500;

export const STREAMING_WORD_FADE_MS = 180;

const STEADY_LAG_SECONDS = 0.28;
const MAX_CHARACTERS_PER_SECOND = 1400;
const MAX_CATCH_UP_SECONDS = 0.9;
const MIN_CHARACTERS_PER_SECOND = 45;
const PARTIAL_WORD_HOLD_MS = 450;
const BEAT_MS = 32;
const MAX_SNAPPED_WORD_LENGTH = 32;

const WORD_BREAK = /[\s\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function isBoundary(character: string | undefined): boolean {
  return character === undefined || WORD_BREAK.test(character);
}

function snapToWordEnd(text: string, index: number): number {
  if (index <= 0 || index >= text.length || isBoundary(text[index])) {
    return index;
  }
  let end = index;
  while (end < text.length && !isBoundary(text[end])) end += 1;
  return end - index <= MAX_SNAPPED_WORD_LENGTH ? end : index;
}

function lastWordBoundary(text: string): number {
  let index = text.length - 1;
  while (index >= 0 && !isBoundary(text[index])) index -= 1;
  return text.length - (index + 1) > MAX_SNAPPED_WORD_LENGTH
    ? text.length
    : index + 1;
}

export function useSmoothStreamingText(
  text: string,
  streaming: boolean,
  pacing: boolean,
  alreadyShown = false,
): string {
  const [shown, setShown] = useState(alreadyShown ? text.length : 0);
  const state = useRef({
    revealed: alreadyShown ? text.length : 0,
    text,
    streaming,
    lastChangeAt: 0,
    deadline: 0,
    unpaced: false,
    frame: 0,
    lastBeatAt: 0,
  });

  useLayoutEffect(() => {
    const current = state.current;
    if (!pacing) {
      current.revealed = text.length;
      current.text = text;
      current.unpaced = true;
      return;
    }
    const now = performance.now();
    if (current.unpaced) {
      current.unpaced = false;
      setShown(current.revealed);
    }
    if (text !== current.text || current.lastChangeAt === 0) {
      if (!text.startsWith(current.text.slice(0, current.revealed))) {
        let common = 0;
        const limit = Math.min(current.revealed, text.length);
        while (common < limit && text[common] === current.text[common]) {
          common += 1;
        }
        current.revealed = common;
        setShown(common);
      }
      current.text = text;
      current.lastChangeAt = now;
      current.deadline = now + MAX_CATCH_UP_SECONDS * 1000;
    }
    current.streaming = streaming;
  }, [pacing, text, streaming]);

  useEffect(() => {
    const current = state.current;
    if (!pacing || current.revealed >= text.length) return;
    const tick = (now: number): void => {
      if (current.lastBeatAt !== 0 && now - current.lastBeatAt < BEAT_MS) {
        current.frame = window.requestAnimationFrame(tick);
        return;
      }
      const elapsed =
        current.lastBeatAt === 0
          ? BEAT_MS / 1000
          : Math.min(0.1, (now - current.lastBeatAt) / 1000);
      current.lastBeatAt = now;
      const target = current.text;
      const holdPartialWord =
        current.streaming && now - current.lastChangeAt < PARTIAL_WORD_HOLD_MS;
      const limit = holdPartialWord ? lastWordBoundary(target) : target.length;
      const backlog = limit - current.revealed;
      if (backlog <= 0) {
        current.lastBeatAt = 0;
        current.frame =
          current.revealed < target.length
            ? window.requestAnimationFrame(tick)
            : 0;
        return;
      }
      const secondsLeft = Math.max(BEAT_MS, current.deadline - now) / 1000;
      const perSecond = Math.max(
        MIN_CHARACTERS_PER_SECOND,
        Math.min(MAX_CHARACTERS_PER_SECOND, backlog / STEADY_LAG_SECONDS),
        backlog / secondsLeft,
      );
      const next =
        now + BEAT_MS >= current.deadline
          ? limit
          : Math.min(
              limit,
              snapToWordEnd(
                target,
                Math.ceil(current.revealed + perSecond * elapsed),
              ),
            );
      if (next !== current.revealed) {
        current.revealed = next;
        setShown(next);
      }
      current.frame =
        current.revealed < target.length
          ? window.requestAnimationFrame(tick)
          : 0;
      if (current.frame === 0) current.lastBeatAt = 0;
    };
    current.frame = window.requestAnimationFrame(tick);
    return (): void => {
      window.cancelAnimationFrame(current.frame);
      current.frame = 0;
    };
  }, [pacing, text, streaming]);

  if (!pacing) return text;
  return text.slice(0, Math.min(shown, text.length));
}

interface RevealStretch {
  readonly start: number;
  readonly end: number;
  readonly at: number;
}

export class StreamingWordFade {
  private stretches: RevealStretch[] = [];
  private settledEnd = 0;
  private cursor = 0;
  private renderAt = 0;

  constructor(private firstCommitSettled = false) {}

  beginRender(now: number): void {
    this.cursor = 0;
    this.renderAt = now;
    const settledBefore = now - STREAMING_WORD_FADE_MS;
    let oldest = this.stretches[0];
    while (oldest !== undefined && oldest.at <= settledBefore) {
      this.settledEnd = Math.max(this.settledEnd, oldest.end);
      this.stretches.shift();
      oldest = this.stretches[0];
    }
  }

  commit(): void {
    if (this.firstCommitSettled) {
      this.firstCommitSettled = false;
      this.settledEnd = this.cursor;
      return;
    }
    const start = this.stretches.at(-1)?.end ?? this.settledEnd;
    if (this.cursor > start) {
      this.stretches.push({ start, end: this.cursor, at: this.renderAt });
    }
  }

  get fading(): boolean {
    return this.stretches.length > 0;
  }

  renderText(text: string): ReactNode {
    const start = this.cursor;
    const end = start + text.length;
    this.cursor = end;
    if (this.firstCommitSettled || end <= this.settledEnd) return text;
    const parts: ReactNode[] = [];
    let offset = Math.max(start, this.settledEnd);
    if (offset > start) parts.push(text.slice(0, offset - start));
    for (const stretch of this.stretches) {
      if (stretch.end <= offset) continue;
      if (offset >= end) break;
      const sliceEnd = Math.min(end, stretch.end);
      parts.push(this.span(text, start, offset, sliceEnd));
      offset = sliceEnd;
    }
    if (offset < end) parts.push(this.span(text, start, offset, end));
    return parts;
  }

  private span(
    text: string,
    nodeStart: number,
    from: number,
    to: number,
  ): ReactNode {
    return (
      <span key={from} className="stream-word-fade">
        {text.slice(from - nodeStart, to - nodeStart)}
      </span>
    );
  }
}

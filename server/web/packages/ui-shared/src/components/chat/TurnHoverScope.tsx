'use client';

import type { JSX, ReactNode } from 'react';

const TURN_HOVER_SCOPE_SELECTOR = '[data-chat-turn-hover-scope]';
const TURN_SELECTOR = '[data-chat-turn-group]';

type TurnHoverSource = 'pointer' | 'prompt' | 'focus';

const hoveredTurns = new WeakMap<Element, Set<TurnHoverSource>>();

function applyTurnHover(scope: Element, hovered: boolean): void {
  if (scope.hasAttribute('data-hover') !== hovered) {
    scope.toggleAttribute('data-hover', hovered);
  }
}

export function setTurnHover(
  turn: Element,
  source: TurnHoverSource,
  hovered: boolean,
): void {
  let sources = hoveredTurns.get(turn);
  if (!sources) {
    if (!hovered) return;
    sources = new Set();
    hoveredTurns.set(turn, sources);
  }
  if (hovered) sources.add(source);
  else sources.delete(source);
  const active = sources.size > 0;
  turn
    .querySelectorAll(TURN_HOVER_SCOPE_SELECTOR)
    .forEach((scope) => applyTurnHover(scope, active));
}

function adoptTurnHover(scope: HTMLDivElement | null): void {
  if (!scope) return;
  const turn = scope.closest(TURN_SELECTOR);
  const sources = turn ? hoveredTurns.get(turn) : undefined;
  applyTurnHover(scope, sources !== undefined && sources.size > 0);
}

export function TurnHoverScope({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <div
      ref={adoptTurnHover}
      className="group/turn contents"
      data-chat-turn-hover-scope=""
    >
      {children}
    </div>
  );
}

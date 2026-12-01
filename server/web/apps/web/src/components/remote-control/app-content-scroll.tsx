'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

/**
 * The scrolling content element of the shared app chrome (`SidebarFrame`).
 *
 * Every signed-in page now renders inside a fixed-height frame whose right-hand
 * region owns the scroll, so the document viewport is NOT the scrollport any
 * more. Anything that needs a real scroll root — an `IntersectionObserver`
 * watching an infinite-scroll sentinel, most of all — must observe against this
 * element instead of defaulting to the viewport, or its sentinel is clipped by
 * the nested scroller and never intersects.
 *
 * Deliberately its own module rather than an export of the shell: consumers are
 * ordinary page sections (`team-feed-section`), and importing the shell for a
 * context would drag the whole sidebar tree into their bundles.
 *
 * `null` is a supported value — it means "no app scroll region here" (a bare
 * `/chat` render, an isolated unit test), and consumers fall back to their
 * previous viewport-rooted behavior.
 */
const AppContentScrollContext = createContext<HTMLElement | null>(null);

export function AppContentScrollProvider({
  element,
  children,
}: {
  element: HTMLElement | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <AppContentScrollContext.Provider value={element}>
      {children}
    </AppContentScrollContext.Provider>
  );
}

/** The app chrome's scrolling content element, or `null` outside the chrome. */
export function useAppContentScrollElement(): HTMLElement | null {
  return useContext(AppContentScrollContext);
}

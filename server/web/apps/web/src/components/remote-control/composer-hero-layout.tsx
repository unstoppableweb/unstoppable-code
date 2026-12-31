'use client';

import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Fragment, isValidElement } from 'react';
import type { JSX, ReactNode } from 'react';
import { ComposerHeroFrame, useLayoutTier } from '@canopy/ui-shared/components';

function hasRenderableContent(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some((child): boolean => hasRenderableContent(child));
  }
  if (typeof node === 'string') return node.trim().length > 0;
  if (typeof node === 'number') return true;
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return node.type === Fragment
      ? hasRenderableContent(node.props.children)
      : true;
  }
  return true;
}

export interface ComposerHeroLayoutProps {
  readonly testId: string;
  readonly headingTestId: string;
  readonly heading: ReactNode;
  readonly composerNotice?: ReactNode;
  readonly composer: ReactNode;
  readonly composerReplacement?: ReactNode;
  readonly composerAccessory?: ReactNode;
  readonly status?: ReactNode;
  readonly statusTestId?: string;
  readonly footnote?: ReactNode;
  readonly overlay?: ReactNode;
  readonly centreTestId?: string;
  readonly heroActions?: ReactNode;
  readonly heroActionsTestId?: string;
}

export const COMPOSER_HERO_SHELL_TEST_ID = 'composer-hero-shell';

export const COMPOSER_HERO_CHROME_ROW_CLASSNAME =
  'flex h-11 shrink-0 items-center px-2';

export const COMPOSER_HERO_APP_FRAME_CLASSNAME =
  'box-border flex h-[100dvh] min-h-0 flex-col overflow-hidden bg-base pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] fg-primary';

export function ComposerHeroLayout({
  testId,
  headingTestId,
  heading,
  composerNotice: hostComposerNotice,
  composer: hostComposer,
  composerReplacement,
  composerAccessory: hostComposerAccessory,
  status: hostStatus,
  statusTestId,
  footnote,
  overlay,
  centreTestId = 'composer-hero-center',
  heroActions,
  heroActionsTestId = 'composer-hero-actions',
}: ComposerHeroLayoutProps): JSX.Element {
  const tier = useLayoutTier();
  const replaced =
    composerReplacement !== undefined && composerReplacement !== null;
  const composer = replaced ? composerReplacement : hostComposer;
  const composerNotice = replaced ? undefined : hostComposerNotice;
  const composerAccessory = replaced ? undefined : hostComposerAccessory;
  const status = replaced ? undefined : hostStatus;
  const isPhone = tier === 'phone';
  const statusHasContent = hasRenderableContent(status);
  const headingNode = (
    <Heading
      level={1}
      variant="display"
      className="text-center"
      data-testid={headingTestId}
    >
      {heading}
    </Heading>
  );
  const actionsShown = Boolean(heroActions) && !statusHasContent;
  const statusRows = (
    <div className="pointer-events-auto flex w-full flex-col items-center gap-3">
      {status}
    </div>
  );

  return (
    <Surface
      variant="tinted-panel"
      extent="parent"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <section
        className="relative flex h-full min-h-0 min-w-0 flex-1 overflow-auto"
        data-testid={testId}
      >
        {overlay ? <div className="absolute">{overlay}</div> : null}
        <div className="relative flex min-h-[max(100%,276px)] w-full flex-col self-start px-4 pt-14 sm:px-6">
          <div
            className={`flex flex-1 justify-center ${
              isPhone ? 'items-end' : 'items-center'
            }`}
            data-testid={centreTestId}
            data-layout-tier={tier}
          >
            <ComposerHeroFrame
              rhythm="compact"
              layout={isPhone ? 'column' : 'centred'}
              shellTestId={COMPOSER_HERO_SHELL_TEST_ID}
              above={
                isPhone ? (
                  headingNode
                ) : (
                  <>
                    {headingNode}
                    <span aria-hidden="true" className="h-5 sm:h-6" />
                    {composerNotice ? (
                      <div className="pointer-events-auto px-4">
                        {composerNotice}
                      </div>
                    ) : null}
                  </>
                )
              }
              composer={
                <div
                  className={isPhone ? 'relative w-full px-4' : 'w-full px-4'}
                >
                  {isPhone ? composerNotice : null}
                  {composer}
                  {isPhone ? composerAccessory : null}
                  {isPhone ? (
                    <div
                      className={`pointer-events-none absolute inset-x-0 top-full flex flex-col items-center gap-3 ${
                        statusHasContent ? 'pt-5' : ''
                      }`}
                      data-testid={statusTestId}
                    >
                      {statusRows}
                    </div>
                  ) : null}
                </div>
              }
              hanging={
                isPhone ? null : (
                  <div className="flex w-full flex-col px-4">
                    {composerAccessory}
                    <div
                      className={`pointer-events-none flex flex-col items-center gap-3 ${
                        statusHasContent ? 'pt-5' : ''
                      }`}
                      data-testid={statusTestId}
                    >
                      {statusRows}
                    </div>
                  </div>
                )
              }
              below={
                actionsShown ? (
                  <div
                    className="w-full pb-6 empty:hidden"
                    data-testid={heroActionsTestId}
                  >
                    {heroActions}
                  </div>
                ) : null
              }
            />
          </div>
        </div>
      </section>
      <div className="flex min-h-14 shrink-0 items-center justify-center px-4 pb-4 sm:px-6 sm:pb-6">
        {footnote}
      </div>
    </Surface>
  );
}

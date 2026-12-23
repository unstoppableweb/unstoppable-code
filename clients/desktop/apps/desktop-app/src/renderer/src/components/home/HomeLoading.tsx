import { useContext, type JSX } from 'react';
import { COMPOSER_DENSITY_CLASS_NAMES } from '@canopy/ui-rich/editor';
import {
  ChatComposerShell,
  ComposerDrawer,
  ControlButton,
  ComposerSendButton,
  ComposerHeroFrame,
  Heading,
  HomeSection,
  Skeleton,
  SlowLoadNote,
  SuggestionRow,
  Surface,
} from '@canopy/ui-shared/components';
import { PlusIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  defaultChatPlaceholder,
  PlaceholderVisibilityContext,
  SLOW_LOAD_NOTE_DELAY_MS,
  useDelayedFlag,
} from '@canopy/ui-shared/lib';
import { GENERIC_FALLBACK_PROMPTS } from '@canopy/ui-shared/lib/mcp-prompt-index';
import { HomeComposerContextRow } from './HomeComposerContextRow';
import { homeHeadingComposerGap } from './homeGating';
import { HOME_HEADINGS } from './homeHeadings';

const noop = (): void => undefined;

/** Home's display components without a live editor, project reads or requests. */
export function HomeLoading(): JSX.Element | null {
  const slow = useDelayedFlag(true, SLOW_LOAD_NOTE_DELAY_MS);
  if (!useContext(PlaceholderVisibilityContext)) return null;
  return (
    <div className="home-loading-frame relative min-h-0 flex-1 overflow-hidden">
      <Skeleton loading testId="home-loading">
        <div className="home-loading-layout">
          <Surface
            data-page-scroll-gutter=""
            variant="pane"
            padding="roomy"
            extent="parent"
            className="relative flex w-full flex-col items-center justify-center overflow-hidden"
          >
            <ComposerHeroFrame
              rhythm="spacious"
              above={
                <div className={homeHeadingComposerGap()}>
                  <Heading
                    level={1}
                    variant="display"
                    className="min-w-0 text-center"
                  >
                    {HOME_HEADINGS[1]}
                  </Heading>
                </div>
              }
              aboveContext={
                // The real drawer tucks under the editor. Clip that extension
                // so it can't show through the translucent loading surface.
                <div className="overflow-hidden">
                  <ComposerDrawer edge="top">
                    <HomeComposerContextRow visible>
                      {/* The project and branch pickers, as two bars. */}
                      <div className="flex gap-3">
                        <span className="flex h-8 items-center px-2">
                          Project
                        </span>
                        <span className="flex h-8 items-center px-2">
                          Working branch
                        </span>
                      </div>
                    </HomeComposerContextRow>
                  </ComposerDrawer>
                </div>
              }
              composer={
                <ChatComposerShell className="w-full">
                  <div
                    className={
                      COMPOSER_DENSITY_CLASS_NAMES.comfortable.container
                    }
                  >
                    <p
                      className={
                        COMPOSER_DENSITY_CLASS_NAMES.comfortable.editable
                      }
                    >
                      {defaultChatPlaceholder(true, true)}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-2 p-2">
                    {/* The +'s own fill draws as a circle like send; the
                        skeleton leaves out an unfilled icon. */}
                    <ControlButton
                      presentation="composer-plus"
                      appearance={{ tapTarget: 'desktop', active: false }}
                      disabled
                      aria-label="Add"
                    >
                      <PlusIcon size="sm" />
                    </ControlButton>
                    <span className="min-w-0 flex-1 px-2 text-xs">Model</span>
                    <ComposerSendButton
                      kind="send"
                      onSend={noop}
                      disabled
                      pending={false}
                    />
                  </div>
                </ChatComposerShell>
              }
              below={
                <HomeSection sectionId="suggested-prompts" title="Suggestions">
                  <div className="flex w-full flex-col">
                    {GENERIC_FALLBACK_PROMPTS.home.slice(0, 3).map((prompt) => (
                      <SuggestionRow key={prompt.id} icon={null} disabled>
                        {prompt.text}
                      </SuggestionRow>
                    ))}
                  </div>
                </HomeSection>
              }
            />
          </Surface>
        </div>
      </Skeleton>
      <SlowLoadNote
        show={slow}
        className="absolute inset-x-0 bottom-4 text-center"
      >
        Still loading Home…
      </SlowLoadNote>
    </div>
  );
}

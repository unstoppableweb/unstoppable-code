'use client';

import { ControlButton } from '@canopy/ui-shared/components';

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { ArrowUp } from 'lucide-react';
import { PluginsIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useHostProductName } from './unstoppable-landing-chrome';
import { useMarketingDestinations } from './marketing-destinations';
import { CyclingComposerPlaceholder } from './marketing-cycling-placeholder';
import { ProviderStrip } from './marketing-provider-strip';
import {
  MarketingComposerPrompts,
  WORK_PLUGIN_PROMPTS,
  type MarketingComposerPrompt,
} from './marketing-composer-prompts';
import styles from './unstoppable-code-landing.module.css';

const SITE_BUILDER_MAX_PROMPT_LENGTH = 2_000;
export type WorkComposerUseCase = MarketingComposerPrompt;

export function WorkStyleComposer({
  initialPlaceholder,
  submitAgent,
  showProviderStrip = true,
  useCases = WORK_PLUGIN_PROMPTS,
  useCaseIcon,
}: {
  initialPlaceholder?: string;
  submitAgent?: string;
  showProviderStrip?: boolean;
  useCases?: readonly WorkComposerUseCase[];
  useCaseIcon?: 'plugins';
}): JSX.Element {
  const { chatUrl } = useMarketingDestinations();
  const productName = useHostProductName();
  const [prompt, setPrompt] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const trimmedPrompt = prompt.trim();
  const placeholderExamples = useMemo(() => {
    const primaryPlaceholder =
      initialPlaceholder ??
      (useCases[0]?.integration
        ? 'What would you like to get done?'
        : useCases[0]?.placeholder) ??
      'Describe what you want your agent to do';
    return [
      primaryPlaceholder,
      ...useCases
        .map((useCase) =>
          useCase.integration ? useCase.title : useCase.placeholder,
        )
        .filter((placeholder) => placeholder !== primaryPlaceholder),
    ];
  }, [initialPlaceholder, useCases]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    const nextHeight = Math.min(Math.max(textarea.scrollHeight, 48), 144);
    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY = textarea.scrollHeight > 144 ? 'auto' : 'hidden';
  }, [prompt]);

  const fillExample = (nextPrompt: string): void => {
    textareaRef.current?.focus();
    setPrompt(nextPrompt.slice(0, SITE_BUILDER_MAX_PROMPT_LENGTH));
    window.setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }, 0);
  };

  return (
    <div className={styles.workComposer}>
      <form
        action={chatUrl ?? undefined}
        className={styles.workPromptForm}
        method="get"
        onSubmit={(event) => {
          if (!trimmedPrompt || chatUrl === null) event.preventDefault();
        }}
      >
        <input name="prompt" type="hidden" value={trimmedPrompt} />
        <input name="autosubmit" type="hidden" value="1" />
        {submitAgent && (
          <input name="agent" type="hidden" value={submitAgent} />
        )}
        <div className={styles.workPrompt}>
          <div className={styles.websiteBuilderInputShell}>
            <textarea
              aria-label={`Tell ${productName} what to do`}
              maxLength={SITE_BUILDER_MAX_PROMPT_LENGTH}
              onChange={(event) =>
                setPrompt(
                  event.currentTarget.value.slice(
                    0,
                    SITE_BUILDER_MAX_PROMPT_LENGTH,
                  ),
                )
              }
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  if (trimmedPrompt) event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={placeholderExamples[0]}
              ref={textareaRef}
              rows={2}
              value={prompt}
            />
            {!prompt && (
              <CyclingComposerPlaceholder placeholders={placeholderExamples} />
            )}
          </div>
          <ControlButton
            presentation="marketing-chat-send"
            aria-label="Send message"
            disabled={!trimmedPrompt}
            type="submit"
          >
            <ArrowUp aria-hidden size={20} strokeWidth={2} />
          </ControlButton>
        </div>
      </form>
      <MarketingComposerPrompts
        prompts={
          useCaseIcon
            ? useCases.map((prompt) => ({ ...prompt, Icon: PluginsIcon }))
            : useCases
        }
        onSelect={fillExample}
      />
      {showProviderStrip && <ProviderStrip />}
    </div>
  );
}

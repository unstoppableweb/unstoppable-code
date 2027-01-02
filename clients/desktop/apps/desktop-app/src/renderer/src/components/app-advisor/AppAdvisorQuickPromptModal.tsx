import {
  resolvePromptOwner,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type JSX,
} from 'react';
import { AppAdvisorIcon } from '@canopy/ui-shared/icons';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import {
  OrchestratorName,
  useOrchestratorName,
  useOrchestratorNameMask,
} from '@canopy/ui-app/orchestrator/OrchestratorName';
import { Button, DialogModal } from '@canopy/ui-shared/components';
import { ArrowUp as AppCatalogArrowUp } from '@canopy/ui-shared/icons/AppIcons';
import {
  SlateEditor,
  createChatEditor,
  createEmptyValue,
  serializeEditorValue,
  type SlateEditorHandle,
} from '@canopy/ui-rich/editor';
import { toAppError } from '@canopy/protocol/app-errors';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';

export async function openQuickPromptForPress(
  owner: number,
  text: string,
): Promise<boolean> {
  const stamp = await resolvePromptOwner(owner);
  if (
    stamp === null &&
    useWorkspaceContextStore.getState().accountEpoch !== owner
  )
    return false;
  if (stamp === null) throw new Error('Workspace identity unavailable.');
  await window.api.appAdvisor.ensureWindow({
    quickPrompt: text,
    ...(stamp !== undefined && { promptOwner: stamp }),
  });
  return useWorkspaceContextStore.getState().accountEpoch === owner;
}

interface AppAdvisorQuickPromptModalProps {
  onClose: () => void;
}

export function AppAdvisorQuickPromptModal({
  onClose,
}: AppAdvisorQuickPromptModalProps): JSX.Element {
  const orchestratorName = useOrchestratorName();
  const orchestratorNameMask = useOrchestratorNameMask();
  const editor = useMemo(() => createChatEditor(), []);
  const [value, setValue] = useState(createEmptyValue);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<InlineFailure | null>(null);
  const editorRef = useRef<SlateEditorHandle | null>(null);
  const promptText = useMemo(
    () => serializeEditorValue(value).text.trim(),
    [value],
  );

  useEffect(() => {
    requestAnimationFrame(() => editorRef.current?.focus());
  }, []);

  useEffect(
    () =>
      useWorkspaceContextStore.subscribe((next, previous) => {
        if (next.accountEpoch !== previous.accountEpoch) onClose();
      }),
    [onClose],
  );

  const sendPrompt = async (): Promise<void> => {
    if (sending) return;
    if (!promptText) return;

    const promptOwner = useWorkspaceContextStore.getState().accountEpoch;
    setSending(true);
    setError(null);
    try {
      if (!(await openQuickPromptForPress(promptOwner, promptText))) {
        setSending(false);
        return;
      }
      trackProductEvent('Orchestrator prompt sent', {
        prompt_length: promptText.length,
        entry_point: 'quick_prompt',
      });
      onClose();
    } catch (sendError) {
      if (useWorkspaceContextStore.getState().accountEpoch !== promptOwner)
        return;
      const appError = toAppError(resolveClientAppError(sendError));
      if (appError)
        setError(inlineFailure(appError, "Couldn't send the quick prompt."));
      setSending(false);
    }
  };

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendPrompt();
    }
  }

  return (
    <DialogModal
      motion="none"
      onClose={onClose}
      placement="top"
      maxWidth="xl"
      inset="flush"
      titleId="app-advisor-quick-prompt-title"
      title={
        <span
          className="flex items-center gap-2"
          data-testid="app-advisor-quick-prompt-header"
        >
          <OrchestratorGlyph
            size="xs"
            fallback={<AppAdvisorIcon size="sm" className="fg-primary" />}
          />
          <OrchestratorName />
        </span>
      }
      dataTestId="app-advisor-quick-prompt"
    >
      <div className="relative">
        <SlateEditor
          ref={editorRef}
          editor={editor}
          value={value}
          onChange={setValue}
          onKeyDown={handleKeyDown}
          placeholder={`Ask ${orchestratorName}…`}
          containerClassName={`min-h-33 max-h-65 cursor-text overflow-y-auto px-6 py-3 ${orchestratorNameMask}`}
          editableClassName="min-h-27 whitespace-pre-wrap break-words bg-transparent pr-16 text-s leading-5 fg-primary outline-none placeholder:fg-secondary"
          dataTestId="app-advisor-quick-prompt-editor"
        />
        <span className="absolute bottom-3 right-3 flex">
          <Button
            size="compact"
            iconOnly
            onClick={() => void sendPrompt()}
            disabled={sending || !promptText}
            aria-label="Send prompt"
          >
            <AppCatalogArrowUp width="14" height="14" />
          </Button>
        </span>
      </div>
      {error && (
        <div className="shrink-0 px-6 pb-3">
          <DesktopErrorBanner
            errorSource="app-advisor-quick-prompt-modal"
            error={error?.error}
            {...(error?.details === undefined
              ? {}
              : { details: error.details })}
            className=""
          />
        </div>
      )}
    </DialogModal>
  );
}

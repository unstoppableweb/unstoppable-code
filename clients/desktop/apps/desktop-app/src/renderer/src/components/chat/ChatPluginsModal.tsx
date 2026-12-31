import { DeferredPluginsControl } from '@canopy/ui-shared';
import {
  Checkbox,
  DialogModal,
  ErrorBanner,
  Notice,
  Stack,
} from '@canopy/ui-shared/components';
import {
  type JSX,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type {
  AgentProviderType,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import {
  PluginSelector,
  type PluginSelectorInheritedDefaults,
  type PluginSelectorProviderScope,
} from '../shared/PluginSelector';
import { TURN_OFF_FOR_CHAT_LABEL } from '../shared/missingPicks';
import { RecommendedPluginsSettingsPanel } from '../worktree/RecommendedPluginsSettingsPanel';
import { mergeChatPluginSelections } from '@/lib/chatPluginSelections';
import {
  countPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  subtractPluginSelections,
  unionPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  withSelectionOwnersRestored,
  type OrganizationLayerView,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import {
  PLUGINS_PICKER_CHANGED_NOTICE,
  PLUGINS_PICKER_SAVE_ERROR,
  PluginsPickerDefaultsChangedError,
  PluginsPickerFooter,
  RecommendedConnectorsCueRow,
} from '@canopy/ui-app/capability';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  REMOVE_FROM_NEW_CHATS_DESCRIPTION,
  REMOVE_FROM_NEW_CHATS_LABEL,
  useNewWorkflowChatPicks,
} from './useNewWorkflowChatPicks';

interface ChatPluginsModalProps {
  initial: ChatTabPluginSelections;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  onSave: (
    selections: ChatTabPluginSelections,
    deferredToolsAllowed: boolean,
    projectDefaults?: ChatTabPluginSelections,
  ) => void | Promise<void>;
  onClose: () => void;
  projectId?: string;
  worktreeId?: string;
  repoId?: string;
  effectiveProviderType?: AgentProviderType;
  lockedSkillRefs?: { sourceId: string; skillName: string }[];
  lockedSelections?: ChatTabPluginSelections;
  inheritedDefaults?: PluginSelectorInheritedDefaults;
  recommendedOff?: number;
  showDeferredToolsToggle?: boolean;
  deferredToolsAllowed?: boolean;
  ownerDocument?: Document;
  organization?: OrganizationLayerView;
  offerNewChatRemoval?: boolean;
  notFoundRemoveLabel?: string;
}

function mapEffectiveProviderToScope(
  provider: AgentProviderType | undefined,
): PluginSelectorProviderScope {
  if (provider === 'codex') return 'codex';
  if (provider === 'ollama') return 'ollama';
  if (provider === 'claude') return 'claude';
  if (provider === 'copilot') return 'copilot';
  if (provider === 'opencode') return 'opencode';
  if (provider === 'cursor') return 'cursor';
  return 'mixed';
}

function selectionsFingerprint(selections: ChatTabPluginSelections): string {
  const normalized = normalizePluginSelections(selections);
  return JSON.stringify({
    collectionIds: [...normalized.collectionIds].sort(),
    skillRefs: [...normalized.skillRefs].sort((left, right) =>
      `${left.sourceId}/${left.skillName}`.localeCompare(
        `${right.sourceId}/${right.skillName}`,
      ),
    ),
    pluginRefs: [...normalized.pluginRefs].sort((left, right) =>
      `${left.marketplaceId}/${left.pluginName}`.localeCompare(
        `${right.marketplaceId}/${right.pluginName}`,
      ),
    ),
    mcpServerRefs: [...(normalized.mcpServerRefs ?? [])].sort((left, right) =>
      `${left.serverId}/${left.configId}`.localeCompare(
        `${right.serverId}/${right.configId}`,
      ),
    ),
  });
}

function withAcceptedAuthRoutes(
  saved: ChatTabPluginSelections,
  initial: ChatTabPluginSelections,
): ChatTabPluginSelections {
  if (saved.mcpHttpAuthPreferences || !initial.mcpHttpAuthPreferences?.length)
    return saved;
  return { ...saved, mcpHttpAuthPreferences: initial.mcpHttpAuthPreferences };
}

function selectionsEqual(
  left: ChatTabPluginSelections,
  right: ChatTabPluginSelections,
): boolean {
  return selectionsFingerprint(left) === selectionsFingerprint(right);
}

export function ChatPluginsModal({
  initial,
  restoreFocusRef,
  onSave,
  onClose,
  projectId,
  worktreeId,
  repoId,
  effectiveProviderType,
  lockedSkillRefs,
  lockedSelections,
  inheritedDefaults,
  recommendedOff = 0,
  showDeferredToolsToggle = false,
  deferredToolsAllowed = true,
  ownerDocument,
  organization,
  offerNewChatRemoval = false,
  notFoundRemoveLabel = TURN_OFF_FOR_CHAT_LABEL,
}: ChatPluginsModalProps): JSX.Element {
  const newChats = useNewWorkflowChatPicks(offerNewChatRemoval);
  const pickerInitial = lockedSelections
    ? mergeChatPluginSelections(
        normalizePluginSelections(initial),
        normalizePluginSelections(lockedSelections),
      )
    : initial;
  const [selections, setSelections] =
    useState<ChatTabPluginSelections>(pickerInitial);
  const [sanitizedSelections, setSanitizedSelections] =
    useState<ChatTabPluginSelections | null>(null);
  const [allowDeferredTools, setAllowDeferredTools] =
    useState(deferredToolsAllowed);
  const [appliedProjectDefaults, setAppliedProjectDefaults] =
    useState<ChatTabPluginSelections | null>(null);
  const pickerInheritedDefaults =
    inheritedDefaults && appliedProjectDefaults
      ? { ...inheritedDefaults, project: appliedProjectDefaults }
      : inheritedDefaults;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const providerScope = mapEffectiveProviderToScope(effectiveProviderType);
  const initialKey = `${providerScope}\u0000${selectionsFingerprint(pickerInitial)}`;
  const previousInitialKeyRef = useRef(initialKey);
  const baselineRef = useRef(pickerInitial);
  const rebaseOnChangeRef = useRef(false);
  const [changedNotice, setChangedNotice] = useState(false);
  const handleSelectionsChange = useCallback(
    (next: ChatTabPluginSelections): void => {
      setSanitizedSelections(null);
      setSelections(next);
    },
    [],
  );
  const handleSanitizedChange = useCallback(
    (next: ChatTabPluginSelections): void => {
      setSanitizedSelections((current) =>
        current && selectionsEqual(current, next) ? current : next,
      );
    },
    [],
  );

  useEffect(() => {
    if (previousInitialKeyRef.current === initialKey) return;
    previousInitialKeyRef.current = initialKey;
    const baseline = baselineRef.current;
    baselineRef.current = pickerInitial;
    setSanitizedSelections(null);
    if (!rebaseOnChangeRef.current) {
      setSelections(pickerInitial);
      return;
    }
    const draft = sanitizedSelections ?? selections;
    setSelections(
      unionPluginSelections(
        subtractPluginSelections(
          pickerInitial,
          subtractPluginSelections(baseline, draft),
        ),
        subtractPluginSelections(draft, baseline),
      ),
    );
    rebaseOnChangeRef.current = false;
    setSaveError(null);
    setChangedNotice(true);
  }, [initialKey, pickerInitial, sanitizedSelections, selections]);

  useEffect(() => {
    setAllowDeferredTools(deferredToolsAllowed);
  }, [deferredToolsAllowed]);

  const unchanged =
    !sanitizedSelections && allowDeferredTools === deferredToolsAllowed;
  const handleSave = (): void => {
    if (unchanged) return;
    setSaving(true);
    setSaveError(null);
    setChangedNotice(false);
    rebaseOnChangeRef.current = true;
    const saved = withSelectionOwnersRestored(
      withAcceptedAuthRoutes(sanitizedSelections ?? selections, initial),
      {
        previous: pickerInitial,
        ...(organization ? { organization } : {}),
      },
    );
    void Promise.resolve(newChats.saveBefore(saved))
      .then(() =>
        appliedProjectDefaults
          ? onSave(saved, allowDeferredTools, appliedProjectDefaults)
          : onSave(saved, allowDeferredTools),
      )
      .catch((error: unknown) => {
        if (error instanceof PluginsPickerDefaultsChangedError) {
          setAppliedProjectDefaults(null);
          setChangedNotice(true);
          return;
        }
        rebaseOnChangeRef.current = false;
        setSaveError(PLUGINS_PICKER_SAVE_ERROR);
      })
      .finally(() => setSaving(false));
  };

  const showRecommended = Boolean(projectId && worktreeId);

  return (
    <DialogModal
      onClose={onClose}
      title="Plugins"
      subtitle={`${String(countPluginSelections(sanitizedSelections ?? selections))} selected`}
      maxWidth="4xl"
      maxHeight="85vh"
      inset="flush"
      trapFocus
      restoreFocusRef={restoreFocusRef}
      scrollableBody={false}
      closeOnBackdrop={!saving}
      closeButtonDisabled={saving}
      ownerDocument={ownerDocument}
      footer={
        <PluginsPickerFooter
          saving={saving}
          disabled={unchanged}
          onCancel={onClose}
          onSave={handleSave}
        >
          {showDeferredToolsToggle && (
            <DeferredPluginsControl
              allowed={allowDeferredTools}
              disabled={saving}
              onChange={setAllowDeferredTools}
            />
          )}
        </PluginsPickerFooter>
      }
    >
      {recommendedOff > 0 && (
        <div className="shrink-0 px-6 pt-3">
          <RecommendedConnectorsCueRow
            count={recommendedOff}
            disabled={saving}
            onReview={() => {
              onClose();
              useNavigationStore.getState().openPluginsTab('mcp');
            }}
          />
        </div>
      )}
      {showRecommended && projectId && (
        <div className="max-h-[40vh] shrink-0 overflow-y-auto px-6 pt-3">
          <RecommendedPluginsSettingsPanel
            projectId={projectId}
            worktreeId={worktreeId}
            repoId={repoId}
            hideWhenEmpty
            onAppliedSelections={(newDefaults) => {
              setSanitizedSelections(null);
              if (!inheritedDefaults) {
                setSelections((current) =>
                  mergeChatPluginSelections(current, newDefaults),
                );
                return;
              }
              const previousDefaults =
                appliedProjectDefaults ?? inheritedDefaults.project;
              const added = previousDefaults
                ? subtractPluginSelections(newDefaults, previousDefaults)
                : normalizePluginSelections(newDefaults);
              setSelections((current) =>
                mergeChatPluginSelections(current, added),
              );
              setAppliedProjectDefaults(normalizePluginSelections(newDefaults));
            }}
          />
        </div>
      )}

      <div
        data-testid="plugin-picker-region"
        className={`flex min-h-0 flex-1 flex-col${saving ? ' pointer-events-none opacity-60' : ''}`}
      >
        <PluginSelector
          selections={selections}
          onChange={handleSelectionsChange}
          providerScope={providerScope}
          onSanitizedChange={handleSanitizedChange}
          lockedSkillRefs={lockedSkillRefs}
          lockedSelections={lockedSelections}
          inheritedDefaults={pickerInheritedDefaults}
          {...(organization ? { organizationItems: organization.items } : {})}
          notFoundRemoveLabel={notFoundRemoveLabel}
          onMissingPicks={newChats.noteMissing}
        />
      </div>

      {newChats.offered(sanitizedSelections ?? selections) && (
        <div className="flex shrink-0 items-start gap-2 px-6 py-3">
          <Checkbox
            checked={newChats.alsoRemove}
            disabled={saving}
            onChange={(event) => newChats.setAlsoRemove(event.target.checked)}
            className="mt-0.5"
            aria-label={REMOVE_FROM_NEW_CHATS_LABEL}
          />
          <Stack gap="tight" className="min-w-0 flex-1">
            <span className="text-m fg-primary">
              {REMOVE_FROM_NEW_CHATS_LABEL}
            </span>
            <span className="text-xs fg-secondary">
              {REMOVE_FROM_NEW_CHATS_DESCRIPTION}
            </span>
          </Stack>
        </div>
      )}

      {saveError && (
        <div className="shrink-0 px-6 pb-3">
          <ErrorBanner
            errorSource="chat-plugins-modal-save"
            error={saveError}
            className=""
          />
        </div>
      )}
      {changedNotice && (
        <div className="shrink-0 px-6 pb-3">
          <Notice role="status" data-testid="chat-plugins-modal-changed">
            {PLUGINS_PICKER_CHANGED_NOTICE}
          </Notice>
        </div>
      )}
    </DialogModal>
  );
}

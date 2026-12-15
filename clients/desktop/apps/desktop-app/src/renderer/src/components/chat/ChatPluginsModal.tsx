import { DeferredPluginsControl } from '@canopy/ui-shared';
import { DialogModal, ErrorBanner, Notice } from '@canopy/ui-shared/components';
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

interface ChatPluginsModalProps {
  initial: ChatTabPluginSelections;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  /**
   * `projectDefaults` is set when a recommendation applied in the modal
   * replaced the project defaults the chat inherits; split the saved set
   * against it instead of `inheritedDefaults.project`.
   */
  onSave: (
    selections: ChatTabPluginSelections,
    deferredToolsAllowed: boolean,
    projectDefaults?: ChatTabPluginSelections,
  ) => void | Promise<void>;
  onClose: () => void;
  /** Workspace context for the canopy.json recommendation panel. When all of
   * projectId, worktreeId are present (and projectId is not the standalone
   * sentinel), the modal includes the "Recommended from canopy.json" panel
   * keyed to the current branch's worktree. */
  projectId?: string;
  worktreeId?: string;
  repoId?: string;
  /**
   * Effective provider type for the chat tab. Used by the picker to gate
   * provider-incompatible plugins (e.g. Codex-only plugins are disabled in a
   * Claude-scoped picker). `undefined` is treated as `'mixed'`.
   */
  effectiveProviderType?: AgentProviderType;
  /**
   * Skills forced on for this surface that the user cannot remove. Forwarded to
   * the {@link PluginSelector} so matching rows render checked + disabled. Used
   * by the embedded pipeline-editor chat drawer for its required skill.
   */
  lockedSkillRefs?: { sourceId: string; skillName: string }[];
  /** Plugin selections inherited from the selected Agent model. */
  lockedSelections?: ChatTabPluginSelections;
  /**
   * Default layers this chat inherits. Matching rows get a "Project default"
   * or "Global default" badge and stay toggleable.
   */
  inheritedDefaults?: PluginSelectorInheritedDefaults;
  /** Show the per-chat deferred-tools permission on supported chat surfaces. */
  /**
   * Recommendations the chat's effective selections don't turn on, from its
   * composer (CAN-8460 phase 05a): the picker opens with a row naming them.
   */
  recommendedOff?: number;
  showDeferredToolsToggle?: boolean;
  /** Missing values remain allowed for backward compatibility. */
  deferredToolsAllowed?: boolean;
  /** Document of a popped-out composer; defaults to the main window. */
  ownerDocument?: Document;
  /**
   * The workspace's organization layer (CAN-6237): its skills are listed,
   * and a save keeps the owner of every organization item it holds.
   */
  organization?: OrganizationLayerView;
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

/**
 * The picker rebuilds selections from its checkboxes, which carry no MCP
 * sign-in routes. Keep the routes the chat already accepted, including those
 * of unchecked plugins: a route stays until it is changed in MCP settings.
 */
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
}: ChatPluginsModalProps): JSX.Element {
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
  // What the draft started from, and whether a save ran since: a host that
  // refuses it shows the chat anew, and the person's edits move onto it
  // (CAN-9977). A save that lands closes the modal.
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
    // What the person checked and unchecked since the draft started, applied
    // to the selection as it now is.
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
    // The picker keys rows by identity, so owners come back from
    // what it showed and the organization layer (CAN-6235).
    const saved = withSelectionOwnersRestored(
      withAcceptedAuthRoutes(sanitizedSelections ?? selections, initial),
      {
        previous: pickerInitial,
        ...(organization ? { organization } : {}),
      },
    );
    void Promise.resolve(
      appliedProjectDefaults
        ? onSave(saved, allowDeferredTools, appliedProjectDefaults)
        : onSave(saved, allowDeferredTools),
    )
      .catch((error: unknown) => {
        if (error instanceof PluginsPickerDefaultsChangedError) {
          // The host froze the stored defaults again: the modal shows them,
          // not the ones a recommendation applied here.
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

  // DialogModal portals into `ownerDocument` (a popped-out composer's
  // window), so a transformed host, such as the Home composer shell, cannot
  // trap the overlay in its stacking context under later page content. It
  // listens for Escape there too, and stays open while a save runs.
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
      {/* The card records; `PluginSelector`'s table blocks its capability
          rows. */}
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
              // The chat inherits project defaults, so a new default shows
              // as inherited and checked instead of joining the chat's own
              // selection. Defaults the chat turned off stay off.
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

      {/* min-h-0 + flex keep PluginSelector height-constrained so its
        internal table scrolls instead of overflowing the 80vh dialog */}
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
        />
      </div>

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

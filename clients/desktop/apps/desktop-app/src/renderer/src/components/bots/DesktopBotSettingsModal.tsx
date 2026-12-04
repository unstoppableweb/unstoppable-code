/**
 * Host adapter for a custom Bot's settings (CAN-7405, BOTS-26): the shared
 * `BotSettingsDialog` over this window's Bot registry snapshot, main's
 * person-only Bot settings route and the desktop plugin picker. Plugins save
 * as soon as they change, as the Orchestrator's do; the rest saves with Save.
 */
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  useBotSettingsDialog,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BotProposalAutoApplySetting,
  BotSettingsDialog,
} from '@canopy/ui-app/bots';
import type { BotProposalStandingScope } from '@canopy/desktop-shared/lib/bot-proposals';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  type PluginPickerSelectionCopy,
} from '@canopy/ui-shared/lib';
import { SettingsPluginPicker } from '@/components/settings/SettingsPluginPicker';
import { useBotPinProjects } from '@/components/bots/useBotPinProjects';

export interface DesktopBotSettingsModalProps {
  readonly botId: string;
  readonly onClose: () => void;
  /** After the Bot was deleted. */
  readonly onDeleted?: (bot: BotRecord) => void;
}

const BOT_PLUGINS_LABEL = 'Plugins';

/** The Orchestrator's picker words, titled for any Bot. */
const BOT_PLUGINS_SELECTION_COPY: PluginPickerSelectionCopy = {
  ...ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  title: BOT_PLUGINS_LABEL,
};

const NO_PLUGINS: ChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

/** The Bot's plugin selections, read from and saved to its settings. */
function BotPluginsPicker({ botId }: { readonly botId: string }): JSX.Element {
  const [selections, setSelections] = useState<ChatTabPluginSelections | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled) setSelections(settings.pluginSelections);
      })
      .catch((error: unknown) => reportClientAppError(error));
    return (): void => {
      cancelled = true;
    };
  }, [botId]);
  return (
    <SettingsPluginPicker
      label={BOT_PLUGINS_LABEL}
      selectionCopy={BOT_PLUGINS_SELECTION_COPY}
      description="Loaded when this Bot starts a new chat."
      selections={selections ?? NO_PLUGINS}
      disabled={selections === null || saving}
      onChange={(next): void => {
        setSaving(true);
        void window.api.bots
          .saveSettings({ botId, kind: 'plugins', pluginSelections: next })
          .then((saved) => {
            if (saved.kind === 'plugins') setSelections(saved.pluginSelections);
          })
          .catch((error: unknown) => reportClientAppError(error))
          .finally(() => setSaving(false));
      }}
    />
  );
}

/**
 * The Bot's "Don't ask again" choices for agents' proposals, per kind
 * (CAN-8702, CAN-8925), read from and turned off through its settings route.
 */
function BotProposalAutoApplyControl({
  botId,
}: {
  readonly botId: string;
}): JSX.Element {
  const [enabled, setEnabled] = useState<Readonly<
    Record<BotProposalStandingScope, boolean>
  > | null>(null);
  const [saving, setSaving] = useState<BotProposalStandingScope | null>(null);
  const [failed, setFailed] = useState<BotProposalStandingScope | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled) setEnabled(settings.proposalAutoApply);
      })
      .catch((error: unknown) => reportClientAppError(error));
    return (): void => {
      cancelled = true;
    };
  }, [botId]);
  return (
    <BotProposalAutoApplySetting
      enabled={enabled}
      saving={saving}
      failed={failed}
      onTurnOff={(scope): void => {
        setSaving(scope);
        setFailed(null);
        void window.api.bots
          .saveSettings({
            botId,
            kind: 'proposal_auto_apply',
            scope,
            enabled: false,
          })
          .then((saved) => {
            if (saved.kind === 'proposal_auto_apply')
              setEnabled((current) =>
                current === null
                  ? current
                  : { ...current, [saved.scope]: saved.enabled },
              );
          })
          .catch((error: unknown) => {
            reportClientAppError(error);
            setFailed(scope);
          })
          .finally(() => setSaving(null));
      }}
    />
  );
}

export function DesktopBotSettingsModal({
  botId,
  onClose,
  onDeleted,
}: DesktopBotSettingsModalProps): JSX.Element | null {
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const snapshot = useSharedBotsSnapshot();
  const dialog = useBotSettingsDialog(bots, snapshot, botId, { onDeleted });
  const settingsClient = useMemo(
    () => bots?.botSettings?.(botId),
    [bots, botId],
  );
  // The Bot window and the docked Bot page never load the sidebar list.
  const projects = useBotPinProjects();
  const close = useCallback((): void => onClose(), [onClose]);
  return (
    <BotSettingsDialog
      dialog={dialog}
      {...(settingsClient === undefined ? {} : { settingsClient })}
      projects={projects}
      plugins={dialog.editable ? <BotPluginsPicker botId={botId} /> : null}
      proposalAutoApply={
        dialog.editable ? <BotProposalAutoApplyControl botId={botId} /> : null
      }
      onClose={close}
    />
  );
}

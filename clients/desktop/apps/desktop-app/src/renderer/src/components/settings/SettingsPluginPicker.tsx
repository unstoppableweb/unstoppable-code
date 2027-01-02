import { type JSX, useEffect, useState } from 'react';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  Button,
  DialogModal,
  SettingsFieldButton,
} from '@canopy/ui-shared/components';
import { PluginsIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { PluginPickerSelectionCopy } from '@canopy/ui-shared/lib';
import { PluginSelector } from '../shared/PluginSelector';
import { SettingsRow } from './SettingsLayout';

interface SettingsPluginPickerProps {
  label: string;
  description?: string;
  selections: ChatTabPluginSelections;
  onChange: (selections: ChatTabPluginSelections) => void;
  disabled?: boolean;
  loading?: boolean;
  selectionCopy?: PluginPickerSelectionCopy;
  layout?: 'row' | 'wide';
}

function countSelections(selections: ChatTabPluginSelections): number {
  return (
    selections.collectionIds.length +
    selections.skillRefs.length +
    selections.pluginRefs.length +
    (selections.mcpServerRefs?.length ?? 0)
  );
}

export function SettingsPluginPicker({
  label,
  description,
  selections,
  onChange,
  disabled = false,
  loading = false,
  selectionCopy,
  layout = 'row',
}: SettingsPluginPickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ChatTabPluginSelections>(selections);

  useEffect(() => {
    if (!open) setDraft(selections);
  }, [open, selections]);

  const count = countSelections(selections);
  const summary =
    selectionCopy?.countText(count) ??
    (count === 0 ? 'No plugins selected' : `${count} selected`);

  function handleSave(): void {
    onChange(draft);
    setOpen(false);
  }

  function handleClose(): void {
    setOpen(false);
  }

  const summaryText = <span className="text-xs fg-secondary">{summary}</span>;
  const openButton = (
    <Button
      size="compact"
      variant="secondary"
      disabled={disabled}
      onClick={() => setOpen(true)}
      aria-label="Plugins"
    >
      <PluginsIcon size="sm" aria-hidden="true" />
      Plugins
    </Button>
  );
  return (
    <>
      {layout === 'wide' ? (
        <SettingsRow
          label={label}
          description={description}
          controlLoading={loading}
          control={
            <div className="w-72 max-w-full">
              <SettingsFieldButton
                aria-label={`${label}: ${summary}`}
                disabled={disabled}
                onClick={() => setOpen(true)}
              >
                {summary}
              </SettingsFieldButton>
            </div>
          }
        />
      ) : (
        <SettingsRow
          label={label}
          description={description}
          control={
            <>
              {summaryText}
              {openButton}
            </>
          }
        />
      )}

      {open && (
        <DialogModal
          inset="flush"
          title={label}
          maxWidth="xl"
          onClose={handleClose}
          scrollableBody={false}
          footer={
            <>
              <Button size="compact" variant="secondary" onClick={handleClose}>
                Cancel
              </Button>
              <Button size="compact" variant="primary" onClick={handleSave}>
                Save
              </Button>
            </>
          }
        >
          <PluginSelector
            selections={draft}
            onChange={setDraft}
            selectionCopy={selectionCopy}
            layout="list"
          />
        </DialogModal>
      )}
    </>
  );
}

import { useCallback, useEffect, useState, type JSX } from 'react';
import {
  Button,
  FormField,
  DialogModal,
  FieldError,
  Notice,
  SettingsListItemRow,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsSelect,
  type SettingsSelectItem,
} from '@canopy/ui-shared/components';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import type {
  BrowserSearchEngine,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  BUILT_IN_BROWSER_SEARCH_ENGINES,
  DEFAULT_BROWSER_SEARCH_ENGINE_ID,
  MAX_BROWSER_SEARCH_ENGINE_NAME_LENGTH,
  MAX_CUSTOM_BROWSER_SEARCH_ENGINES,
  browserSearchUrlTemplateError,
} from '@canopy/desktop-shared/lib/browser-search-engines';
import {
  selectActiveSearchEngine,
  useBrowserStore,
} from '@/stores/browserStore';
import { SettingsRow, SettingsTextField } from './SettingsLayout';
import { useStoredPreference } from './stored-preference-reads';

const SAVE_FAILED = "Couldn't save your search engine changes.";

type SearchPreferences = Required<
  Pick<
    PreferencesData,
    'inAppBrowserSearchEngineId' | 'inAppBrowserCustomSearchEngines'
  >
>;

function selectSearchPreferences(
  preferences: PreferencesData,
): SearchPreferences {
  return {
    inAppBrowserSearchEngineId:
      preferences.inAppBrowserSearchEngineId ??
      DEFAULT_BROWSER_SEARCH_ENGINE_ID,
    inAppBrowserCustomSearchEngines:
      preferences.inAppBrowserCustomSearchEngines ?? [],
  };
}

const NO_ENGINES: readonly BrowserSearchEngine[] = [];

const ADD_ENGINE_VALUE = '__add-search-engine__';

function engineOptions(
  custom: readonly BrowserSearchEngine[],
  canAdd: boolean,
): readonly SettingsSelectItem[] {
  const builtIn = BUILT_IN_BROWSER_SEARCH_ENGINES.map((engine) => ({
    value: engine.id,
    label: engine.name,
    testId: `settings-browser-search-engine-option-${engine.id}`,
  }));
  const add = {
    value: ADD_ENGINE_VALUE,
    label: 'Add your own…',
    disabled: !canAdd,
    testId: 'settings-browser-search-engine-option-add',
  };
  if (custom.length === 0) {
    return [...builtIn, add];
  }
  return [
    { label: 'Built in', options: builtIn },
    {
      label: 'Your search engines',
      options: custom.map((engine) => ({
        value: engine.id,
        label: engine.name,
        testId: `settings-browser-search-engine-option-${engine.id}`,
      })),
    },
    add,
  ];
}

export function BrowserSearchEngineRows(): JSX.Element {
  const {
    value: stored,
    current,
    loadFailure,
    save: saveStored,
    saving,
  } = useStoredPreference(
    selectSearchPreferences,
    'settings-browser-search-engine-load',
  );
  const customSearchEngines =
    stored?.inAppBrowserCustomSearchEngines ?? NO_ENGINES;
  const activeEngine =
    stored === null
      ? null
      : selectActiveSearchEngine({
          searchEngineId: stored.inAppBrowserSearchEngineId,
          customSearchEngines: stored.inAppBrowserCustomSearchEngines,
        });
  const applySearchPreferences = useBrowserStore(
    (state) => state.applySearchPreferences,
  );
  useEffect(() => {
    if (stored !== null) applySearchPreferences(stored);
  }, [applySearchPreferences, stored]);
  const [saveError, setSaveError] = useState<InlineFailure | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [urlTemplate, setUrlTemplate] = useState('');
  const [addError, setAddError] = useState<string | null>(null);

  const save = useCallback(
    (change: (held: SearchPreferences) => SearchPreferences): void => {
      const held = current();
      if (held === null) return;
      const next = change(held);
      setSaveError(null);
      void saveStored(next, next).then((result) => {
        if (result.saved) return;
        if (result.error === null) {
          setSaveError({ error: SAVE_FAILED });
          return;
        }
        const appError = toAppError(resolveClientAppError(result.error));
        if (appError) setSaveError(inlineFailure(appError, SAVE_FAILED));
      });
    },
    [current, saveStored],
  );

  const closeAdd = useCallback((): void => {
    setAdding(false);
    setName('');
    setUrlTemplate('');
    setAddError(null);
  }, []);

  const handleChoose = useCallback(
    (id: string): void => {
      if (id === ADD_ENGINE_VALUE) {
        setAdding(true);
        return;
      }
      save((held) => ({ ...held, inAppBrowserSearchEngineId: id }));
    },
    [save],
  );

  const handleAdd = useCallback((): void => {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setAddError('Enter a name.');
      return;
    }
    if (trimmedName.length > MAX_BROWSER_SEARCH_ENGINE_NAME_LENGTH) {
      setAddError('Enter a shorter name.');
      return;
    }
    const templateError = browserSearchUrlTemplateError(urlTemplate);
    if (templateError !== null) {
      setAddError(templateError);
      return;
    }
    const id = `custom-${crypto.randomUUID()}`;
    const engine = { id, name: trimmedName, urlTemplate: urlTemplate.trim() };
    save((held) => ({
      inAppBrowserSearchEngineId: id,
      inAppBrowserCustomSearchEngines: [
        ...held.inAppBrowserCustomSearchEngines,
        engine,
      ],
    }));
    closeAdd();
  }, [closeAdd, name, save, urlTemplate]);

  const handleDelete = useCallback(
    (id: string): void => {
      save((held) => ({
        inAppBrowserSearchEngineId:
          id === held.inAppBrowserSearchEngineId
            ? DEFAULT_BROWSER_SEARCH_ENGINE_ID
            : held.inAppBrowserSearchEngineId,
        inAppBrowserCustomSearchEngines:
          held.inAppBrowserCustomSearchEngines.filter(
            (engine) => engine.id !== id,
          ),
      }));
    },
    [save],
  );

  const atLimit =
    customSearchEngines.length >= MAX_CUSTOM_BROWSER_SEARCH_ENGINES;

  return (
    <>
      <SettingsRow
        label="Search engine"
        htmlFor="settings-browser-search-engine-select"
        description={
          loadFailure === null ? (
            'Used in the address bar.'
          ) : (
            <SettingsRowFailureText failure={loadFailure} />
          )
        }
        dataTestId="settings-browser-search-engine"
        control={
          <>
            {loadFailure === null ? null : (
              <SettingsRowFailureActions failure={loadFailure} />
            )}
            <SettingsSelect
              id="settings-browser-search-engine-select"
              data-testid="settings-browser-search-engine-select"
              options={engineOptions(customSearchEngines, !atLimit)}
              value={activeEngine === null ? null : activeEngine.id}
              placeholder=""
              disabled={activeEngine === null || saving}
              onValueChange={handleChoose}
            />
          </>
        }
      >
        <DesktopErrorBanner
          errorSource="settings-browser-search-engine-save-error"
          className=""
          error={saveError?.error}
          {...(saveError?.details === undefined
            ? {}
            : { details: saveError.details })}
          onDismiss={(): void => setSaveError(null)}
          testId="settings-browser-search-engine-save-error"
        />
      </SettingsRow>
      {customSearchEngines.map((engine) => (
        <SettingsListItemRow
          key={engine.id}
          label={engine.name}
          description={
            <span className="font-mono break-all">{engine.urlTemplate}</span>
          }
          dataTestId={`settings-browser-custom-search-engine-${engine.id}`}
          onRemove={(): void => handleDelete(engine.id)}
          removeLabel={`Remove ${engine.name}`}
          removeDisabled={saving}
        />
      ))}
      {adding && (
        <DialogModal
          title="Add search engine"
          maxWidth="md"
          onClose={closeAdd}
          dataTestId="settings-browser-custom-search-engines"
          footer={
            <>
              <Button size="compact" onClick={closeAdd}>
                Cancel
              </Button>
              <Button
                size="compact"
                variant="primary"
                data-testid="settings-browser-search-engine-add"
                disabled={saving || atLimit}
                onClick={handleAdd}
              >
                Add search engine
              </Button>
            </>
          }
        >
          <FormField label="Name" id="settings-browser-search-engine-name">
            <SettingsTextField
              id="settings-browser-search-engine-name"
              type="text"
              width="full"
              autoFocus
              value={name}
              placeholder="My search engine"
              data-testid="settings-browser-search-engine-name"
              onChange={(event): void => {
                setName(event.target.value);
                setAddError(null);
              }}
            />
          </FormField>
          <FormField
            label="URL"
            id="settings-browser-search-engine-url"
            description="Put %s where the search words go."
          >
            <SettingsTextField
              id="settings-browser-search-engine-url"
              type="text"
              width="full"
              mono
              spellCheck={false}
              value={urlTemplate}
              placeholder="https://example.com/search?q=%s"
              aria-invalid={addError !== null}
              aria-describedby={
                addError === null
                  ? undefined
                  : 'settings-browser-search-engine-error'
              }
              data-testid="settings-browser-search-engine-url"
              onChange={(event): void => {
                setUrlTemplate(event.target.value);
                setAddError(null);
              }}
              onKeyDown={(event): void => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleAdd();
                }
              }}
            />
          </FormField>
          {addError !== null && (
            <FieldError
              id="settings-browser-search-engine-error"
              announce
              data-testid="settings-browser-search-engine-error"
            >
              {addError}
            </FieldError>
          )}
          {atLimit && (
            <Notice intent="neutral">
              {`You can add up to ${MAX_CUSTOM_BROWSER_SEARCH_ENGINES} search engines.`}
            </Notice>
          )}
        </DialogModal>
      )}
    </>
  );
}

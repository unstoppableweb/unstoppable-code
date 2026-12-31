'use client';

import type { JSX, ReactNode } from 'react';
import {
  Button,
  Divider,
  FormField,
  Heading,
  SettingsRowsRow,
  Stack,
  Surface,
  TextInput,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import type { ModelGatewayModel } from '@canopy/protocol';
import { joinClassNames } from './settings/join-class-names';

/**
 * The AI gateway card's three panels, drawn by the loaded card and, with an
 * empty gateway, by its loading state. Light so the organization Settings
 * route skeleton can draw them before the page's sections load.
 */

/** The gateway fields exactly as the server last confirmed them. */
export interface ModelGatewayState {
  enabled: boolean;
  baseUrl: string;
  models: ModelGatewayModel[];
  enforced: boolean;
  promptCachePassthrough: boolean;
}

export const EMPTY_MODEL_GATEWAY: ModelGatewayState = {
  enabled: false,
  baseUrl: '',
  models: [],
  enforced: false,
  promptCachePassthrough: true,
};

export interface ModelGatewayPanelsProps {
  readonly gateway: ModelGatewayState;
  readonly baseUrlDraft: string;
  readonly baseUrlChanged: boolean;
  /** Set while a save runs, which holds every control. */
  readonly saving: boolean;
  readonly canAddModel: boolean;
  readonly addOpen: boolean;
  /** The host's replay-privacy class for the URL field. */
  readonly privacyMask?: string;
  readonly onEnabledChange: (next: boolean) => void;
  readonly onEnforcedChange: (next: boolean) => void;
  readonly onPromptCacheChange: (next: boolean) => void;
  readonly onBaseUrlDraftChange: (value: string) => void;
  readonly onBaseUrlSave: () => void;
  readonly onAddOpen: () => void;
  /** The model list, the add form and the limit note, under the header. */
  readonly models?: ReactNode;
}

/**
 * Three panels, in the order the admin has to think about them: whether
 * traffic moves at all, where it goes, and what it may ask for. Everything
 * below the first panel is configuration for a route that only the first
 * panel can switch on.
 */
export function ModelGatewayPanels({
  gateway,
  baseUrlDraft,
  baseUrlChanged,
  saving,
  canAddModel,
  addOpen,
  privacyMask = '',
  onEnabledChange,
  onEnforcedChange,
  onPromptCacheChange,
  onBaseUrlDraftChange,
  onBaseUrlSave,
  onAddOpen,
  models,
}: ModelGatewayPanelsProps): JSX.Element {
  const canEnableGateway =
    gateway.baseUrl.length > 0 && gateway.models.length > 0;
  const onlyRouteLocked = !gateway.enforced && !gateway.enabled;
  return (
    <div className="flex flex-col gap-3">
      <Surface gap="item" variant="subtle" padding="default">
        <Stack gap="inline">
          <SettingsRowsRow
            label="Route member traffic through your gateway"
            description="Members add their own gateway key in desktop settings."
            control={
              <ToggleSwitch
                label="Route member traffic through your gateway"
                checked={gateway.enabled}
                disabled={saving || (!gateway.enabled && !canEnableGateway)}
                dataTestId="enforce-member-model-gateway-checkbox"
                onChange={onEnabledChange}
              />
            }
          />

          {!gateway.enabled && !canEnableGateway ? (
            <p className="text-xs fg-secondary">
              Add a gateway URL and one model to turn this on.
            </p>
          ) : null}
        </Stack>
        <div>
          <Divider />
          <div className={`pt-3 ${onlyRouteLocked ? 'opacity-60' : ''}`}>
            <SettingsRowsRow
              label="Make this the only route"
              description="Members can't use their own provider sign-ins or hosted credits."
              control={
                <ToggleSwitch
                  label="Make this the only route"
                  checked={gateway.enforced}
                  disabled={saving || onlyRouteLocked}
                  dataTestId="model-gateway-enforced-checkbox"
                  onChange={onEnforcedChange}
                />
              }
            />
          </div>
        </div>
      </Surface>

      <Surface gap="item" variant="outline" padding="default">
        <FormField
          id="model-gateway-base-url"
          label="Gateway URL"
          description={
            <>
              The HTTPS base serving{' '}
              <code className="font-mono">/v1/messages</code> and{' '}
              <code className="font-mono">/v1/responses</code>
            </>
          }
        >
          {(control) => (
            <div className="flex gap-2">
              <div className={joinClassNames('min-w-0 flex-1', privacyMask)}>
                <TextInput
                  {...control}
                  density="settings"
                  mono
                  type="url"
                  value={baseUrlDraft}
                  disabled={saving}
                  placeholder="https://gateway.example.com"
                  data-testid="model-gateway-base-url-input"
                  onChange={(event) => onBaseUrlDraftChange(event.target.value)}
                />
              </div>
              <Button
                type="button"
                variant="secondary"
                size="compact"
                disabled={saving || !baseUrlChanged}
                data-testid="model-gateway-base-url-save"
                onClick={onBaseUrlSave}
              >
                Save
              </Button>
            </div>
          )}
        </FormField>
        <div>
          <Divider />
          <div className="pt-3">
            <SettingsRowsRow
              label="Gateway supports prompt caching"
              description="Most of the savings come from caching. Turn it off only if your gateway rejects cache markers."
              control={
                <ToggleSwitch
                  label="Gateway supports prompt caching"
                  checked={gateway.promptCachePassthrough}
                  disabled={saving}
                  dataTestId="model-gateway-prompt-cache-checkbox"
                  onChange={onPromptCacheChange}
                />
              }
            />
          </div>
        </div>
      </Surface>

      <Surface variant="outline" data-testid="model-gateway-models-panel">
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <Heading level={3} variant="title">
            Models
            {gateway.models.length > 0 ? ` (${gateway.models.length})` : ''}
          </Heading>
          {canAddModel && !addOpen ? (
            <Button
              type="button"
              variant="secondary"
              size="compact"
              disabled={saving}
              data-testid="model-gateway-add-model-toggle"
              onClick={onAddOpen}
            >
              Add model
            </Button>
          ) : null}
        </div>

        {gateway.models.length === 0 && !addOpen ? (
          <div>
            <Divider />
            <p
              className="px-4 py-5 text-center text-xs fg-secondary"
              data-testid="model-gateway-models-empty"
            >
              Add a model so your members have something to pick.
            </p>
          </div>
        ) : null}
        {models}
      </Surface>
    </div>
  );
}

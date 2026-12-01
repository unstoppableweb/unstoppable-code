'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import type { CuratedMcpUrlOption } from '@canopy/protocol/mcp-catalog';
import {
  Button,
  FormField,
  DialogModal,
  McpSignInPendingActions,
  Select,
  StatusLabel,
  TextInput,
} from '@canopy/ui-shared/components';
import { mcpConnectErrorCodeTitle } from '@canopy/ui-shared/lib';
import {
  AccountMcpClientFields,
  type AccountMcpConnectionRowState,
} from '../chat/AccountMcpConnection';
import {
  coworkMcpAuthRequirement,
  coworkMcpServerState,
  type CoworkMcpAuthRequirement,
} from './cowork-mcp-manage-rows';
import type {
  CoworkMcpServerItem,
  CoworkMcpServersModel,
} from './use-cowork-mcp-servers';

/** Why the step opened: each starts a sign-in, or turns on a server. */
export type CoworkMcpSignInStepMode =
  | 'turn_on'
  | 'reconnect'
  | 'switch_account'
  | 'change_endpoint';

export interface CoworkMcpSignInStep {
  readonly key: string;
  readonly mode: CoworkMcpSignInStepMode;
}

export const COWORK_MCP_SIGN_IN_WAITING_TITLE =
  'Finish signing in with your browser';

export function coworkMcpSignInStepTitle(
  mode: CoworkMcpSignInStepMode,
  name: string,
  auth: CoworkMcpAuthRequirement,
): string {
  switch (mode) {
    case 'turn_on':
      return auth === 'none' ? `Turn on ${name}` : `Sign in to ${name}`;
    case 'reconnect':
      return auth === 'none' ? `Reconnect ${name}` : `Sign in to ${name} again`;
    case 'switch_account':
      return `Switch ${name} account`;
    case 'change_endpoint':
      return `Change ${name} endpoint`;
  }
}

export function coworkMcpSignInStepIntro(
  mode: CoworkMcpSignInStepMode,
  name: string,
  auth: CoworkMcpAuthRequirement,
  on: boolean,
): string {
  switch (mode) {
    case 'turn_on':
      return auth === 'none'
        ? `Chats can use ${name} once it's on.`
        : `${name} needs you to sign in before chats can use it. It turns on once you're done.`;
    case 'reconnect':
      return auth === 'none'
        ? `${name} needs reconnecting. Reconnect to keep using it in chats.`
        : `Your ${name} sign-in expired. Sign in again to keep using it in chats.`;
    case 'switch_account':
      // Signing in again does not turn a server on.
      return on
        ? `Sign in with a different ${name} account. Chats use it once you're done.`
        : `Sign in with a different ${name} account. It stays off until you turn it on.`;
    case 'change_endpoint':
      return 'Your sign-in belongs to one endpoint, so changing it means signing in again.';
  }
}

function endpointHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** "EU2 · Europe (Stockholm)", or the host when the catalog has no description. */
function endpointOptionLabel(option: CuratedMcpUrlOption): string {
  return `${option.label} · ${option.description ? option.description : endpointHost(option.url)}`;
}

export interface CoworkMcpSignInStepDialogProps {
  readonly model: CoworkMcpServersModel;
  readonly item: CoworkMcpServerItem;
  readonly mode: CoworkMcpSignInStepMode;
  readonly onClose: () => void;
}

function continueLabel(
  auth: CoworkMcpAuthRequirement,
  busy: boolean,
  name: string,
): string {
  if (auth === 'none') return busy ? 'Turning on…' : 'Turn on';
  return busy ? 'Opening sign-in…' : `Continue to ${name}`;
}

interface EndpointFieldProps {
  readonly name: string;
  readonly options: readonly CuratedMcpUrlOption[];
  readonly value: string;
  readonly onChange: (url: string) => void;
  readonly selectRef: RefObject<HTMLButtonElement | null>;
}

/** The CAN-3574 endpoint choice, as one dropdown instead of a radio list. */
function EndpointField({
  name,
  options,
  value,
  onChange,
  selectRef,
}: EndpointFieldProps): JSX.Element {
  const id = useId();
  return (
    <FormField
      label="Endpoint"
      id={id}
      description={`Choose the endpoint your ${name} account uses.`}
    >
      {/* The dialog's first focus lands on the dropdown's trigger. */}
      <Select
        ref={selectRef}
        id={id}
        placeholder="Choose an endpoint"
        options={options.map((option) => ({
          value: option.url,
          label: endpointOptionLabel(option),
        }))}
        value={value === '' ? null : value}
        onValueChange={onChange}
        data-testid="cowork-mcp-sign-in-step-endpoint"
        className="min-w-0"
      />
    </FormField>
  );
}

interface WaitingProps {
  readonly name: string;
  readonly authorizationUrl: string;
  readonly onCancel: () => void;
}

function Waiting({
  name,
  authorizationUrl,
  onCancel,
}: WaitingProps): JSX.Element {
  return (
    <div className="flex flex-col gap-4 px-6 pb-6 pt-2">
      <p className="text-s fg-secondary">
        {`${name} sign-in opened in a new tab. This updates when you're done.`}
      </p>
      <div className="flex justify-end gap-2">
        <McpSignInPendingActions
          authorizationUrl={authorizationUrl}
          onCancel={onCancel}
          dataTestId="cowork-mcp-sign-in-step-pending"
        />
      </div>
    </div>
  );
}

function needsInput(row: AccountMcpConnectionRowState): boolean {
  return row.needsToken || row.clientSetup !== null || row.needsEndpoint;
}

/**
 * What a sign-in needs before it leaves the page (the endpoint, the user's
 * own OAuth app, an access token), then its wait in another tab. It closes
 * once the start needs nothing more from the user: the server is on, the
 * sign-in finished, or the user stopped waiting.
 */
export function CoworkMcpSignInStepDialog({
  model,
  item,
  mode,
  onClose,
}: CoworkMcpSignInStepDialogProps): JSX.Element | null {
  const id = useId();
  // Only Change endpoint shows the stored endpoint; a start shows the
  // endpoint it will send, which is what lets it continue.
  const [endpointUrl, setEndpointUrl] = useState((): string =>
    mode === 'change_endpoint'
      ? (item.endpoint?.url ?? '')
      : (model.rowState(item)?.endpointUrl ?? ''),
  );
  const [submitted, setSubmitted] = useState(false);
  const selectRef = useRef<HTMLButtonElement | null>(null);
  const tokenId = useId();
  const continueRef = useRef<HTMLButtonElement | null>(null);
  const row = model.rowState(item);
  const error = model.rowError(item)?.message ?? row?.error ?? null;
  const settled =
    submitted &&
    row !== undefined &&
    !row.busy &&
    !row.pending &&
    !needsInput(row) &&
    error === null;

  useEffect(() => {
    if (settled) onClose();
  }, [onClose, settled]);

  if (row === undefined) return null;
  const name = item.displayName;
  const auth = coworkMcpAuthRequirement(item);
  const options = item.target.endpointOptions ?? [];
  const showEndpoint =
    options.length > 1 &&
    (mode === 'change_endpoint' ||
      item.target.endpointChoiceRequired === true ||
      row.needsEndpoint);
  const canContinue =
    row.canStart &&
    item.toggling !== true &&
    (!showEndpoint || options.some((option) => option.url === endpointUrl)) &&
    // Changing the endpoint means picking another one.
    (mode !== 'change_endpoint' || endpointUrl !== item.endpoint?.url);
  const handleContinue = (): void => {
    const credentials = showEndpoint ? { endpointUrl } : undefined;
    setSubmitted(true);
    if (mode === 'turn_on') model.turnOn(item, credentials);
    else model.connect(item, credentials);
  };

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title={
        row.pending
          ? COWORK_MCP_SIGN_IN_WAITING_TITLE
          : coworkMcpSignInStepTitle(mode, name, auth)
      }
      titleId={`${id}-title`}
      maxWidth="md"
      dataTestId="cowork-mcp-sign-in-step"
      trapFocus
      initialFocusRef={showEndpoint ? selectRef : continueRef}
    >
      {row.authorizationUrl !== null ? (
        <Waiting
          name={name}
          authorizationUrl={row.authorizationUrl}
          onCancel={(): void => model.cancelAuthorization(item.key)}
        />
      ) : (
        <div className="flex flex-col gap-4 px-6 pb-6 pt-2">
          <p className="text-s fg-secondary">
            {coworkMcpSignInStepIntro(
              mode,
              name,
              auth,
              coworkMcpServerState(item).on,
            )}
          </p>
          {showEndpoint && (
            <EndpointField
              name={name}
              options={options}
              value={endpointUrl}
              selectRef={selectRef}
              onChange={(url): void => {
                setEndpointUrl(url);
                model.setEndpoint(item.key, url);
              }}
            />
          )}
          <AccountMcpClientFields
            serverName={name}
            row={row}
            onChange={(draft): void => model.setOAuthClient(item.key, draft)}
          />
          {row.needsToken && (
            <FormField label="Access token" id={tokenId}>
              <TextInput
                id={tokenId}
                type="password"
                autoComplete="off"
                value={row.bearerToken}
                onChange={(event): void =>
                  model.setBearerToken(item.key, event.target.value)
                }
                data-testid="cowork-mcp-sign-in-step-token"
              />
            </FormField>
          )}
          {error !== null && (
            <p
              role="status"
              title={mcpConnectErrorCodeTitle(row.errorCode)}
              className="text-xs"
              data-testid="cowork-mcp-sign-in-step-error"
            >
              <StatusLabel>{error}</StatusLabel>
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="md" onClick={onClose}>
              Cancel
            </Button>
            <Button
              ref={continueRef}
              variant="primary"
              size="md"
              disabled={!canContinue}
              onClick={handleContinue}
              data-testid="cowork-mcp-sign-in-step-continue"
            >
              {continueLabel(auth, row.busy, name)}
            </Button>
          </div>
        </div>
      )}
    </DialogModal>
  );
}

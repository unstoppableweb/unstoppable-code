'use client';

import { useRef, useState, type FormEvent, type JSX } from 'react';
import {
  Button,
  DialogModal,
  McpSignInPendingActions,
  McpSignInPendingStatus,
  Notice,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  checkCustomMcpHeaders,
  CUSTOM_MCP_NAME_MAX_LENGTH,
  CUSTOM_MCP_URL_EXAMPLE,
  CUSTOM_MCP_URL_MAX_LENGTH,
  CustomMcpAdvanced,
  CustomMcpField,
  CustomMcpHeaderRowsEditor,
  CustomMcpServerFields,
  CustomMcpServerPlacement,
  customMcpAdvancedHint,
  customMcpNameProblem,
  customMcpUrlProblem,
  prefilledCustomMcpName,
  useCustomMcpHeaderRows,
  type CreatedCustomItem,
} from '@canopy/ui-app/capability';
import {
  McpConnectFailureText,
  mcpConnectFailure,
  useAccountMcpConnectionStart,
  type AccountMcpConnectionTarget,
  type AccountMcpStartCredentials,
  type McpConnectFailure,
} from '@/components/remote-control/chat/AccountMcpConnection';

interface FieldErrors {
  url?: string;
  name?: string;
}

interface SubmitFailure {
  intent: 'attention' | 'destructive';
  title?: string;
  message: string | McpConnectFailure;
}

/**
 * A custom server that registers no OAuth clients connects with an access
 * token here; the broker never stores a client secret for a custom URL.
 */
const CLIENT_REGISTRATION_UNAVAILABLE_CODES: ReadonlySet<string | null> =
  new Set(['registration_unavailable', 'client_credentials_required']);

/**
 * A custom server whose registration takes approved apps only: an app
 * registered with its provider would sign in, but the broker never stores a
 * client secret for a custom URL, so an access token is the way in here.
 */
const REGISTRATION_REFUSED_FAILURE: SubmitFailure = {
  intent: 'attention',
  title: 'This server only lets approved apps sign in.',
  message: 'Connect with an access token instead.',
};

function submitFailure(code: string | null): SubmitFailure {
  switch (code) {
    case 'registration_unavailable':
    case 'client_credentials_required':
      return {
        intent: 'attention',
        title: 'This server doesn’t support automatic client registration.',
        message: 'Connect with an access token instead.',
      };
    case 'connection_limit_reached':
      return {
        intent: 'destructive',
        title: 'Couldn’t add the server.',
        message:
          'Your account already has 32 custom servers. Disconnect one to add another.',
      };
    case 'invalid_headers':
      return {
        intent: 'destructive',
        title: 'Couldn’t add the server.',
        message: 'Your account couldn’t store these headers. Check them.',
      };
    case 'discovery_failed':
      return {
        intent: 'destructive',
        title: 'Couldn’t reach an MCP server at this URL.',
        message: 'Check the URL, or add an access token.',
      };
    default:
      return { intent: 'destructive', message: mcpConnectFailure(code) };
  }
}

const TARGET_KEY = 'custom-mcp-add';
const BASE_TARGET: AccountMcpConnectionTarget = {
  key: TARGET_KEY,
  serverKey: '',
  configId: 'default',
  connectionState: 'not_connected',
};
const TARGETS: readonly AccountMcpConnectionTarget[] = [BASE_TARGET];

interface RemoteControlAddCustomMcpDialogProps {
  /** Re-reads the account's connections; the new row appears through it. */
  onRefresh: () => Promise<void>;
  onClose: () => void;
  /** Names the server a direct connect added, so its detail can open. */
  onCreated?: (server: CreatedCustomItem) => void;
}

/**
 * Adds a custom MCP server to the account from the web Marketplace
 * (REG-3009). It creates a CUSTOM account connection through the same start
 * flow the connection panel uses, so it is usable from cloud chats and the
 * paired desktop alike. Custom servers without dynamic client registration
 * connect with an access token: the broker only accepts a supplied OAuth
 * client for catalog-pinned issuers.
 */
export function RemoteControlAddCustomMcpDialog({
  onRefresh,
  onClose,
  onCreated,
}: RemoteControlAddCustomMcpDialogProps): JSX.Element {
  const connection = useAccountMcpConnectionStart(TARGETS, onRefresh);
  const row = connection.stateFor(BASE_TARGET);
  const nameRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const headers = useCustomMcpHeaderRows();
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [token, setToken] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<SubmitFailure | null>(null);
  const busy = row.busy;
  const filledHeaders = headers.rows.filter(
    (header) => header.name.trim() !== '' || header.value.trim() !== '',
  ).length;

  const credentials: AccountMcpStartCredentials =
    token.trim() === '' ? {} : { bearerToken: token };

  const prefillName = (): void => {
    const prefilled = prefilledCustomMcpName(
      name,
      nameTouched,
      url,
      CUSTOM_MCP_NAME_MAX_LENGTH,
    );
    if (prefilled === null) return;
    setName(prefilled);
    setErrors((current) => ({ ...current, name: undefined }));
  };

  /** Advanced stays mounted, but a closed body cannot take focus yet. */
  const focusInAdvanced = (focus: () => void): void => {
    setAdvancedOpen(true);
    requestAnimationFrame(focus);
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const next: FieldErrors = {
      url: customMcpUrlProblem(url) ?? undefined,
      name: customMcpNameProblem(name) ?? undefined,
    };
    const headersCheck = checkCustomMcpHeaders(headers.rows);
    setErrors(next);
    headers.show(headersCheck);
    setFailure(null);
    if (next.url || next.name) return;
    if (
      Object.keys(headersCheck.rowErrors).length > 0 ||
      headersCheck.error !== null
    ) {
      focusInAdvanced(() => headers.focusProblem(headersCheck));
      return;
    }
    const outcome = await connection.start(
      {
        ...BASE_TARGET,
        customUrl: url.trim(),
        displayName: name.trim(),
        headers: headersCheck.headers,
      },
      credentials,
    );
    switch (outcome.kind) {
      case 'connected':
        onClose();
        if (outcome.server)
          onCreated?.({
            kind: 'mcp-server',
            serverId: outcome.server.serverKey,
            configId: outcome.server.configId,
          });
        return;
      case 'authorizing':
        return;
      case 'token_required':
        setFailure(submitFailure(null));
        return;
      case 'client_required':
        setFailure(
          outcome.clientSetup.registrationRefused === true
            ? REGISTRATION_REFUSED_FAILURE
            : submitFailure('client_credentials_required'),
        );
        focusInAdvanced(() => tokenRef.current?.focus());
        return;
      case 'failed':
        if (outcome.code === 'invalid_url') {
          setErrors({
            url: `Enter a public HTTPS URL, like ${CUSTOM_MCP_URL_EXAMPLE}.`,
          });
          urlRef.current?.focus();
          return;
        }
        if (
          outcome.code === 'invalid_headers' &&
          headers.refuse(
            outcome.header,
            'Your account couldn’t store this header. Check its name and value.',
          )
        ) {
          setAdvancedOpen(true);
          return;
        }
        setFailure(submitFailure(outcome.code));
        if (CLIENT_REGISTRATION_UNAVAILABLE_CODES.has(outcome.code))
          focusInAdvanced(() => tokenRef.current?.focus());
    }
  };

  if (row.authorizationUrl !== null)
    return (
      <DialogModal
        onClose={onClose}
        title="Add custom MCP server"
        maxWidth="md"
        headerBorder={false}
        dataTestId="remote-control-add-custom-mcp-dialog"
        trapFocus
      >
        <div className="flex flex-col gap-5">
          <div
            className="flex flex-col gap-1 text-s"
            data-testid="remote-control-add-custom-mcp-authorizing"
          >
            <p className="font-medium fg-primary">
              <McpSignInPendingStatus />
            </p>
            <p className="fg-secondary">
              The server appears in your list once you approve access in the new
              tab.
            </p>
          </div>
          <div className="flex items-center justify-end gap-2">
            <McpSignInPendingActions
              authorizationUrl={row.authorizationUrl}
              onCancel={onClose}
              cancelLabel="Done"
              dataTestId="remote-control-add-custom-mcp-sign-in"
            />
          </div>
        </div>
      </DialogModal>
    );

  return (
    <DialogModal
      onClose={onClose}
      title="Add custom MCP server"
      maxWidth="md"
      headerBorder={false}
      dataTestId="remote-control-add-custom-mcp-dialog"
      trapFocus
      initialFocusRef={nameRef}
    >
      <form
        noValidate
        className="flex flex-col gap-5"
        onSubmit={(event) => void submit(event)}
      >
        <CustomMcpServerFields
          name={{
            id: 'remote-control-add-custom-mcp-name',
            label: 'Name',
            testId: 'remote-control-add-custom-mcp-name',
            value: name,
            onChange: (value) => {
              setName(value);
              setNameTouched(true);
              setErrors((current) => ({ ...current, name: undefined }));
            },
            error: errors.name,
            inputProps: {
              ref: nameRef,
              type: 'text',
              autoComplete: 'off',
              maxLength: CUSTOM_MCP_NAME_MAX_LENGTH,
            },
          }}
          url={{
            id: 'remote-control-add-custom-mcp-url',
            label: 'Server URL',
            testId: 'remote-control-add-custom-mcp-url',
            value: url,
            onChange: (value) => {
              setUrl(value);
              setErrors((current) => ({ ...current, url: undefined }));
            },
            error: errors.url,
            inputProps: {
              ref: urlRef,
              type: 'url',
              inputMode: 'url',
              autoComplete: 'off',
              spellCheck: false,
              placeholder: CUSTOM_MCP_URL_EXAMPLE,
              maxLength: CUSTOM_MCP_URL_MAX_LENGTH,
              onBlur: prefillName,
              mono: true,
            },
          }}
        />
        <CustomMcpAdvanced
          open={advancedOpen}
          onOpenChange={setAdvancedOpen}
          hint={customMcpAdvancedHint([
            token.trim() !== '' && 'Access token added',
            filledHeaders === 1 && '1 header',
            filledHeaders > 1 && `${String(filledHeaders)} headers`,
          ])}
          dataTestId="remote-control-add-custom-mcp-advanced"
        >
          <CustomMcpField
            id="remote-control-add-custom-mcp-token"
            label="Access token"
            hint="Optional. Leave it empty to sign in through the server instead."
          >
            {(describedBy) => (
              <TextInput
                ref={tokenRef}
                id="remote-control-add-custom-mcp-token"
                type="password"
                autoComplete="off"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                aria-describedby={describedBy}
                data-testid="remote-control-add-custom-mcp-token"
              />
            )}
          </CustomMcpField>
          <fieldset
            className="flex flex-col gap-2"
            aria-describedby="portal-add-custom-mcp-headers-hint"
          >
            <legend className="text-s font-medium fg-primary">Headers</legend>
            <p
              id="portal-add-custom-mcp-headers-hint"
              className="text-xs fg-secondary"
            >
              Optional. Sent to the server with every request and stored in your
              account.
            </p>
            <CustomMcpHeaderRowsEditor
              headers={headers}
              testIdPrefix="remote-control-add-custom-mcp"
            />
          </fieldset>
        </CustomMcpAdvanced>
        {failure && (
          <Notice
            errorSource="remote-control-add-custom-mcp-error"
            intent={failure.intent}
            title={failure.title}
            data-testid="remote-control-add-custom-mcp-error"
          >
            {typeof failure.message === 'string' ? (
              failure.message
            ) : (
              <McpConnectFailureText failure={failure.message} />
            )}
          </Notice>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="min-w-0 flex-1">
            <CustomMcpServerPlacement
              placement="account"
              hasHeaders={filledHeaders > 0}
              hasToken={token.trim() !== ''}
            />
          </div>
          <Button type="button" variant="secondary" size="md" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            aria-disabled={busy || undefined}
            data-testid="remote-control-add-custom-mcp-submit"
          >
            {busy ? 'Adding…' : 'Add server'}
          </Button>
        </div>
      </form>
    </DialogModal>
  );
}

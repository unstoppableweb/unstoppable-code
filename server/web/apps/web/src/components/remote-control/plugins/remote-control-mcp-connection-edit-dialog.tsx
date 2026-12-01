'use client';

import { useRef, useState, type FormEvent, type JSX } from 'react';
import type {
  AccountMcpConnection,
  UpdateAccountMcpConnectionRequest,
} from '@canopy/protocol/mcp-servers';
import {
  Button,
  DialogModal,
  Notice,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  CUSTOM_MCP_NAME_MAX_LENGTH,
  CustomMcpField,
  CustomMcpHeaderRowsEditor,
  checkCustomMcpHeaders,
  customMcpNameProblem,
  customMcpUrlProblem,
  useCustomMcpHeaderRows,
} from '@canopy/ui-app/capability';
import { updateAccountMcpConnection } from '@/lib/cloud-client/mcp-connection-edit';

const TEST_ID = 'remote-control-mcp-connection-edit';
const URL_MAX_LENGTH = 4096;
const TOKEN_MAX_LENGTH = 16384;
const SAVE_FAILED = "Couldn't save changes.";

interface FieldErrors {
  name?: string;
  url?: string;
  token?: string;
}

interface SaveFailure {
  title?: string;
  message: string;
}

function saveFailure(code: string): SaveFailure {
  switch (code) {
    case 'connection_limit_reached':
      return {
        title: SAVE_FAILED,
        message:
          'Your account already has 32 custom servers. Disconnect one to reconnect this one.',
      };
    case 'invalid_headers':
      return {
        title: SAVE_FAILED,
        message: "Your account couldn't store these headers. Check them.",
      };
    case 'not_found':
      return { message: 'This server was removed. Refresh the list.' };
    default:
      return { message: "Couldn't save changes. Try again." };
  }
}

export interface RemoteControlMcpConnectionEditDialogProps {
  open: boolean;
  connection: AccountMcpConnection;
  onOpenChange: (open: boolean) => void;
  onSaved: (connection: AccountMcpConnection) => void;
}

/**
 * Edits one account MCP connection in place (REG-3015). Custom connections
 * can change their name, server URL, headers and access token; curated ones
 * only their access token. Stored header values and the full URL never come
 * back from the cloud, so those fields start empty and replace what is stored.
 */
export function RemoteControlMcpConnectionEditDialog(
  props: RemoteControlMcpConnectionEditDialogProps,
): JSX.Element | null {
  if (!props.open) return null;
  return <EditDialog key={props.connection.id} {...props} />;
}

function EditDialog({
  connection,
  onOpenChange,
  onSaved,
}: RemoteControlMcpConnectionEditDialogProps): JSX.Element {
  const custom = connection.kind === 'CUSTOM';
  const host = connection.upstreamHost;
  const nameRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const headers = useCustomMcpHeaderRows();
  const [name, setName] = useState(connection.displayName);
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [clearHeaders, setClearHeaders] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  const [busy, setBusy] = useState(false);

  const hasHeaderInput = headers.rows.some(
    (row) => row.name.trim() !== '' || row.value.trim() !== '',
  );
  const changed =
    (custom && name.trim() !== connection.displayName) ||
    url.trim() !== '' ||
    token.trim() !== '' ||
    hasHeaderInput ||
    clearHeaders;

  const close = (): void => {
    if (!busy) onOpenChange(false);
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy || !changed) return;
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    const trimmedToken = token.trim();
    const next: FieldErrors = custom
      ? {
          name: customMcpNameProblem(name) ?? undefined,
          url:
            trimmedUrl === ''
              ? undefined
              : (customMcpUrlProblem(url) ?? undefined),
        }
      : {};
    const headersCheck = checkCustomMcpHeaders(headers.rows);
    setErrors(next);
    headers.show(headersCheck);
    setFailure(null);
    if (next.name) {
      nameRef.current?.focus();
      return;
    }
    if (next.url) {
      urlRef.current?.focus();
      return;
    }
    if (headers.focusProblem(headersCheck)) return;
    const replacesHeaders = Object.keys(headersCheck.headers).length > 0;
    const request: UpdateAccountMcpConnectionRequest = {
      ...(custom && trimmedName !== connection.displayName
        ? { displayName: trimmedName }
        : {}),
      ...(custom && trimmedUrl !== '' ? { customUrl: trimmedUrl } : {}),
      ...(custom && (replacesHeaders || clearHeaders)
        ? { headers: replacesHeaders ? headersCheck.headers : {} }
        : {}),
      ...(trimmedToken === '' ? {} : { bearerToken: trimmedToken }),
    };
    setBusy(true);
    const result = await updateAccountMcpConnection(connection.id, request);
    setBusy(false);
    if (result.ok) {
      onSaved(result.connection);
      onOpenChange(false);
      return;
    }
    switch (result.code) {
      case 'invalid_url':
        setErrors({ url: 'Enter a public HTTPS URL.' });
        urlRef.current?.focus();
        return;
      case 'invalid_token':
        setErrors({ token: 'Check the access token and try again.' });
        tokenRef.current?.focus();
        return;
      case 'invalid_headers':
        if (
          headers.refuse(
            result.header,
            "Your account couldn't store this header. Check its name and value.",
          )
        )
          return;
        break;
    }
    setFailure(saveFailure(result.code));
  };

  const urlHint = host
    ? `Leave it empty to keep ${host}.`
    : 'Leave it empty to keep the current address.';

  return (
    <DialogModal
      onClose={close}
      title="Edit MCP server"
      maxWidth="md"
      headerBorder={false}
      dataTestId={`${TEST_ID}-dialog`}
      trapFocus
      initialFocusRef={custom ? nameRef : tokenRef}
      closeButtonDisabled={busy}
      closeOnBackdrop={!busy}
    >
      <form
        noValidate
        className="flex flex-col gap-5"
        onSubmit={(event) => void submit(event)}
      >
        {custom && (
          <>
            <CustomMcpField
              id={`${TEST_ID}-name`}
              label="Name"
              error={errors.name}
            >
              {(describedBy) => (
                <TextInput
                  ref={nameRef}
                  id={`${TEST_ID}-name`}
                  type="text"
                  autoComplete="off"
                  maxLength={CUSTOM_MCP_NAME_MAX_LENGTH}
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    setErrors((current) => ({ ...current, name: undefined }));
                  }}
                  aria-invalid={errors.name ? true : undefined}
                  aria-describedby={describedBy}
                  data-testid={`${TEST_ID}-name`}
                />
              )}
            </CustomMcpField>
            <CustomMcpField
              id={`${TEST_ID}-url`}
              label="Server URL"
              hint={urlHint}
              error={errors.url}
            >
              {(describedBy) => (
                <TextInput
                  ref={urlRef}
                  id={`${TEST_ID}-url`}
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    host ? `https://${host}/…` : 'https://mcp.example.com/mcp'
                  }
                  maxLength={URL_MAX_LENGTH}
                  value={url}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setErrors((current) => ({ ...current, url: undefined }));
                  }}
                  aria-invalid={errors.url ? true : undefined}
                  aria-describedby={describedBy}
                  data-testid={`${TEST_ID}-url`}
                  mono
                />
              )}
            </CustomMcpField>
            {url.trim() !== '' && token.trim() === '' && (
              <Notice intent="attention" data-testid={`${TEST_ID}-url-warning`}>
                Changing the URL signs you out. Sign in again after you save.
              </Notice>
            )}
          </>
        )}
        {!custom && (
          <div className="flex flex-col gap-1.5">
            <span className="text-s font-medium fg-primary">Name</span>
            <p
              className="text-s fg-secondary"
              data-testid={`${TEST_ID}-name-readonly`}
            >
              {connection.displayName}
            </p>
          </div>
        )}
        <CustomMcpField
          id={`${TEST_ID}-token`}
          label="Access token"
          hint={
            connection.authMode === 'BEARER'
              ? 'Leave it empty to keep the stored token.'
              : 'Optional. Connects with this token instead of signing in.'
          }
          error={errors.token}
        >
          {(describedBy) => (
            <TextInput
              ref={tokenRef}
              id={`${TEST_ID}-token`}
              type="password"
              autoComplete="off"
              placeholder={
                connection.authMode === 'BEARER' ? 'Stored' : 'Optional'
              }
              maxLength={TOKEN_MAX_LENGTH}
              value={token}
              onChange={(event) => {
                setToken(event.target.value);
                setErrors((current) => ({ ...current, token: undefined }));
              }}
              aria-invalid={errors.token ? true : undefined}
              aria-describedby={describedBy}
              data-testid={`${TEST_ID}-token`}
            />
          )}
        </CustomMcpField>
        {custom && (
          <fieldset
            className="flex flex-col gap-2"
            aria-describedby={`${TEST_ID}-headers-hint`}
          >
            <legend className="text-s font-medium fg-primary">Headers</legend>
            <p
              id={`${TEST_ID}-headers-hint`}
              className="text-xs fg-secondary"
              data-testid={`${TEST_ID}-headers-hint`}
            >
              {!connection.hasExtraHeaders
                ? 'Optional. Sent to the server with every request and stored in your account.'
                : clearHeaders
                  ? 'Stored headers are removed when you save.'
                  : 'Custom headers are stored. Add headers here to replace them.'}
            </p>
            {connection.hasExtraHeaders &&
              (clearHeaders ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="self-start"
                  onClick={() => setClearHeaders(false)}
                  data-testid={`${TEST_ID}-headers-keep`}
                >
                  Keep stored headers
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="self-start"
                  onClick={() => setClearHeaders(true)}
                  data-testid={`${TEST_ID}-headers-remove`}
                >
                  Remove stored headers
                </Button>
              ))}
            <CustomMcpHeaderRowsEditor
              headers={headers}
              testIdPrefix={TEST_ID}
            />
          </fieldset>
        )}
        {failure && (
          <Notice
            errorSource="edit-dialog-title"
            intent="destructive"
            title={failure.title}
            data-testid={`${TEST_ID}-error`}
          >
            {failure.message}
          </Notice>
        )}
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="md"
            onClick={close}
            data-testid={`${TEST_ID}-cancel`}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            disabled={!changed}
            aria-disabled={busy || undefined}
            data-testid={`${TEST_ID}-save`}
          >
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      </form>
    </DialogModal>
  );
}

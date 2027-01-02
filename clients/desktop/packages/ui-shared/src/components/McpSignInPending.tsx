import type { JSX } from 'react';
import { CloseIcon } from '../icons/AppIcons';
import { badgeClassName } from '../lib/badge';
import { Dot } from '../primitives/Badge';
import { Button } from '../primitives/Button';
import { ReservedLabel } from '../primitives/busy-layers';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { Tooltip } from '../primitives/Tooltip';

export const MCP_SIGN_IN_WAITING_LABEL = 'Waiting for login';
export const MCP_SIGN_IN_REOPEN_LABEL = 'Reopen login';
export const MCP_SIGN_IN_CANCEL_LABEL = 'Cancel login';

const WAITING_PILL_CLASS_NAME = badgeClassName('info', { withIcon: true });

interface McpSignInPendingStatusProps {
  variant?: 'inline' | 'pill' | 'row';
  serviceName?: string;
  dataTestId?: string;
}

export function McpSignInPendingStatus({
  variant = 'inline',
  serviceName,
  dataTestId,
}: McpSignInPendingStatusProps): JSX.Element {
  const accessibleLabel = serviceName
    ? `Waiting for ${serviceName} login`
    : undefined;
  if (variant === 'pill')
    return (
      <span
        role="status"
        className={WAITING_PILL_CLASS_NAME}
        aria-label={accessibleLabel}
        data-testid={dataTestId}
      >
        <LoadingSpinner decorative tone="active" />
        {MCP_SIGN_IN_WAITING_LABEL}
      </span>
    );
  return (
    <span
      role="status"
      className="flex items-center gap-2"
      aria-label={accessibleLabel}
      data-testid={dataTestId}
    >
      {variant === 'row' ? (
        <Dot tone="filter" data-testid={dataTestId && `${dataTestId}-dot`} />
      ) : (
        <LoadingSpinner decorative tone="active" />
      )}
      {MCP_SIGN_IN_WAITING_LABEL}
    </span>
  );
}

interface McpSignInPendingActionsProps {
  authorizationUrl: string;
  serviceName?: string;
  onCancel?: () => void;
  variant?: 'compact' | 'full';
  reopenVariant?: 'primary' | 'secondary';
  cancelLabel?: string;
  dataTestId?: string;
}

export function McpSignInPendingActions({
  authorizationUrl,
  serviceName,
  onCancel,
  variant = 'full',
  reopenVariant = 'primary',
  cancelLabel = 'Cancel',
  dataTestId = 'mcp-sign-in-pending',
}: McpSignInPendingActionsProps): JSX.Element {
  if (variant === 'compact')
    return (
      <span className="flex items-center gap-0.5 pointer-coarse:gap-2">
        <Button
          variant="secondary"
          size="compact"
          href={authorizationUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={
            serviceName
              ? `Reopen ${serviceName} login`
              : MCP_SIGN_IN_REOPEN_LABEL
          }
          data-testid={`${dataTestId}-reopen`}
        >
          Reopen
        </Button>
        {onCancel !== undefined && (
          <Tooltip label={MCP_SIGN_IN_CANCEL_LABEL}>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={
                serviceName
                  ? `Cancel ${serviceName} login`
                  : MCP_SIGN_IN_CANCEL_LABEL
              }
              onClick={onCancel}
              data-testid={`${dataTestId}-cancel`}
            >
              <CloseIcon size={12} aria-hidden="true" />
            </Button>
          </Tooltip>
        )}
      </span>
    );
  return (
    <>
      {onCancel !== undefined && (
        <Button
          variant="ghost"
          size="md"
          onClick={onCancel}
          data-testid={`${dataTestId}-cancel`}
        >
          {cancelLabel}
        </Button>
      )}
      <Button
        variant={reopenVariant}
        size="md"
        href={authorizationUrl}
        target="_blank"
        rel="noopener noreferrer"
        data-testid={`${dataTestId}-reopen`}
      >
        {MCP_SIGN_IN_REOPEN_LABEL}
      </Button>
    </>
  );
}

interface McpSignInPendingLineProps {
  authorizationUrl: string;
  serviceName?: string;
  onCancel?: () => void;
  dataTestId?: string;
}

export function McpSignInPendingLine({
  authorizationUrl,
  serviceName,
  onCancel,
  dataTestId,
}: McpSignInPendingLineProps): JSX.Element {
  return (
    <span
      role="status"
      className="pointer-events-auto flex min-w-0 items-center gap-1.5 pointer-coarse:gap-2"
      aria-label={serviceName ? `Waiting for ${serviceName} login` : undefined}
      data-testid={dataTestId}
    >
      <Tooltip label={MCP_SIGN_IN_REOPEN_LABEL} showOnTouch>
        <Button
          variant="secondary"
          size="compact"
          href={authorizationUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={
            serviceName
              ? `Reopen ${serviceName} login`
              : MCP_SIGN_IN_REOPEN_LABEL
          }
          data-testid={dataTestId && `${dataTestId}-reopen`}
        >
          <span className="grid place-items-center">
            <span className="invisible col-start-1 row-start-1">
              <ReservedLabel label="Reopen" />
            </span>
            <span className="col-start-1 row-start-1 inline-flex">
              <LoadingSpinner decorative />
            </span>
          </span>
        </Button>
      </Tooltip>
      {onCancel !== undefined && (
        <Tooltip label={MCP_SIGN_IN_CANCEL_LABEL}>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={
              serviceName
                ? `Cancel ${serviceName} login`
                : MCP_SIGN_IN_CANCEL_LABEL
            }
            onClick={onCancel}
            data-testid={dataTestId && `${dataTestId}-cancel`}
          >
            <CloseIcon size={12} aria-hidden="true" />
          </Button>
        </Tooltip>
      )}
    </span>
  );
}

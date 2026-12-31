'use client';

import { DigestSharedMarker } from '@canopy/ui-shared/components';

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  Button,
  CloseButton,
  copyTextToClipboard,
  Menu,
  PICKER_GAP,
  TextInput,
  CopyDetailsButton,
  ToggleSwitch,
  Heading,
} from '@canopy/ui-shared/components';
import {
  CopyIcon,
  RefreshIcon,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type {
  DigestProfileAudience,
  DigestProfileFeatureResponse,
} from '@canopy/protocol/settings';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';
import {
  SettingsConfirmDialog,
  useSettingsClient,
  useSettingsHost,
  useSettingsPrivacy,
} from '../host';
import {
  setDigestProfileFeature,
  updateDigestSharing,
  type DigestOwner,
  type DigestShareUpdate,
  type DigestShareUpdateResult,
} from './digest-api';
import { joinClassNames } from './digest-class-names';
import { Divider } from '@canopy/ui-shared/components';

export interface DigestShareControlsProps {
  owner: DigestOwner;
  digestId: string;
  initialSharePath: string;
  initialSharingEnabled: boolean;
  initialAudiences?: DigestProfileAudience[];
}

type PendingShareAction = 'disable-sharing' | 'rotate';

const SHARE_CONFIRMATIONS: Record<
  PendingShareAction,
  { title: string; message: string; confirmLabel: string }
> = {
  'disable-sharing': {
    title: 'Turn off sharing?',
    message:
      'This also replaces the share link. Anyone you have already sent it to will lose access, and turning sharing back on will not restore the old link.',
    confirmLabel: 'Turn off sharing',
  },
  rotate: {
    title: 'Create a new share link?',
    message:
      'The current link stops working immediately. Anyone you have already sent it to will need the new link.',
    confirmLabel: 'Rotate link',
  },
};

const SHARE_POPOVER_ID = 'digest-share-popover';

type ShareMutationResponse = DigestShareUpdateResult;

export function DigestShareControls({
  owner,
  digestId,
  initialSharePath,
  initialSharingEnabled,
  initialAudiences,
}: DigestShareControlsProps): JSX.Element {
  const client = useSettingsClient();
  const host = useSettingsHost();
  const errorCopy = useSettingsErrorCopy('digests');
  const { blockClassName } = useSettingsPrivacy();
  const [sharePath, setSharePath] = useState(initialSharePath);
  const [sharingEnabled, setSharingEnabled] = useState(initialSharingEnabled);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<SettingsFailure | null>(null);
  const say = (copy: string): void => setStatus({ copy });
  const [pendingAction, setPendingAction] = useState<PendingShareAction | null>(
    null,
  );
  const [audiences, setAudiences] = useState<DigestProfileAudience[]>(() =>
    [...(initialAudiences ?? [])].sort((a, b) =>
      a.organizationName.localeCompare(b.organizationName),
    ),
  );
  const [pendingFeature, setPendingFeature] =
    useState<DigestProfileAudience | null>(null);
  const [open, setOpen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const switchRef = useRef<HTMLButtonElement | null>(null);
  const copyRef = useRef<HTMLButtonElement | null>(null);

  const shareUrl = useMemo((): string => {
    try {
      return new URL(sharePath, host.webOrigin()).href;
    } catch {
      return sharePath;
    }
  }, [host, sharePath]);

  const copied = copiedUrl === shareUrl;

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopiedUrl(null), 2000);
    return (): void => window.clearTimeout(timer);
  }, [copied]);

  function mutate(update: DigestShareUpdate): Promise<ShareMutationResponse> {
    return updateDigestSharing(client, owner, digestId, update);
  }

  function requestConfirmation(action: PendingShareAction): void {
    setOpen(false);
    triggerRef.current?.focus();
    setPendingAction(action);
  }

  function dismiss(): void {
    setOpen(false);
    setStatus(null);
    setCopiedUrl(null);
    triggerRef.current?.focus();
  }

  function requestToggleSharing(): void {
    if (sharingEnabled) {
      requestConfirmation('disable-sharing');
      return;
    }
    void toggleSharing();
  }

  async function confirmPendingAction(): Promise<void> {
    const action = pendingAction;
    try {
      if (action === 'disable-sharing') await toggleSharing();
      else if (action === 'rotate') await rotateLink();
    } finally {
      setPendingAction(null);
      setOpen(true);
    }
  }

  function cancelPendingAction(): void {
    setPendingAction(null);
    setOpen(true);
  }

  function requestToggleFeature(audience: DigestProfileAudience): void {
    if (audience.featured) {
      void setFeature(audience, false);
      return;
    }
    setOpen(false);
    triggerRef.current?.focus();
    setPendingFeature(audience);
  }

  async function confirmPendingFeature(): Promise<void> {
    const audience = pendingFeature;
    try {
      if (audience) await setFeature(audience, true);
    } finally {
      setPendingFeature(null);
      setOpen(true);
    }
  }

  function cancelPendingFeature(): void {
    setPendingFeature(null);
    setOpen(true);
  }

  async function setFeature(
    audience: DigestProfileAudience,
    featured: boolean,
  ): Promise<void> {
    setSaving(true);
    setStatus(null);
    try {
      let next: DigestProfileFeatureResponse;
      try {
        next = await setDigestProfileFeature(
          client,
          digestId,
          audience.organizationId,
          featured,
        );
      } catch (error) {
        const terminal = `This digest can no longer be shared with ${audience.organizationName}. Refresh to see its current state.`;
        setStatus(
          errorCopy.actionFailure(error, {
            action: 'update profile sharing',
            known: [
              { status: 404, copy: terminal },
              { status: 403, copy: terminal },
            ],
          }),
        );
        return;
      }
      setAudiences((current) =>
        current.map((item) =>
          item.organizationId === audience.organizationId
            ? { ...item, featured: next.featured }
            : item,
        ),
      );
      say(
        next.featured
          ? `Shared on your ${audience.organizationName} profile.`
          : `Removed from your ${audience.organizationName} profile.`,
      );
    } finally {
      setSaving(false);
    }
  }

  async function toggleSharing(): Promise<void> {
    setSaving(true);
    setStatus(null);
    try {
      const next = await mutate({
        action: 'set-sharing',
        sharingEnabled: !sharingEnabled,
      });
      setSharingEnabled(next.sharingEnabled);
      if (next.sharePath !== undefined) setSharePath(next.sharePath);
      say(
        next.sharingEnabled
          ? 'Sharing is on. Anyone with the link can view this digest.'
          : 'Sharing is off. Previously shared links no longer work, even if you turn sharing back on.',
      );
    } catch (error) {
      setStatus(errorCopy.actionFailure(error, { action: 'update sharing' }));
    } finally {
      setSaving(false);
    }
  }

  async function rotateLink(): Promise<void> {
    setSaving(true);
    setStatus(null);
    try {
      const next = await mutate({ action: 'rotate' });
      setSharingEnabled(next.sharingEnabled);
      if (next.sharePath === undefined) {
        say('Link rotated, but the new link could not be read. Reload.');
        return;
      }
      setSharePath(next.sharePath);
      say('A new share link is ready. Previous links no longer work.');
    } catch (error) {
      setStatus(errorCopy.actionFailure(error, { action: 'rotate the link' }));
    } finally {
      setSaving(false);
    }
  }

  async function copyLink(): Promise<void> {
    setStatus(null);
    const wrote = await copyTextToClipboard(shareUrl);
    setCopiedUrl(wrote ? shareUrl : null);
    say(wrote ? 'Share link copied.' : 'Unable to copy the link.');
  }

  const isShared = sharingEnabled || audiences.some((a) => a.featured);
  const showAudiences = audiences.length > 0;

  return (
    <div className="shrink-0" data-testid="digest-share-controls">
      <Button
        ref={triggerRef}
        variant="secondary"
        size="compact"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? SHARE_POPOVER_ID : undefined}
        data-testid="digest-share-trigger"
        onClick={(): void => (open ? dismiss() : setOpen(true))}
      >
        <ShareIcon size={16} aria-hidden="true" />
        {isShared && <DigestSharedMarker />}
        {isShared ? 'Shared' : 'Share'}
      </Button>

      <Menu
        id={SHARE_POPOVER_ID}
        open={open}
        onOpenChange={(next: boolean): void => {
          if (next) setOpen(true);
          else dismiss();
        }}
        anchorRef={triggerRef}
        placement="bottom-right"
        gap={PICKER_GAP}
        interaction="manual"
        trapFocus
        initialFocusRef={sharingEnabled ? copyRef : switchRef}
        role="dialog"
        aria-label="Share this digest"
        data-testid="digest-share-popover"
        padding="content"
        className="w-80"
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-start justify-between gap-2">
            <Heading level={2} variant="title">
              Share this digest
            </Heading>
            <CloseButton onClick={dismiss} />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-s font-medium fg-primary">
                Anyone with the link
              </p>
              <p className="mt-0.5 text-xs fg-secondary">
                They can read the complete report.
              </p>
            </div>
            <ToggleSwitch
              ref={switchRef}
              checked={sharingEnabled}
              label="Anyone with the link"
              disabled={saving}
              onChange={requestToggleSharing}
              dataTestId="digest-sharing-toggle"
            />
          </div>

          {sharingEnabled ? (
            <>
              <div className="flex items-center gap-2">
                <div
                  className={joinClassNames('min-w-0 flex-1', blockClassName)}
                >
                  <TextInput
                    readOnly
                    density="settings"
                    value={shareUrl}
                    aria-label="Share link"
                    data-testid="digest-share-link"
                    onFocus={(event): void => event.currentTarget.select()}
                  />
                </div>
                <Button
                  ref={copyRef}
                  variant="secondary"
                  size="compact"
                  disabled={saving}
                  onClick={(): void => void copyLink()}
                  data-testid="digest-copy-share-link"
                >
                  <CopyIcon size={14} aria-hidden="true" />
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              </div>
              <div>
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={saving}
                  onClick={(): void => requestConfirmation('rotate')}
                  data-testid="digest-rotate-share-link"
                >
                  <RefreshIcon size={14} aria-hidden="true" />
                  Rotate link
                </Button>
              </div>
            </>
          ) : (
            <p className="text-xs fg-secondary">
              Turn on sharing to create a link you can send.
            </p>
          )}

          {showAudiences && (
            <div>
              <Divider />
              <div
                className="flex flex-col gap-2 pt-3"
                data-testid="digest-profile-audiences"
              >
                <div>
                  <p className="text-s font-medium fg-primary">
                    Organization profiles
                  </p>
                  <p className="mt-0.5 text-xs fg-secondary">
                    Turn on an organization to let its current members open this
                    from your member profile.
                  </p>
                </div>
                <ul className="-mr-1 flex max-h-40 flex-col gap-2 overflow-y-auto pr-1">
                  {audiences.map((audience) => (
                    <li
                      key={audience.organizationId}
                      className="flex items-center justify-between gap-4"
                    >
                      <span className="min-w-0 truncate text-s fg-primary">
                        {audience.organizationName}
                        {audience.lapsed && (
                          <span
                            className="block truncate text-xs fg-secondary"
                            id={`digest-profile-audience-lapsed-${audience.organizationId}`}
                            data-testid={`digest-profile-audience-lapsed-${audience.organizationId}`}
                          >
                            {audience.featured
                              ? 'Members cannot open this while the subscription is inactive'
                              : 'Unavailable while the subscription is inactive'}
                          </span>
                        )}
                      </span>
                      <ToggleSwitch
                        describedBy={
                          audience.lapsed
                            ? `digest-profile-audience-lapsed-${audience.organizationId}`
                            : undefined
                        }
                        disabled={
                          saving || (audience.lapsed && !audience.featured)
                        }
                        checked={audience.featured}
                        label={`Share on your ${audience.organizationName} profile`}
                        onChange={(): void => requestToggleFeature(audience)}
                        dataTestId={`digest-profile-audience-toggle-${audience.organizationId}`}
                      />
                    </li>
                  ))}
                </ul>
                <p className="text-xs fg-secondary">
                  Personal digests can include work from outside the selected
                  organization.
                </p>
              </div>
            </div>
          )}

          {status && <p className="text-xs fg-secondary">{status.copy}</p>}
          {status?.details !== undefined ? (
            <CopyDetailsButton details={status.details} />
          ) : null}
        </div>
      </Menu>

      <p role="status" aria-live="polite" className="sr-only">
        {status?.copy ?? ''}
      </p>

      {pendingAction && (
        <SettingsConfirmDialog
          title={SHARE_CONFIRMATIONS[pendingAction].title}
          message={SHARE_CONFIRMATIONS[pendingAction].message}
          confirmLabel={SHARE_CONFIRMATIONS[pendingAction].confirmLabel}
          busyLabel="Working…"
          busy={saving}
          destructive
          onConfirm={() => void confirmPendingAction()}
          onCancel={cancelPendingAction}
          dataTestId="digest-share-confirm-dialog"
        />
      )}

      {pendingFeature && (
        <SettingsConfirmDialog
          title={`Share on your ${pendingFeature.organizationName} profile?`}
          message={`This personal digest may include work from outside ${pendingFeature.organizationName}. Every current member of ${pendingFeature.organizationName} will be able to open the report from your member profile. Costs and sensitive raw metrics stay hidden. This does not create a public link.`}
          confirmLabel="Share on profile"
          busyLabel="Sharing…"
          busy={saving}
          onConfirm={() => void confirmPendingFeature()}
          onCancel={cancelPendingFeature}
          dataTestId="digest-feature-confirm-dialog"
        />
      )}
    </div>
  );
}

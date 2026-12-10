'use client';

import type { JSX, ReactNode } from 'react';
import {
  SettingsButtonRow,
  SettingsMarkLabel,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  HistoryIcon,
  MailIcon,
  RefreshIcon,
  ShareIcon,
  Smartphone,
} from '@canopy/ui-shared/icons/AppIcons';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  selectSettingsBootstrap,
  useOptionalSettingsStore,
} from '@canopy/app-state/settings';

// The Notifications page's loading parts. Light on purpose: the host's
// loading frame draws `NotificationsPageSkeleton` before the page's chunk
// loads, and the Email section draws the same rows while its reads run.
// Sample data only; nothing here reads or writes.

const noop = (): void => undefined;

/** A switch row with its mark, as the page's rows draw them. */
function SampleSwitchRow({
  mark,
  title,
  subtitle,
}: {
  readonly mark: ReactNode;
  readonly title: string;
  readonly subtitle: string;
}): JSX.Element {
  return (
    <SettingsRowsRow
      label={
        <SettingsMarkLabel mark={mark} title={title} subtitle={subtitle} />
      }
      control={<ToggleSwitch checked={false} label={title} onChange={noop} />}
    />
  );
}

/** The Email section's heading over its box. */
export function EmailNotificationsSectionFrame({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SettingsRowsSection
      title="Email"
      headingId="notifications-email-heading"
      dataTestId="notifications-email-section"
    >
      {children}
    </SettingsRowsSection>
  );
}

/**
 * The Email rows known before their reads answer: the work digest's when the
 * settings bootstrap says digests are on (hosts without the settings store,
 * the web, don't know), and "Updates to installed items" when the host offers
 * it. "Artifacts shared with me" is never known early: its read decides
 * whether it exists for this account.
 */
export function useKnownEmailRows(): {
  readonly digest: boolean;
  readonly installUpdates: boolean;
} {
  const digestsEnabled = useOptionalSettingsStore(
    (state) =>
      selectSettingsBootstrap(state, null).data?.account.digestsEnabled,
  );
  const client = useOptionalCanopyClient();
  return {
    digest: digestsEnabled === true,
    installUpdates: client?.capabilities.installUpdateEmails === true,
  };
}

/**
 * The Email box until its reads answer: the rows known to show (see
 * {@link useKnownEmailRows}), in the loaded box's order.
 */
export function EmailRowsSkeleton({
  digest,
  installUpdates,
  artifactShare = false,
}: {
  /** The work digest and Past digests. */
  readonly digest: boolean;
  /** "Updates to installed items". */
  readonly installUpdates: boolean;
  /** "Artifacts shared with me", once its read has said it shows. */
  readonly artifactShare?: boolean;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading email settings"
      testId="settings-skeleton-form"
    >
      <SettingsRowsGroup>
        {digest ? (
          <>
            <SampleSwitchRow
              mark={<MailIcon size="md" className="shrink-0" />}
              title="Work digest"
              subtitle="A summary of your recent work."
            />
            <SettingsButtonRow
              trailing="open"
              label={
                <SettingsMarkLabel
                  mark={<HistoryIcon size="md" className="shrink-0" />}
                  title="Past digests"
                  subtitle="Read the digests you already got."
                />
              }
            />
          </>
        ) : null}
        {installUpdates ? (
          <SampleSwitchRow
            mark={<RefreshIcon size="md" className="shrink-0" />}
            title="Updates to installed items"
            subtitle="When a skill you installed changes."
          />
        ) : null}
        {artifactShare ? (
          <SampleSwitchRow
            mark={<ShareIcon size="md" className="shrink-0" />}
            title="Artifacts shared with me"
            subtitle="When someone shares an artifact with your team."
          />
        ) : null}
      </SettingsRowsGroup>
    </Skeleton>
  );
}

/**
 * `/account/notifications` while its route loads: "Show notifications" with
 * the account's phone row, then Email with the rows known to show, as the
 * Email section draws them while its reads run. A host's own rows and
 * sections (this computer's, on desktop) are not known here.
 */
export function NotificationsPageSkeleton(): JSX.Element {
  const known = useKnownEmailRows();
  // `NotificationsPage`'s wrapper.
  return (
    <div className="flex flex-col gap-10">
      <SettingsRowsSection
        title="Show notifications"
        headingId="notifications-show-heading"
      >
        <Skeleton loading label="Loading notification settings">
          <SettingsRowsGroup>
            <SampleSwitchRow
              mark={<Smartphone size="md" />}
              title="On your phone"
              subtitle="On devices where you are signed in."
            />
          </SettingsRowsGroup>
        </Skeleton>
      </SettingsRowsSection>
      {known.digest || known.installUpdates ? (
        <EmailNotificationsSectionFrame>
          <EmailRowsSkeleton
            digest={known.digest}
            installUpdates={known.installUpdates}
          />
        </EmailNotificationsSectionFrame>
      ) : null}
    </div>
  );
}

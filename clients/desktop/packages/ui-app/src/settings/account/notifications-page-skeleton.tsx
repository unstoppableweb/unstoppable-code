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

const noop = (): void => undefined;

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

export function EmailRowsSkeleton({
  digest,
  installUpdates,
  artifactShare = false,
}: {
  readonly digest: boolean;
  readonly installUpdates: boolean;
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

export function NotificationsPageSkeleton(): JSX.Element {
  const known = useKnownEmailRows();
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

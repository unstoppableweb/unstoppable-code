'use client';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { useEffect, useState, type JSX } from 'react';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
  Heading,
} from '@canopy/ui-shared/components';
import type { OrganizationRole } from '@canopy/protocol/settings/organization';
import { canEditMemorySettings } from '@canopy/protocol/settings/organization-permissions';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy, useSettingsLoadFailure } from '../errors';
import {
  fetchMemoryParticipation,
  updateMemberMemoryParticipation,
  type MemoryParticipationMember,
} from './team-api';
import type { SettingsFailure } from '../errors';
import {
  MEMORY_PARTICIPATION_SUBTITLE,
  MEMORY_PARTICIPATION_TITLE,
  MemoryParticipationNote,
  MemoryParticipationRow,
  MemoryParticipationSkeleton,
} from './team-memory-settings-skeleton';

const MEMORY_SETTINGS_ERROR_SCOPE = 'settings.organization.memory';

interface TeamMemorySettingsSectionProps {
  orgId: string;
  /** Org display name, named in the quiet-participation tooltip. */
  orgName: string;
  viewerRole: OrganizationRole;
  memoryEnabled: boolean;
  /** How many members the org has: one loading row each. */
  memberCount?: number;
}

export function TeamMemorySettingsSection(
  props: TeamMemorySettingsSectionProps,
): JSX.Element | null {
  if (!props.memoryEnabled || !canEditMemorySettings(props.viewerRole)) {
    return null;
  }
  return (
    <MemorySettingsCard
      orgId={props.orgId}
      orgName={props.orgName}
      memberCount={props.memberCount}
    />
  );
}

function MemorySettingsCard({
  orgId,
  orgName,
  memberCount,
}: {
  orgId: string;
  orgName: string;
  memberCount?: number;
}): JSX.Element {
  const client = useSettingsClient();
  const [members, setMembers] = useState<MemoryParticipationMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingMemberId, setSavingMemberId] = useState<string | null>(null);
  const errorCopy = useSettingsErrorCopy(MEMORY_SETTINGS_ERROR_SCOPE);
  const loadErrorCopy = useSettingsLoadFailure(MEMORY_SETTINGS_ERROR_SCOPE);
  // A failed load offers Retry; a failed toggle does not.
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  // Bumped by Retry to run the load again.
  const [loadAttempt, setLoadAttempt] = useState(0);

  const retryLoad = (): void => {
    setLoadError(null);
    setLoading(true);
    setLoadAttempt((attempt) => attempt + 1);
  };

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const result = await fetchMemoryParticipation(client, orgId);
        if (active) {
          setMembers(result.members);
          setLoadError(null);
        }
      } catch (err) {
        if (active) setLoadError(loadErrorCopy(err));
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    };
    void load();
    return (): void => {
      active = false;
    };
  }, [client, orgId, loadErrorCopy, loadAttempt]);

  const handleToggle = async (
    memberId: string,
    enabled: boolean,
  ): Promise<void> => {
    const previousEnabled = members.find(
      (member) => member.userId === memberId,
    )?.memoryEnabled;
    if (previousEnabled === undefined) {
      return;
    }
    setMembers((current) =>
      current.map((member) =>
        member.userId === memberId
          ? { ...member, memoryEnabled: enabled }
          : member,
      ),
    );
    setSavingMemberId(memberId);
    setError(null);
    try {
      const result = await updateMemberMemoryParticipation(
        client,
        orgId,
        memberId,
        enabled,
      );
      setMembers((current) =>
        current.map((member) =>
          member.userId === memberId
            ? { ...member, memoryEnabled: result.memoryEnabled }
            : member,
        ),
      );
    } catch (err) {
      setMembers((current) =>
        current.map((member) =>
          member.userId === memberId
            ? { ...member, memoryEnabled: previousEnabled }
            : member,
        ),
      );
      setError(
        errorCopy.actionFailure(err, {
          action: 'update memory participation',
        }),
      );
    } finally {
      setSavingMemberId(null);
    }
  };

  return (
    <section
      className={SETTINGS_CARD_CLASS}
      data-testid="team-memory-settings-section"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          {MEMORY_PARTICIPATION_TITLE}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
          {MEMORY_PARTICIPATION_SUBTITLE}
        </p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <MemoryParticipationNote />

        <div className="pt-3 empty:hidden">
          <ErrorBanner
            errorSource="memory-settings-card-load"
            className=""
            error={loadError?.copy}
            details={loadError?.details}
            onRetry={retryLoad}
          />
        </div>
        <div className="pt-3 empty:hidden">
          <ErrorBanner
            errorSource="memory-settings-card"
            className=""
            error={error?.copy}
            details={error?.details}
          />
        </div>

        {loading ? (
          <DelayedLoadingPlaceholder>
            <MemoryParticipationSkeleton
              orgName={orgName}
              count={memberCount}
            />
          </DelayedLoadingPlaceholder>
        ) : (
          <ul className="flex flex-col">
            {members.map((member) => (
              <MemoryParticipationRow
                key={member.userId}
                member={member}
                orgName={orgName}
                busy={savingMemberId !== null}
                onToggle={(next) => void handleToggle(member.userId, next)}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

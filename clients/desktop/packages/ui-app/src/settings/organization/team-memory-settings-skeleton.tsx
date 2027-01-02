'use client';

import type { JSX } from 'react';
import {
  ControlButton,
  Heading,
  Skeleton,
  ToggleSwitch,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_ROW_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { joinClassNames } from './settings/join-class-names';
import { ROLE_LABEL } from './team-role-label';
import { useSettingsPrivacy } from '../host/settings-host';
import type { MemoryParticipationMember } from './team-api';

export const MEMORY_PARTICIPATION_TITLE = 'Memory participation';
export const MEMORY_PARTICIPATION_SUBTITLE =
  'Choose whose organization conversations can be used to build shared memory.';

export function MemoryParticipationNote(): JSX.Element {
  return (
    <p className="pt-2 text-xs fg-secondary">
      Disabling a member expires facts sourced solely from that member.
      Re-enabling them does not restore expired facts.
    </p>
  );
}

const noop = (): void => undefined;

const DEFAULT_SAMPLE_COUNT = 2;

function sampleMember(index: number): MemoryParticipationMember {
  return {
    userId: `sample-member-${index}`,
    name: 'Sample member',
    email: 'member@example.com',
    role: 'MEMBER',
    memoryEnabled: true,
    contributingRecently: true,
  };
}

export function MemoryParticipationSkeleton({
  orgName,
  count = DEFAULT_SAMPLE_COUNT,
}: {
  orgName: string;
  count?: number;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading memory participation"
      testId="settings-skeleton-form"
      className="w-full"
    >
      <ul className="flex flex-col">
        {Array.from({ length: Math.max(1, count) }, (_, index) => (
          <MemoryParticipationRow
            key={index}
            member={sampleMember(index)}
            orgName={orgName}
            busy={false}
            onToggle={noop}
          />
        ))}
      </ul>
    </Skeleton>
  );
}

export function MemoryParticipationCardSkeleton({
  orgName,
  count,
}: {
  orgName: string;
  count?: number;
}): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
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
        <MemoryParticipationSkeleton orgName={orgName} count={count} />
      </div>
    </section>
  );
}

export function MemoryParticipationRow({
  member,
  orgName,
  busy,
  onToggle,
}: {
  member: MemoryParticipationMember;
  orgName: string;
  busy: boolean;
  onToggle: (next: boolean) => void;
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <li
      className={SETTINGS_CARD_ROW_CLASS}
      data-testid={`memory-participation-row-${member.userId}`}
    >
      <div className={joinClassNames('min-w-0', blockClassName)}>
        <p className="truncate text-s font-medium fg-primary">
          {member.name ?? member.email}
        </p>
        <p className="truncate text-xs fg-secondary">
          {member.email} · {ROLE_LABEL[member.role]}
        </p>
        {!member.contributingRecently && (
          <QuietParticipationLabel userId={member.userId} orgName={orgName} />
        )}
      </div>
      <ToggleSwitch
        checked={member.memoryEnabled}
        label={`Include ${member.name ?? member.email} in organization memory`}
        disabled={busy}
        dataTestId={`memory-participation-toggle-${member.userId}`}
        onChange={onToggle}
      />
    </li>
  );
}

function QuietParticipationLabel({
  userId,
  orgName,
}: {
  userId: string;
  orgName: string;
}): JSX.Element {
  return (
    <div className="pt-1">
      <Tooltip
        label={
          <span className="block max-w-60 whitespace-normal">
            {`No chats contributed to ${orgName} memory in 30 days.`}
          </span>
        }
      >
        <ControlButton
          data-settings-control="disclosure"
          data-testid={`memory-participation-quiet-${userId}`}
          presentation="agent-block-output"
          appearance={{ touch: 'contained' }}
        >
          No recent chat contributions
        </ControlButton>
      </Tooltip>
    </div>
  );
}

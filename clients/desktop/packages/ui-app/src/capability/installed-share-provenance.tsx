'use client';

import type { JSX, MouseEvent, ReactNode } from 'react';
import type {
  SharedSkillInstallOrigin,
  SharedSkillSummary,
} from '@canopy/protocol';
import {
  Badge,
  Button,
  ExecutionActionButton,
  TextLink,
} from '@canopy/ui-shared/components';
import { RefreshIcon } from '@canopy/ui-shared/icons/AppIcons';
import { INSTALLED_SHARE_UPDATE_AVAILABLE_LABEL } from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { SHARE_ATTRIBUTION_SHARER_PREFIX } from '../sharing/share-install-copy';
import { normalizeShareContentHash } from './share-content-hash';

export const INSTALLED_SHARE_COPY_LABEL = 'One-time copy';
export { INSTALLED_SHARE_UPDATE_AVAILABLE_LABEL };
export const VIEW_SHARED_SKILL_LABEL = 'View shared skill';
const INSTALLED_SHARE_UPDATE_LABEL = 'Update';

export type InstalledShareSource =
  | {
      readonly kind: 'link';
      readonly href: string;
      readonly onNavigate?: () => void;
    }
  | { readonly kind: 'action'; readonly onSelect: () => void };

export interface InstalledShareDisplayNames {
  readonly ownerName?: string;
  readonly teamName?: string;
  readonly sharedByName?: string;
}

export interface InstalledShareProvenanceOptions {
  readonly names?: InstalledShareDisplayNames;
  readonly updateAvailable?: boolean;
  readonly onUpdate?: () => void;
  readonly source?: InstalledShareSource;
}

export interface InstalledShareProvenance {
  readonly facts: readonly ReactNode[];
  readonly updateAvailable: boolean;
  readonly sourceLink: ReactNode | null;
}

export function shareSourceHashChanged(
  installedHash: string | undefined,
  sourceHash: string | undefined,
): boolean {
  const installed = normalizeShareContentHash(installedHash);
  const source = normalizeShareContentHash(sourceHash);
  if (!installed || !source) return false;
  return installed !== source;
}

export function installedShareUpdateAvailable(
  origin: Pick<SharedSkillInstallOrigin, 'contentHash'>,
  sourceContentHash: string | undefined,
): boolean {
  return shareSourceHashChanged(origin.contentHash, sourceContentHash);
}

function present(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function sharedSkillDisplayNames(
  detail: Pick<SharedSkillSummary, 'owner' | 'createdBy'>,
): InstalledShareDisplayNames {
  const { owner } = detail;
  const ownerName = present(
    owner.type === 'team'
      ? owner.organization.name
      : owner.type === 'organization'
        ? owner.name
        : undefined,
  );
  const teamName = present(owner.type === 'team' ? owner.name : undefined);
  const sharedByName = present(detail.createdBy?.name);
  return {
    ...(ownerName ? { ownerName } : {}),
    ...(teamName ? { teamName } : {}),
    ...(sharedByName ? { sharedByName } : {}),
  };
}

function SourceLink({ source }: { source: InstalledShareSource }): JSX.Element {
  if (source.kind === 'action') {
    return (
      <Button
        variant="link"
        data-testid="installed-share-source-link"
        onClick={source.onSelect}
      >
        {VIEW_SHARED_SKILL_LABEL}
      </Button>
    );
  }
  const { onNavigate } = source;
  return (
    <TextLink
      href={source.href}
      data-testid="installed-share-source-link"
      onClick={
        onNavigate
          ? (event: MouseEvent<HTMLAnchorElement>): void => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              onNavigate();
            }
          : undefined
      }
    >
      {VIEW_SHARED_SKILL_LABEL}
    </TextLink>
  );
}

export function installedShareStatusFact(
  updateAvailable: boolean,
  installedDate: string | undefined,
): JSX.Element | null {
  if (!updateAvailable && !installedDate) return null;
  return (
    <span
      key="status"
      className="inline-flex items-center gap-1.5"
      data-testid="installed-share-status"
    >
      {updateAvailable ? (
        <Badge
          tone="info"
          icon={RefreshIcon}
          data-testid="installed-share-update-available"
        >
          {INSTALLED_SHARE_UPDATE_AVAILABLE_LABEL}
        </Badge>
      ) : null}
      {updateAvailable && installedDate ? (
        <span aria-hidden="true">·</span>
      ) : null}
      {installedDate ? `Installed ${installedDate}` : null}
    </span>
  );
}

export function InstalledShareUpdateButton({
  name,
  onUpdate,
  disabled = false,
}: {
  name: string;
  onUpdate: () => void;
  disabled?: boolean;
}): JSX.Element {
  const subject = name.trim();
  return (
    <ExecutionActionButton
      label={INSTALLED_SHARE_UPDATE_LABEL}
      ariaLabel={
        subject
          ? `${INSTALLED_SHARE_UPDATE_LABEL} ${subject}`
          : INSTALLED_SHARE_UPDATE_LABEL
      }
      icon={<RefreshIcon aria-hidden="true" />}
      variant="primary"
      placement="detail"
      disabled={disabled}
      onClick={onUpdate}
      dataTestId="installed-share-update"
      stopKeyDownPropagation={false}
    />
  );
}

export function installedShareProvenance(
  origin: SharedSkillInstallOrigin,
  options: InstalledShareProvenanceOptions = {},
): InstalledShareProvenance {
  const names = options.names ?? origin;
  const ownerName = present(names.ownerName);
  const teamName = present(names.teamName);
  const sharedByName = present(names.sharedByName);
  const name = (text: string): JSX.Element => (
    <span className={REPLAY_BLOCK_CLASS}>{text}</span>
  );
  const facts: ReactNode[] = [];
  if (ownerName)
    facts.push(
      <span key="owner" data-testid="installed-share-owner">
        From {name(ownerName)}
      </span>,
    );
  if (teamName)
    facts.push(
      <span key="team" data-testid="installed-share-team">
        Team: {name(teamName)}
      </span>,
    );
  if (sharedByName)
    facts.push(
      <span key="sharer" data-testid="installed-share-sharer">
        {SHARE_ATTRIBUTION_SHARER_PREFIX}
        {name(sharedByName)}
      </span>,
    );
  facts.push(
    <span key="copy" data-testid="installed-share-copy">
      {INSTALLED_SHARE_COPY_LABEL}
    </span>,
  );
  return {
    facts,
    updateAvailable: options.updateAvailable === true,
    sourceLink: options.source ? (
      <SourceLink key="source" source={options.source} />
    ) : null,
  };
}

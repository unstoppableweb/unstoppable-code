import type { JSX } from 'react';
import type { LedgerActorKind } from '@canopy/protocol/canopy-core';
import {
  AgentAssistantIcon,
  ChatIcon,
  PersonIcon,
  PipelineIcon,
  SummaryIcon,
  type AppIcon,
} from '../../icons/AppIcons';
import { ICON_SIZE_PX } from '../../icons/icon-size';
import { SubagentIcon } from '../../icons/SubagentIcon';
import {
  DISPLAY_AVATAR_GLYPH_SIZE,
  DisplayAvatar,
  type DisplayAvatarSize,
} from '../../primitives/DisplayAvatar';

export type LedgerActorAvatarSize = 'large' | 'small';

export const LEDGER_DISPLAY_AVATAR_SIZE: Readonly<
  Record<LedgerActorAvatarSize, DisplayAvatarSize>
> = {
  large: 'lg',
  small: 'md',
};

const ACTOR_GLYPHS: Readonly<
  Record<Exclude<LedgerActorKind, 'managed_delegation'>, AppIcon>
> = {
  user: PersonIcon,
  chat: ChatIcon,
  pipeline_agent: PipelineIcon,
  background: SummaryIcon,
  ledger_sidecar: AgentAssistantIcon,
};

export interface LedgerActorGlyphProps {
  readonly kind: LedgerActorKind;
  readonly size: number;
  readonly className?: string;
}

export function LedgerActorGlyph({
  kind,
  size,
  className,
}: LedgerActorGlyphProps): JSX.Element {
  if (kind === 'managed_delegation') {
    return <SubagentIcon size={size} className={className} />;
  }
  const Glyph = ACTOR_GLYPHS[kind];
  return <Glyph size={size} aria-hidden="true" className={className} />;
}

export interface LedgerActorAvatarProps {
  readonly kind: LedgerActorKind;
  readonly name: string;
  readonly size: LedgerActorAvatarSize;
  readonly localUser?: boolean;
}

export function LedgerActorAvatar({
  kind,
  name,
  size,
  localUser = false,
}: LedgerActorAvatarProps): JSX.Element {
  const avatarSize = LEDGER_DISPLAY_AVATAR_SIZE[size];
  const glyph =
    kind === 'user' && !localUser ? undefined : (
      <LedgerActorGlyph
        kind={kind}
        size={ICON_SIZE_PX[DISPLAY_AVATAR_GLYPH_SIZE[avatarSize]]}
      />
    );
  return (
    <DisplayAvatar
      name={name}
      size={avatarSize}
      glyph={glyph}
      testId="ledger-actor-avatar"
      data-actor-kind={kind}
    />
  );
}

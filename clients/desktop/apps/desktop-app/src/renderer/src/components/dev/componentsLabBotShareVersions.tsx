import { useState, type JSX } from 'react';
import {
  SHARED_BOT_DOCUMENT_VERSION,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import {
  BotPublishChanges,
  BotUpdateNotice,
  BotUpdatesStoppedNotice,
} from '@canopy/ui-app/bots';
import {
  SharePanel,
  SharePublicationCard,
  type ShareAccess,
  type ShareAccessChoice,
  type SharePublicationStatus,
} from '@canopy/ui-app/sharing';
import { Button } from '@canopy/ui-shared/components';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const BOT = 'Design Review';
const noop = (): void => undefined;

const PUBLISHED: SharedBotDocument = {
  version: SHARED_BOT_DOCUMENT_VERSION,
  id: 'bot_lab',
  name: BOT,
  description: 'Reviews UI changes against the design system',
  glyph: { kind: 'default' },
  instructions: [
    'Review every UI change.',
    'Flag any color not in the palette.',
    'Keep feedback short.',
  ].join('\n'),
  plugins: [],
  routines: [],
};

const CURRENT: SharedBotDocument = {
  ...PUBLISHED,
  description: 'Reviews UI changes and flags drift from the design system',
  instructions: [
    'Review every UI change.',
    'Flag any color or spacing value not in the tokens file.',
    'Link the token it should use.',
    'Keep feedback short.',
  ].join('\n'),
};

/** A card that publishes after a short wait, or fails when told to. */
function LiveCard({
  initial,
  fails = false,
  published,
}: {
  readonly initial: SharePublicationStatus;
  readonly fails?: boolean;
  readonly published?: SharedBotDocument;
}): JSX.Element {
  const [status, setStatus] = useState(initial);
  const [publishing, setPublishing] = useState(false);
  const [revision, setRevision] = useState(1);
  return (
    <SharePublicationCard
      testIdPrefix="lab-share-bot"
      resourceNoun="Bot"
      status={status}
      versionLine="Last updated Dec 18, 3:40 PM"
      {...(status === 'failed'
        ? { error: 'The share changed on another computer. Review it again.' }
        : {})}
      publishable
      publishing={publishing}
      publishDisabled={publishing}
      onPublish={(): void => {
        setPublishing(true);
        setTimeout(() => {
          setPublishing(false);
          setStatus(fails ? 'failed' : 'published');
          setRevision((value) => value + 1);
        }, 1200);
      }}
      changes={<BotPublishChanges published={published} current={CURRENT} />}
      reviewKey={String(revision)}
    />
  );
}

const TEAM: ShareAccessChoice = {
  kind: 'team',
  target: { id: 'team-1', name: 'Design' },
};

/** The share panel is a dialog: it opens on demand, one at a time. */
function StagedFooter({
  initial,
  label,
}: {
  readonly initial: ShareAccess;
  readonly label: string;
}): JSX.Element {
  const [access, setAccess] = useState<ShareAccess>(initial);
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <Button
        type="button"
        variant="secondary"
        size="compact"
        data-testid={`lab-open-${label}`}
        onClick={(): void => setOpen(true)}
      >
        Open share dialog
      </Button>
    );
  return (
    <SharePanel
      resourceNoun="Bot"
      testIdPrefix="lab-share-footer"
      title={BOT}
      stagedAccess
      access={access}
      link={access.kind === 'none' ? null : 'https://cloud.example/s/bot'}
      options={{
        status: 'ready',
        account: null,
        options: [
          { access: TEAM, label: 'Design', description: 'Members of Design' },
        ],
      }}
      onChangeAccess={(next): Promise<{ readonly link: string | null }> => {
        setAccess(next);
        return Promise.resolve({ link: 'https://cloud.example/s/bot' });
      }}
      {...(access.kind === 'none'
        ? {}
        : {
            stopSharing: {
              body: 'The link stops working and people lose access. Your Bot stays as it is.',
              onStop: (): Promise<void> => {
                setAccess({ kind: 'none' });
                return Promise.resolve();
              },
            },
          })}
      reviewRevision="lab"
      copyText={(): Promise<boolean> => Promise.resolve(true)}
      onClose={(): void => setOpen(false)}
    />
  );
}

export function BotShareVersionsSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Share a Bot: versions (CAN-10655)"
      hint="Owner: press Publish update to open what changed and how people get it, then Publish update again (the failing cell refuses). Teammate: the update notice and the note when the share is gone."
    >
      <SpecimenCell label="Unpublished changes" wide>
        <LiveCard initial="unpublished" published={PUBLISHED} />
      </SpecimenCell>
      <SpecimenCell label="Unpublished, publish refused" wide>
        <LiveCard initial="unpublished" fails published={PUBLISHED} />
      </SpecimenCell>
      <SpecimenCell label="Cloud copy unreadable" wide>
        <LiveCard initial="unpublished" />
      </SpecimenCell>
      <SpecimenCell label="Up to date" wide>
        <LiveCard initial="up-to-date" published={PUBLISHED} />
      </SpecimenCell>
      <SpecimenCell label="Unknown (offline)" wide>
        <LiveCard initial="unknown" published={PUBLISHED} />
      </SpecimenCell>
      <SpecimenCell label="Footer, shared" wide>
        <StagedFooter initial={TEAM} label="shared" />
      </SpecimenCell>
      <SpecimenCell label="Footer, not shared" wide>
        <StagedFooter initial={{ kind: 'none' }} label="not-shared" />
      </SpecimenCell>
      <SpecimenCell label="Teammate: update available" wide>
        <BotUpdateNotice name={BOT} onReview={noop} onNotNow={noop} />
      </SpecimenCell>
      <SpecimenCell label="Teammate: share gone" wide>
        <BotUpdatesStoppedNotice name={BOT} onDismiss={noop} />
      </SpecimenCell>
    </SpecimenPanel>
  );
}

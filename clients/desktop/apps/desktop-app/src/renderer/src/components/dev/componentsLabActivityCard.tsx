import type { JSX } from 'react';
import {
  ActivityCardGroup,
  ActivityCardItem,
  ActivityCardLinkAction,
  ActivityCardNote,
  ActivityCardResumeAction,
  ActivityCardRetryAction,
  ActivityCardRunAction,
  ActivityCardShowMore,
  ActivityCardState,
  ActivityCardStopAction,
  ActivityCardText,
  StatusGlyph,
} from '@canopy/ui-shared/components';
import { DocumentIcon } from '@canopy/ui-shared/icons';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

const noop = (): void => undefined;

/** A card-width frame, so rows show at the width the Activity card gives them. */
function CardFrame({
  children,
}: {
  readonly children: JSX.Element | readonly JSX.Element[];
}): JSX.Element {
  return <div className="flex w-68 flex-col">{children}</div>;
}

/**
 * The parts of an Activity card section: items (plain, clickable, disabled,
 * long text, with quiet facts and actions), group labels, notes, the quiet
 * Show more row and a block of text.
 */
export function ActivityCardSpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel
        title="Items"
        hint="Status on the left, quiet facts at the right end; a row with a click gets the hover"
      >
        <SpecimenGrid min={280}>
          <SpecimenCell label="Plain">
            <CardFrame>
              <ActivityCardItem
                icon={<StatusGlyph state="done" />}
                label="Review the plan"
              />
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Clickable, with a fact">
            <CardFrame>
              <ActivityCardItem
                icon={<DocumentIcon />}
                label="MEMORY.md"
                onClick={noop}
              >
                <ActivityCardState>Index</ActivityCardState>
              </ActivityCardItem>
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Failed, with a reason">
            <CardFrame>
              <ActivityCardItem
                icon={<StatusGlyph state="failed" />}
                label="unslop"
                onClick={noop}
              >
                <ActivityCardState>Couldn&apos;t load</ActivityCardState>
              </ActivityCardItem>
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Warning fact">
            <CardFrame>
              <ActivityCardItem
                icon={<StatusGlyph state="running" />}
                label="Build"
              >
                <ActivityCardState tone="warning">Slow</ActivityCardState>
              </ActivityCardItem>
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Disabled">
            <CardFrame>
              <ActivityCardItem
                icon={<DocumentIcon />}
                label="notes.md"
                onClick={noop}
                disabled
              />
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Long text">
            <CardFrame>
              <ActivityCardItem
                icon={<DocumentIcon />}
                label="cleanshot-2026-11-24-at-17-42-08-with-a-very-long-name.png"
                title="cleanshot-2026-11-24-at-17-42-08-with-a-very-long-name.png"
                onClick={noop}
              >
                <ActivityCardState>394 KB</ActivityCardState>
              </ActivityCardItem>
            </CardFrame>
          </SpecimenCell>
        </SpecimenGrid>
      </SpecimenPanel>
      <SpecimenPanel
        title="Actions"
        hint="Always shown, apart from the quiet facts"
      >
        <SpecimenGrid min={280}>
          <SpecimenCell label="Run">
            <CardFrame>
              <ActivityCardItem
                icon={<StatusGlyph state="queued" />}
                label="test"
                actions={<ActivityCardRunAction onClick={noop} />}
              />
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Stop">
            <CardFrame>
              <ActivityCardItem
                icon={<StatusGlyph state="running" />}
                label="dev"
                actions={<ActivityCardStopAction onClick={noop} />}
              >
                <ActivityCardState>42s</ActivityCardState>
              </ActivityCardItem>
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Resume">
            <CardFrame>
              <ActivityCardItem
                icon={<StatusGlyph state="queued" />}
                label="Watcher"
                actions={<ActivityCardResumeAction onClick={noop} />}
              />
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Try again">
            <CardFrame>
              <ActivityCardItem
                icon={<StatusGlyph state="failed" />}
                label="Review"
                actions={<ActivityCardRetryAction onClick={noop} />}
              />
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Link">
            <CardFrame>
              <ActivityCardItem
                label="Couldn't load cost."
                actions={
                  <ActivityCardLinkAction onClick={noop}>
                    Try again
                  </ActivityCardLinkAction>
                }
              />
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Disabled action">
            <CardFrame>
              <ActivityCardItem
                icon={<StatusGlyph state="queued" />}
                label="lint"
                actions={<ActivityCardRunAction onClick={noop} disabled />}
              />
            </CardFrame>
          </SpecimenCell>
        </SpecimenGrid>
      </SpecimenPanel>
      <SpecimenPanel
        title="Groups, notes and Show more"
        hint="Quiet labels between items, a note when a section has nothing, and the row that opens the rest"
      >
        <SpecimenGrid min={280}>
          <SpecimenCell label="Grouped">
            <CardFrame>
              <ActivityCardGroup>Chats</ActivityCardGroup>
              <ActivityCardItem
                icon={<StatusGlyph state="done" />}
                label="Fix the sidebar"
              >
                <ActivityCardState>$0.42</ActivityCardState>
              </ActivityCardItem>
              <ActivityCardGroup>Workflow runs</ActivityCardGroup>
              <ActivityCardItem
                icon={<StatusGlyph state="running" />}
                label="Code review"
              >
                <ActivityCardState>$0.10</ActivityCardState>
              </ActivityCardItem>
              <ActivityCardShowMore onClick={noop}>
                Open Cost panel
              </ActivityCardShowMore>
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Empty">
            <CardFrame>
              <ActivityCardNote>No tracked plans yet.</ActivityCardNote>
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Warning note">
            <CardFrame>
              <ActivityCardNote tone="warning">
                Some MCP servers could not be loaded.
              </ActivityCardNote>
            </CardFrame>
          </SpecimenCell>
          <SpecimenCell label="Text">
            <CardFrame>
              <ActivityCardText title="Summary">
                Moved the Activity button into the top bar and made the card
                list every cost entry.
              </ActivityCardText>
            </CardFrame>
          </SpecimenCell>
        </SpecimenGrid>
      </SpecimenPanel>
    </div>
  );
}

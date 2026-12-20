import { useMemo, useState, type JSX } from 'react';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { BOT_TEMPLATES } from '@canopy/protocol/bots/bot-templates';
import {
  BotNamedHeader,
  BotSetupCard,
  BotSetupStep,
  BotTemplateBubbles,
} from '@canopy/ui-app/bots';
import { useBotColorTheme } from '@canopy/ui-shared/components/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

const noop = (): void => undefined;
const SUGGESTIONS = ['Juno', 'Otto', 'Pixel', 'Sage'] as const;
const SEEDS = ['New Bot', 'lab-1', 'lab-2', 'lab-3', 'lab-4'] as const;
const DEFAULT_GLYPH: BotGlyphValue = { kind: 'default' };
const ICON_GLYPH: BotGlyphValue = BOT_TEMPLATES[1]?.glyph ?? DEFAULT_GLYPH;

/** The first card in one state; type to see the header follow. */
function Card({
  initialName,
  glyph,
  busy = false,
  error = null,
}: {
  readonly initialName: string;
  readonly glyph: BotGlyphValue;
  readonly busy?: boolean;
  readonly error?: string | null;
}): JSX.Element {
  const [name, setName] = useState(initialName);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const ref = useMemo(() => ({ current: root }), [root]);
  const theme = useBotColorTheme(ref);
  return (
    <div className="w-120">
      <BotSetupCard
        name={name}
        glyph={glyph}
        suggestions={SUGGESTIONS}
        tileSeeds={SEEDS}
        selectedTile={null}
        theme={theme}
        busy={busy}
        error={error}
        rootRef={setRoot}
        onNameChange={setName}
        onSelectTile={noop}
        onShuffle={noop}
        onUseGenerated={noop}
        onGlyphChange={noop}
        onContinue={noop}
      />
    </div>
  );
}

function Line({ text }: { readonly text: string }): JSX.Element {
  return <p className="px-3 text-s fg-primary">{text}</p>;
}

export function BotSetupChatSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="New Bot setup"
      hint="The conversational New Bot's pieces, shown in the new Bot's chat: numbered steps whose circle turns into a check, the first card, the named header with its pencil, and the template bubbles."
    >
      <SpecimenCell label="Step: current, then answered" wide>
        <div className="flex w-120 flex-col gap-8 pl-4">
          <BotSetupStep number={1} state="answered" testId="lab-step-1">
            <Line text="Hi! Let’s make me yours: give me a name and a face." />
            <div className="px-3">
              <BotNamedHeader
                name="CI fixer"
                glyph={ICON_GLYPH}
                onEdit={noop}
              />
            </div>
          </BotSetupStep>
          <BotSetupStep number={2} state="current" testId="lab-step-2">
            <Line text="What should I start? Pick a template, or describe my job below." />
          </BotSetupStep>
        </div>
      </SpecimenCell>
      <SpecimenCell label="First card: empty, no avatar">
        <Card initialName="" glyph={DEFAULT_GLYPH} />
      </SpecimenCell>
      <SpecimenCell label="First card: named, with an avatar">
        <Card initialName="Juno" glyph={ICON_GLYPH} />
      </SpecimenCell>
      <SpecimenCell label="First card: saving, with a refusal">
        <Card
          initialName="Juno"
          glyph={ICON_GLYPH}
          busy
          error="This Bot changed somewhere else. Try again."
        />
      </SpecimenCell>
      <SpecimenCell label="Named header: no pencil, long name">
        <div className="w-80">
          <BotNamedHeader
            name="A Bot with a very long name that keeps going past the header"
            glyph={DEFAULT_GLYPH}
          />
        </div>
      </SpecimenCell>
      <SpecimenCell
        label="Template bubbles: all templates, long names wrap"
        wide
      >
        <div className="w-160">
          <BotTemplateBubbles templates={BOT_TEMPLATES} onPick={noop} />
        </div>
      </SpecimenCell>
    </SpecimenPanel>
  );
}

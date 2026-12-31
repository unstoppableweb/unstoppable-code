import {
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { Button } from '@canopy/ui-shared/components';
import { MoreHorizontalIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  Stage,
  Window,
  type Layout,
  type Rect,
  type Script,
} from '../../../../../vendor/stageshow/kit';
import { LabColorModeContext } from './componentsLabStageContext';
import './componentsLabStage.css';

const STAGE_WIDTH = 560;
const COMPACT_WIDTH = 358;

export interface LabStageProps<S extends object> {
  readonly id: string;
  readonly initial: S;
  readonly poster: S;
  readonly script: Script<S>;
  readonly height?: number;
  readonly compactHeight?: number;
  readonly pointer?: boolean;
  readonly posterHover?: string[];
  readonly children: (
    state: S,
    rect: (name: string) => Rect,
    layout: Layout,
  ) => ReactNode;
}

export function LabStage<S extends object>({
  id,
  initial,
  poster,
  script,
  height = 300,
  compactHeight = height,
  pointer = true,
  posterHover,
  children,
}: LabStageProps<S>): JSX.Element {
  const theme = useContext(LabColorModeContext);
  const [run, setRun] = useState(0);
  return (
    <div data-stage={id} className="flex flex-col items-center gap-2">
      <div className="canopy-lab-stage-band w-full">
        <Stage
          key={run}
          width={STAGE_WIDTH}
          height={height}
          compact={{
            below: STAGE_WIDTH,
            width: COMPACT_WIDTH,
            height: compactHeight,
          }}
          initial={initial}
          poster={poster}
          script={script}
          play="once"
          hover={posterHover}
          theme={theme}
          cursor={
            pointer
              ? {
                  at: {
                    wide: { x: STAGE_WIDTH - 60, y: height - 24 },
                    compact: {
                      x: COMPACT_WIDTH - 40,
                      y: compactHeight - 24,
                    },
                  },
                }
              : undefined
          }
          className="canopy-lab-stage"
        >
          {children}
        </Stage>
      </div>
      <Button
        size="compact"
        variant="ghost"
        onClick={(): void => setRun((count) => count + 1)}
      >
        Replay
      </Button>
    </div>
  );
}

export function LabWindow({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <Window
      title={title}
      toolbar={
        <Button
          size="compact"
          variant="ghost"
          iconOnly
          aria-label="More actions"
          tabIndex={-1}
        >
          <MoreHorizontalIcon />
        </Button>
      }
      className="canopy-lab-window"
    >
      {children}
    </Window>
  );
}

export function NameWithin({
  name,
  text,
  children,
}: {
  readonly name: string;
  readonly text: string;
  readonly children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const match = Array.from(
      ref.current?.querySelectorAll('button') ?? [],
    ).find((button) => (button.textContent ?? '').trim().startsWith(text));
    match?.setAttribute('data-target', name);
  });
  return (
    <div ref={ref} className="contents">
      {children}
    </div>
  );
}

'use client';

import {
  ArrowUp,
  Check,
  ChevronDown,
  GitMerge,
  Mic,
  MousePointer2,
  Plus,
  TriangleAlert,
} from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { ThinkingSpinner } from '@canopy/ui-shared/components';
import { ClaudeLogo, CodexLogo } from '@canopy/ui-shared/icons';
import type { FeatureDemoId } from '@/components/landing/app-demo/demo-timelines';
import styles from './feature-scenes.module.css';

const STAGE_WIDTH = 757;
const STAGE_HEIGHT = 848;
const COMPACT_MEDIA = '(max-width: 719px)';
const COMPACT_WIDTH = 565;

const ENTER_REST = 150;
const ENTER_SHARE = 0.25;

function useScene(
  durations: readonly number[],
  poster: number,
  fade = true,
): {
  ref: RefObject<HTMLDivElement | null>;
  step: number;
  still: boolean;
  hidden: boolean;
} {
  const ref = useRef<HTMLDivElement | null>(null);
  const [step, setStep] = useState(0);
  const [cut, setCut] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [still, setStill] = useState(false);
  const entering = useRef(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const fit = (): void => {
      const scale = window.matchMedia(COMPACT_MEDIA).matches
        ? element.clientWidth / COMPACT_WIDTH
        : Math.min(
            element.clientWidth / STAGE_WIDTH,
            element.clientHeight / STAGE_HEIGHT,
          );
      element.style.setProperty('--fs-scale', String(scale));
    };
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(element);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMotion = (): void => setStill(motion.matches);
    onMotion();
    motion.addEventListener('change', onMotion);
    const view = new IntersectionObserver(
      ([entry]) => {
        const shown = entry?.isIntersecting ?? false;
        if (shown) entering.current = true;
        setPlaying(shown);
      },
      { threshold: ENTER_SHARE },
    );
    view.observe(element);
    return () => {
      resize.disconnect();
      view.disconnect();
      motion.removeEventListener('change', onMotion);
    };
  }, []);

  useEffect(() => {
    if (still) return;
    if (!playing) {
      const reset = window.setTimeout(() => {
        setStep(0);
        setCut(0);
      }, 0);
      return () => window.clearTimeout(reset);
    }
    const last = step === durations.length - 1;
    const first = step === 0 && cut === 0 && entering.current;
    const timer = window.setTimeout(
      () => {
        entering.current = false;
        if (cut === 1) {
          setStep(0);
          setCut(2);
        } else if (cut === 2) {
          setCut(0);
        } else if (last && fade) {
          setCut(1);
        } else if (last) {
          setStep(0);
        } else {
          setStep(step + 1);
        }
      },
      cut === 1
        ? 700
        : cut === 2
          ? 600
          : first
            ? Math.min(ENTER_REST, durations[step] ?? ENTER_REST)
            : durations[step],
    );
    return () => window.clearTimeout(timer);
  }, [cut, durations, fade, playing, step, still]);

  return { ref, step: still ? poster : step, still, hidden: cut !== 0 };
}

function Typed({
  text,
  active,
  done,
  cps,
}: {
  text: string;
  active: boolean;
  done: boolean;
  cps: number;
}): JSX.Element {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!active) {
      const reset = window.setTimeout(() => setCount(0), 0);
      return () => window.clearTimeout(reset);
    }
    const timer = window.setInterval(
      () => setCount((value) => Math.min(text.length, value + 1)),
      1000 / cps,
    );
    return () => window.clearInterval(timer);
  }, [active, cps, text]);
  const shown = done ? text.length : active ? count : 0;
  return (
    <>
      {text.slice(0, shown)}
      <span className={styles.caret} data-on={active && shown < text.length} />
    </>
  );
}

const STREAM_BURSTS = [2, 1, 3, 1, 2, 2, 1, 3] as const;
const STREAM_BEAT_MS = 110;

function Stream({
  text,
  upTo,
  still,
}: {
  text: string;
  upTo: number;
  still: boolean;
}): JSX.Element {
  const words = text.split(' ');
  const [shown, setShown] = useState(upTo);
  const beat = useRef(0);
  useEffect(() => {
    if (still || shown === upTo) return;
    if (shown > upTo) {
      const reset = window.setTimeout(() => setShown(upTo), 0);
      return () => window.clearTimeout(reset);
    }
    const timer = window.setTimeout(() => {
      beat.current += 1;
      const burst = STREAM_BURSTS[beat.current % STREAM_BURSTS.length] ?? 1;
      setShown(Math.min(upTo, shown + burst));
    }, STREAM_BEAT_MS);
    return () => window.clearTimeout(timer);
  }, [shown, still, upTo]);
  return (
    <>
      {words.map((word, index) => (
        <span
          key={index}
          className={
            index < (still ? upTo : Math.min(shown, upTo))
              ? styles.word
              : styles.wordWaiting
          }
        >
          {word}{' '}
        </span>
      ))}
    </>
  );
}

function Scene({
  scene,
  hidden,
  sceneRef,
  children,
}: {
  scene: string;
  hidden: boolean;
  sceneRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}): JSX.Element {
  return (
    <div ref={sceneRef} className={styles.scene} data-scene={scene}>
      <div className={styles.stage} data-hidden={hidden}>
        {children}
      </div>
    </div>
  );
}

function vars(values: Record<string, string>): CSSProperties {
  return values;
}

function Swap({
  second,
  children,
}: {
  second: boolean;
  children: [ReactNode, ReactNode];
}): JSX.Element {
  return (
    <span className={styles.swap} data-second={second}>
      <span>{children[0]}</span>
      <span>{children[1]}</span>
    </span>
  );
}

function ComposerBox({
  children,
  button,
  pressed,
  tall,
}: {
  children: ReactNode;
  button: 'send' | 'mic';
  pressed?: boolean;
  tall?: boolean;
}): JSX.Element {
  return (
    <div className={styles.composerBox} data-tall={tall ?? false}>
      <p className={styles.composerText}>{children}</p>
      <span className={styles.plus}>
        <Plus size={20} strokeWidth={1.5} />
      </span>
      <span className={styles.blue} data-pressed={pressed ?? false}>
        {button === 'send' ? (
          <ArrowUp size={20} strokeWidth={2} />
        ) : (
          <Mic size={20} strokeWidth={1.75} />
        )}
      </span>
    </div>
  );
}

function Cursor({
  at,
  pressed,
}: {
  at: string;
  pressed: boolean;
}): JSX.Element {
  return (
    <span className={styles.cursor} data-at={at} data-pressed={pressed}>
      <MousePointer2 size={28} strokeWidth={1.5} />
    </span>
  );
}

const CLAUDE = <ClaudeLogo width={20} height={20} />;
const GPT = <CodexLogo width={20} height={20} />;

const WORKFLOW_PROMPT =
  'Claude writes the code, GPT reviews it, then run the tests.';

const WORKFLOW_TIMES = [
  2200, 3900, 550, 1900, 320, 240, 240, 1500, 1300, 1100, 850, 1500, 1000, 320,
  1500,
] as const;

const MARK_FACE = 'M24 3 43 24 24 45 5 24Z';
const MARK_TURNED = 'M24 3 5 24 24 45 43 24Z';
const MARK_TURN = {
  attributeName: 'd',
  begin: 'indefinite',
  calcMode: 'spline',
  dur: '5.6s',
  keySplines: '0.37 0 0.63 1;0.37 0 0.63 1',
  keyTimes: '0;0.5;1',
  repeatCount: 'indefinite',
  values: `${MARK_FACE};${MARK_TURNED};${MARK_FACE}`,
} as const;

function Mark({
  still,
  turning,
}: {
  still: boolean;
  turning: boolean;
}): JSX.Element {
  const first = useRef<SVGAnimateElement | null>(null);
  const second = useRef<SVGAnimateElement | null>(null);
  useEffect(() => {
    if (still || !turning) return;
    const one = first.current;
    const two = second.current;
    const start = window.setTimeout(() => {
      one?.beginElement();
      two?.beginElementAt(1.4);
    }, 40);
    return () => {
      window.clearTimeout(start);
      one?.endElement();
      two?.endElement();
    };
  }, [still, turning]);
  return (
    <svg className={styles.mark} viewBox="0 0 48 48" aria-hidden="true">
      <path d={MARK_FACE}>
        {still ? null : <animate ref={first} {...MARK_TURN} />}
      </path>
      <path d={MARK_FACE}>
        {still ? null : <animate ref={second} {...MARK_TURN} />}
      </path>
    </svg>
  );
}

function WorkflowScene(): JSX.Element {
  const { ref, step, still, hidden } = useScene(WORKFLOW_TIMES, 11, false);
  const picked = step >= 11;
  const morphing = step === 14;
  const writing = step === 1 || step === 2;
  const steps = [
    { title: 'Write the code', mark: CLAUDE, model: 'Opus 5.5' },
    { title: 'Review it', mark: GPT, model: 'GPT 6.2 Astra' },
    { title: 'Run the tests' },
  ];
  return (
    <Scene scene="workflow" hidden={hidden} sceneRef={ref}>
      <div
        className={styles.empty}
        data-on={step <= 2}
        data-mark={step <= 2 || morphing}
        data-morph={morphing}
      >
        <Mark still={still} turning={step <= 2} />
        <p className={styles.emptyTitle}>New workflow</p>
        <p className={styles.emptyBody}>
          Describe the steps and who runs each one.
        </p>
      </div>

      <p
        className={styles.bubble}
        data-shown={step >= 3}
        data-leaving={morphing}
      >
        {WORKFLOW_PROMPT}
      </p>
      <div className={styles.workflow} data-morph={morphing}>
        <p className={styles.making} data-on={step === 3}>
          <span className={styles.shimmer}>Creating workflow</span>
        </p>
        <h3
          className={styles.workflowTitle}
          data-shown={step >= 4}
          style={vars({ '--i': '1' })}
        >
          Review PR
        </h3>
        <ol className={styles.steps}>
          {steps.map((item, index) => (
            <li
              key={item.title}
              className={styles.step}
              data-shown={step >= 5 + index}
              style={vars({ '--i': String(index + 2) })}
            >
              {index > 0 ? <span className={styles.stepLink} /> : null}
              <span className={styles.stepNumber}>{index + 1}</span>
              <span className={styles.stepText}>
                <span className={styles.title}>{item.title}</span>
              </span>
              {item.model ? (
                <span
                  className={styles.select}
                  data-open={index === 1 && (step === 9 || step === 10)}
                >
                  {index === 1 ? (
                    <Swap second={picked}>
                      <span className={styles.selectValue}>
                        {item.mark}
                        {item.model}
                      </span>
                      <span className={styles.selectValue}>
                        {GPT}
                        GPT 6.2 Sol
                      </span>
                    </Swap>
                  ) : (
                    <span className={styles.selectValue}>
                      {item.mark}
                      {item.model}
                    </span>
                  )}
                  <ChevronDown size={20} strokeWidth={1.5} />
                </span>
              ) : null}
            </li>
          ))}
        </ol>
        <div
          className={styles.confirm}
          data-shown={step >= 7}
          style={vars({ '--i': '5' })}
        >
          <span className={styles.continue} data-pressed={step === 13}>
            Create workflow
          </span>
        </div>
        <div
          className={styles.menu}
          data-menu="model"
          data-on={step === 9 || step === 10}
        >
          <span className={styles.menuRow}>
            {GPT}
            GPT 6.2 Astra
            <Check size={20} strokeWidth={1.5} />
          </span>
          <span className={styles.menuRow} data-hover={step === 10}>
            {GPT}
            GPT 6.2 Sol
          </span>
        </div>
      </div>

      <div className={styles.dock}>
        <ComposerBox button="send" pressed={step === 2} tall={writing}>
          <span className={styles.placeholder} data-on={!writing}>
            Describe a workflow
          </span>
          <Typed
            text={WORKFLOW_PROMPT}
            active={writing}
            done={step === 2}
            cps={16}
          />
        </ComposerBox>
        <div className={styles.settings}>
          <span className={styles.settingsModel}>
            {CLAUDE}
            Opus 5.5
          </span>
          <span>High</span>
          <svg
            className={`${styles.ring} ${styles.settingsEnd}`}
            viewBox="0 0 24 24"
            width="22"
            height="22"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <circle
              cx="12"
              cy="12"
              r="9"
              pathLength={100}
              style={{ strokeDashoffset: 66 }}
            />
          </svg>
        </div>
      </div>

      <Cursor
        at={
          step === 8 || step === 9
            ? 'model'
            : step === 10
              ? 'model-option'
              : step === 11
                ? 'rest'
                : step === 12 || step === 13
                  ? 'create'
                  : step === 14
                    ? 'done'
                    : 'off'
        }
        pressed={false}
      />
    </Scene>
  );
}

type TaskState =
  | 'running'
  | 'script'
  | 'unread'
  | 'question'
  | 'idle'
  | 'merged';

const TASK_ROWS = [
  {
    title: 'Fix flaky payout test',
    name: 'tuatara',
    plus: 14,
    minus: 6,
    state: 'running',
    time: 'now',
  },
  {
    title: 'Add CSV export to invoices',
    name: 'gorilla',
    plus: 184,
    minus: 12,
    state: 'unread',
    time: '2m',
  },
  {
    title: 'Dark mode for settings',
    name: 'pangolin',
    plus: 96,
    minus: 27,
    state: 'running',
    time: 'now',
  },
  {
    title: 'Upgrade the build',
    name: 'heron',
    plus: 38,
    minus: 57,
    state: 'question',
    time: '1m',
  },
  {
    title: 'Rate limit the public API',
    name: 'lynx',
    plus: 211,
    minus: 48,
    state: 'idle',
    time: '1h',
  },
] as const satisfies readonly {
  title: string;
  name: string;
  plus: number;
  minus: number;
  state: TaskState;
  time: string;
}[];

const TASK_CHANGES: readonly {
  readonly row: number;
  readonly state?: TaskState;
  readonly time?: string;
}[] = [
  { row: 2, state: 'unread' },
  { row: 1, time: '3m' },
  { row: 3, state: 'script', time: 'now' },
  { row: 4, state: 'merged' },
  { row: 1, state: 'idle' },
  { row: 2, time: '1m' },
  { row: 0, state: 'unread' },
  { row: 3, state: 'running' },
  { row: 2, state: 'running', time: 'now' },
  { row: 0, state: 'running' },
  { row: 1, state: 'unread', time: '2m' },
  { row: 3, state: 'question', time: '1m' },
  { row: 4, state: 'idle' },
];

const TASKS = TASK_ROWS.map((row, index) => {
  const states: TaskState[] = [row.state];
  const times: string[] = [row.time];
  for (const change of TASK_CHANGES.slice(0, -1)) {
    const mine = change.row === index;
    states.push(
      (mine ? change.state : undefined) ?? states.at(-1) ?? row.state,
    );
    times.push((mine ? change.time : undefined) ?? times.at(-1) ?? row.time);
  }
  return { ...row, states, times };
});

const EDITS = [
  [3, 0],
  [0, 2],
  [5, 1],
  [2, 0],
  [1, 1],
  [4, 0],
] as const;

const PARALLEL_TIMES: readonly number[] = TASK_CHANGES.map(() => 1700);

function Roll({
  values,
  value,
}: {
  values: readonly string[];
  value: string;
}): JSX.Element {
  const options = [...new Set(values)];
  const at = options.indexOf(value);
  return (
    <span className={styles.roll}>
      {options.map((option, index) => (
        <span
          key={option}
          data-at={index === at ? 'here' : index < at ? 'gone' : 'next'}
        >
          {option}
        </span>
      ))}
    </span>
  );
}

function TaskRow({
  task,
  index,
  step,
  ticks,
}: {
  task: (typeof TASKS)[number];
  index: number;
  step: number;
  ticks: number;
}): JSX.Element {
  const state = task.states[step] ?? 'idle';
  let plus = task.plus;
  let minus = task.minus;
  for (let tick = 0; tick < ticks; tick++) {
    const edit = EDITS[(tick + index) % EDITS.length];
    plus += edit?.[0] ?? 0;
    minus += edit?.[1] ?? 0;
  }
  const working = state === 'running' || state === 'script';
  const dot = state === 'unread' || state === 'question';
  return (
    <li className={styles.task} data-selected={index === 0} data-state={state}>
      <span className={styles.taskState}>
        <span className={styles.glyph} data-on={working}>
          <ThinkingSpinner tone="accent" sizePx={22} />
        </span>
        <span className={styles.glyph} data-on={dot}>
          <span className={styles.dot} />
        </span>
      </span>
      <span className={styles.taskText}>
        <span className={styles.title}>{task.title}</span>
        <span className={styles.branch}>
          <span
            className={`${styles.branchName} ${state === 'script' ? styles.shimmer : ''}`}
          >
            {task.name}
          </span>
          <span className={styles.added}>+{plus}</span>
          <span className={styles.removed}>-{minus}</span>
        </span>
      </span>
      <span className={styles.taskTime} data-merged={state === 'merged'}>
        <span className={styles.mergedMark}>
          <GitMerge size={22} strokeWidth={1.75} />
        </span>
        <Roll values={task.times} value={task.times[step] ?? ''} />
      </span>
    </li>
  );
}

function ParallelScene(): JSX.Element {
  const { ref, step, still, hidden } = useScene(PARALLEL_TIMES, 0, false);
  const [ticks, setTicks] = useState<readonly number[]>(() =>
    TASKS.map(() => 0),
  );
  const now = useRef(step);
  useEffect(() => {
    now.current = step;
  }, [step]);
  useEffect(() => {
    if (still) return;
    let turn = 0;
    const timer = window.setInterval(() => {
      turn += 1;
      const target = turn % TASKS.length;
      if (TASKS[target]?.states[now.current] !== 'running') return;
      setTicks((current) =>
        current.map((value, index) =>
          index === target ? Math.min(12, value + 1) : value,
        ),
      );
    }, 900);
    return () => window.clearInterval(timer);
  }, [still]);
  return (
    <Scene scene="parallel" hidden={hidden} sceneRef={ref}>
      <ul className={styles.tasks}>
        {TASKS.map((task, index) => (
          <TaskRow
            key={task.name}
            task={task}
            index={index}
            step={step}
            ticks={ticks[index] ?? 0}
          />
        ))}
      </ul>
    </Scene>
  );
}

const OPUS = { mark: CLAUDE, name: 'Opus 5.5', provider: 'Claude' } as const;
const SOL = { mark: GPT, name: 'GPT 6.2 Sol', provider: 'Codex' } as const;

const CHATS = [
  {
    prompt: 'Add an Excel export next to the CSV one.',
    from: OPUS,
    to: SOL,
    resets: '12:30 PM',
    before:
      'The CSV export builds its rows in one place, so the Excel one can share them. I added a writer beside the CSV one and am wiring it into the',
    after:
      'Wired the Excel writer into the export menu. Invoices now export to Excel next to CSV, with the same columns and totals. All 18 export tests pass.',
    usage: [84, 93, 71],
  },
  {
    prompt: 'Why is the settings page slow to open?',
    from: SOL,
    to: OPUS,
    resets: '3:00 PM',
    before:
      'It loads every provider\u2019s models before it shows anything. The profile has 1.4s in that one request, so I am moving it behind the',
    after:
      'Moved the model list behind the tab that needs it. Settings now opens in 180ms, and the list loads when you open Models.',
    usage: [71, 90, 84],
  },
] as const;

const CHAT_TIMES = [
  1100, 2600, 1500, 1100, 900, 700, 350, 1100, 3200, 3000,
] as const;
const CHAT_STEPS = CHAT_TIMES.length;
const LIMIT_TIMES = [...CHAT_TIMES, ...CHAT_TIMES] as const;

function Thread({
  chat,
  at,
  place,
  still,
}: {
  chat: (typeof CHATS)[number];
  at: number;
  place: 'current' | 'above' | 'below';
  still: boolean;
}): JSX.Element {
  return (
    <div className={styles.thread} data-place={place}>
      <p className={styles.bubble}>{chat.prompt}</p>
      <p className={styles.threadText}>
        <Stream
          text={chat.before}
          upTo={at >= 1 ? chat.before.split(' ').length : 0}
          still={still}
        />
      </p>
      <p className={styles.marker} data-on={at >= 7}>
        <span>
          {chat.to.mark}
          Continued with {chat.to.name}
        </span>
      </p>
      <p className={styles.threadText}>
        <Stream
          text={chat.after}
          upTo={at >= 8 ? chat.after.split(' ').length : 0}
          still={still}
        />
      </p>
    </div>
  );
}

function LimitScene(): JSX.Element {
  const { ref, step, still, hidden } = useScene(
    LIMIT_TIMES,
    CHAT_STEPS - 1,
    false,
  );
  const index = Math.floor(step / CHAT_STEPS) % CHATS.length;
  const at = step % CHAT_STEPS;
  const chat = CHATS[index] ?? CHATS[0];
  const switched = at >= 7;
  const atLimit = at >= 2 && at < 7;
  const model = switched ? chat.to : chat.from;
  const usage =
    at === 0
      ? chat.usage[0]
      : at === 1
        ? chat.usage[1]
        : at < 7
          ? 100
          : chat.usage[2];
  const menu = at === 4 || at === 5 || at === 6;
  return (
    <Scene scene="limit" hidden={hidden} sceneRef={ref}>
      {CHATS.map((item, itemIndex) => {
        const current = itemIndex === index;
        const leaving = at < 2;
        return (
          <Thread
            key={item.prompt}
            chat={item}
            at={current ? at : leaving ? CHAT_STEPS - 1 : -1}
            place={current ? 'current' : leaving ? 'above' : 'below'}
            still={still}
          />
        );
      })}

      <div className={styles.notice} data-on={atLimit}>
        <span className={styles.noticeIcon}>
          <TriangleAlert size={20} strokeWidth={1.75} />
        </span>
        <span className={styles.noticeText}>
          <span className={styles.title}>
            {chat.from.provider} usage limit reached.
          </span>
          <span className={styles.noticeSub}>Resets at {chat.resets}.</span>
        </span>
        <span className={styles.continue} data-pressed={at === 4}>
          Continue
          <ChevronDown size={20} strokeWidth={1.5} />
        </span>
      </div>
      <div className={styles.menu} data-menu="continue" data-on={menu}>
        <span className={styles.menuRow} data-hover={at === 5 || at === 6}>
          Continue with {chat.to.provider}
        </span>
        <span className={styles.menuRow}>Choose provider</span>
      </div>

      <div className={styles.dock}>
        <ComposerBox button="mic">
          <span className={styles.placeholder} data-on>
            Send a message
          </span>
        </ComposerBox>
        <div className={styles.settings}>
          <span className={styles.settingsModel}>
            {model.mark}
            {model.name}
          </span>
          <span>High</span>
          <span className={styles.settingsEnd}>Full access</span>
          <svg
            className={styles.ring}
            data-full={usage >= 100}
            viewBox="0 0 24 24"
            width="22"
            height="22"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <circle
              cx="12"
              cy="12"
              r="9"
              pathLength={100}
              style={{ strokeDashoffset: 100 - usage }}
            />
          </svg>
        </div>
      </div>

      <Cursor
        at={
          at === 3 || at === 4
            ? 'continue'
            : at === 5 || at === 6
              ? 'continue-option'
              : at === 7
                ? 'rest'
                : 'off'
        }
        pressed={at === 6}
      />
    </Scene>
  );
}

export function FeatureScene({ id }: { id: FeatureDemoId }): JSX.Element {
  switch (id) {
    case 'workflow':
      return <WorkflowScene />;
    case 'parallel':
      return <ParallelScene />;
    case 'limit':
      return <LimitScene />;
  }
}

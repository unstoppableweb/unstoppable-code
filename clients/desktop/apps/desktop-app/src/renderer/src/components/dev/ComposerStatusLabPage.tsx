import { useMemo, useRef, useState, type JSX, type RefObject } from 'react';
import type { Descendant } from 'slate';
import { Transforms } from 'slate';
import {
  buildEditorValueFromMessage,
  ComposerEditor,
  createChatEditor,
  focusEditor,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import {
  BUBBLE_SURFACE_CLASS,
  CHAT_COMPOSER_SHELL_CLASS,
  ChatComposerToolbar,
  PICKER_GAP,
  ThinkingLevelControl,
  ThinkingLevelPanelPicker,
  UsageIndicator,
  UsageIndicatorAccountSummary,
  type UsageIndicatorContextBreakdown,
  type UsageIndicatorUsage,
  buildPlanModeChip,
  ComposerSendButton,
  defaultChatPlaceholder,
} from '@canopy/ui-shared';
import {
  ChatComposerToolbarChip,
  ChoiceField,
  DictationComposerRow,
  SettingsSelect,
  Surface,
  ResizeRailIndicator,
} from '@canopy/ui-shared/components';
import {
  THINKING_LEVELS as CANONICAL_THINKING_LEVELS,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import type {
  ApprovalMode,
  FileIndexEntry,
  RepoFileIndex,
  SlashCommandData,
} from '@canopy/desktop-shared/types';
import { useComposerMenu } from '@/hooks/useComposerMenu';
import { LabSlider } from './LabSlider';
import { getSlashCommandInsertText } from '@/hooks/useSlashCommands';
import {
  buildComposerCommands,
  getComposerAction,
} from '@/lib/composerCommands';
import { searchFileMentions } from '@/lib/fileMentionSearch';
import { ApprovalModePicker } from '@/components/chat/ApprovalModePicker';
import { ComposerPlusMenu } from '@/components/shared/ComposerPlusMenu';
import { VoiceInputButton } from '@/components/shared/VoiceInputButton';
import { createSlateVoiceTarget } from '@/lib/voice/insert-into-slate';
import { useVoiceTranscription } from '@/hooks/useVoiceTranscription';
import { ScriptedVoiceProvider } from './composerLabVoice';
import {
  buildChatComposerPlusItems,
  buildFastModeChip,
  runComposerAction,
  ComposerStatusRow,
  expandedComposerEditorContainerClassName,
  ONE_LINE_COMPOSER_BOX_STYLE,
  ONE_LINE_COMPOSER_CLASS_NAMES,
  useAnimatedComposerBox,
  useOneLineComposer,
  useStatusRowCompact,
} from '@/components/chat/ComposerLayout';
import { applyChatWidth, applyTheme } from '@/lib/theme';
import { DICTATION_SHORTCUT_LABEL } from '@/lib/keyboardShortcuts';
import { ModelPicker } from '@/components/chat/ModelPicker';
import {
  getEffectiveSupportedThinkingLevelsForModel,
  getModelContextWindow,
  getModelDisplayName,
  getProviderForModel,
  modelConfigForProviderSupportsFastMode,
  type ModelHarness,
} from '@canopy/desktop-shared/types';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import type { BillingFramework } from '@/lib/chatBillingFramework';
import {
  ComposerVoiceOptionsLab,
  useFakeSpeechLevel,
} from './ComposerVoiceOptionsLab';

const THINKING_LEVELS: readonly ThinkingLevel[] =
  CANONICAL_THINKING_LEVELS.filter(
    (level) => level !== 'low' && level !== 'ultra',
  );

function labUsage(
  contextTokens: number,
  contextWindow: number,
  model: string,
): UsageIndicatorUsage {
  return {
    contextTokens,
    contextWindow,
    totalCostUsd: 0.42,
    inputTokens: 1_200,
    outputTokens: 340,
    cacheReadInputTokens: 90_000,
    cacheCreationInputTokens: 0,
    durationMs: 184_000,
    numTurns: 3,
    model,
  };
}

function labContextBreakdown(
  usage: UsageIndicatorUsage,
): UsageIndicatorContextBreakdown {
  const used = usage.contextTokens;
  const window = usage.contextWindow;
  const share = (fraction: number): number => Math.round(used * fraction);
  const buffer = Math.round(window * 0.033);
  return {
    maxTokens: window,
    categories: [
      { name: 'Messages', tokens: share(0.878), kind: 'used' },
      { name: 'Memory files', tokens: share(0.075), kind: 'used' },
      { name: 'System tools', tokens: share(0.017), kind: 'used' },
      { name: 'MCP tools', tokens: share(0.017), kind: 'used' },
      { name: 'Skills', tokens: share(0.008), kind: 'used' },
      { name: 'System prompt', tokens: share(0.005), kind: 'used' },
      { name: 'Autocompact buffer', tokens: buffer, kind: 'buffer' },
      {
        name: 'Free space',
        tokens: Math.max(0, window - used - buffer),
        kind: 'free',
      },
      { name: 'MCP tools (deferred)', tokens: 97_900, kind: 'deferred' },
      { name: 'System tools (deferred)', tokens: 22_600, kind: 'deferred' },
    ],
  };
}

function hoursFromNow(hours: number): number {
  return Date.now() + hours * 3_600_000;
}

const PANEL_MIN_WIDTH = 320;
const PANEL_MAX_WIDTH = 1000;
const PANEL_WIDTH_STEP = 10;

function PanelResizeHandle({
  panelRef,
  onResize,
}: {
  readonly panelRef: RefObject<HTMLElement | null>;
  readonly onResize: (width: number) => void;
}): JSX.Element {
  const resizeTo = (clientX: number): void => {
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    onResize(Math.round(2 * (clientX - (rect.left + rect.width / 2))));
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize chat panel"
      className="absolute inset-y-0 right-0 z-10 group flex w-2 cursor-col-resize justify-center"
      onPointerDown={(event): void => {
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
      }}
      onPointerMove={(event): void => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          resizeTo(event.clientX);
        }
      }}
    >
      <ResizeRailIndicator active={false} />
    </div>
  );
}

function LabField({
  label,
  children,
}: {
  readonly label: string;
  readonly children: JSX.Element;
}): JSX.Element {
  return (
    <div className="flex items-center gap-2 text-xs fg-secondary">
      <span aria-hidden="true">{label}</span>
      {children}
    </div>
  );
}

const LAB_SLASH_COMMANDS: SlashCommandData[] = [
  {
    name: 'review',
    description: 'Review the current diff for bugs and cleanups',
    section: 'discovered',
  },
  {
    name: 'commit',
    description: 'Write a commit message and commit the staged changes',
    section: 'discovered',
  },
  {
    name: 'test',
    description: 'Run the tests that cover the changed files',
    argumentHint: '[pattern]',
    section: 'discovered',
  },
  {
    name: 'explain',
    description: 'Explain how a file or symbol works',
    argumentHint: '<path>',
    section: 'discovered',
  },
];

function labFile(relativePath: string): FileIndexEntry {
  return {
    relativePath,
    filename: relativePath.split('/').pop() ?? relativePath,
    absolutePath: `/lab/canopy/${relativePath}`,
    isIgnored: false,
  };
}

const LAB_FILE_REPOS: RepoFileIndex[] = [
  {
    repoId: 'lab-repo',
    repoName: 'canopy',
    absolutePath: '/lab/canopy',
    rootKind: 'git-repo',
    files: [
      'README.md',
      'package.json',
      'src/upload/uploader.ts',
      'src/upload/uploader.test.ts',
      'src/upload/mock-server.ts',
      'src/components/Composer.tsx',
      'src/components/ComposerToolbar.tsx',
      'docs/testing.md',
    ].map(labFile),
  },
];

const LAB_ITERATIONS = [
  { id: 1, label: 'Iteration 1 (committed)' },
  { id: 2, label: 'Iteration 2 (effort panel)' },
  { id: 3, label: 'Iteration 3 (fast mode first)' },
  { id: 4, label: 'Iteration 4' },
  { id: 5, label: 'Iteration 5' },
  { id: 6, label: 'Iteration 6 (no chevrons)' },
] as const;
type LabIteration = (typeof LAB_ITERATIONS)[number]['id'];

function readIterationFromUrl(): LabIteration {
  const value = Number(
    new URLSearchParams(window.location.search).get('iteration'),
  );
  return LAB_ITERATIONS.find((option) => option.id === value)?.id ?? 1;
}

function nearestSupportedLevel(
  level: ThinkingLevel | undefined,
  supported: readonly ThinkingLevel[],
): ThinkingLevel | undefined {
  if (level === undefined || supported.includes(level)) return level;
  for (
    let at = CANONICAL_THINKING_LEVELS.findIndex((entry) => entry === level);
    at >= 0;
    at -= 1
  ) {
    const candidate = CANONICAL_THINKING_LEVELS[at];
    if (candidate !== undefined && supported.includes(candidate)) {
      return candidate;
    }
  }
  return supported[0];
}

export function ComposerStatusLabPage(): JSX.Element {
  const [iteration, setIteration] =
    useState<LabIteration>(readIterationFromUrl);
  const [dark, setDark] = useState(true);
  const [width, setWidth] = useState(720);
  const [contextPercent, setContextPercent] = useState(12);
  const [showLimits, setShowLimits] = useState(true);
  const [modelId, setModelId] = useState('opus[1m]');
  const [modelRoute, setModelRoute] = useState<{
    billing?: BillingFramework;
    harness?: ModelHarness;
  }>({});
  const [autoModel, setAutoModel] = useState(false);
  const [thinking, setThinking] = useState<ThinkingLevel | undefined>('medium');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('auto');
  const [planMode, setPlanMode] = useState(false);
  const [fastMode, setFastMode] = useState(false);
  const [fastOffered, setFastOffered] = useState(true);
  const [fiveHourPercent, setFiveHourPercent] = useState(5);
  const [weeklyPercent, setWeeklyPercent] = useState(2);
  const [streaming, setStreaming] = useState(false);
  const [showVoiceOptions, setShowVoiceOptions] = useState(false);
  const editor = useMemo(() => createChatEditor(), []);
  const [draftValue, setDraftValue] = useState<Descendant[]>(() =>
    buildEditorValueFromMessage('', []),
  );
  const [voiceProvider] = useState(() => new ScriptedVoiceProvider());
  const voiceTarget = useMemo(() => createSlateVoiceTarget(editor), [editor]);
  const voice = useVoiceTranscription({
    target: voiceTarget,
    provider: voiceProvider,
    onFinalCommitted: (): void => {
      setDraftValue(structuredClone(editor.children));
    },
  });
  const voiceRecording =
    voice.state === 'connecting' || voice.state === 'listening';
  const readFakeLevel = useFakeSpeechLevel();
  const voiceButton = (): JSX.Element => (
    <VoiceInputButton
      state={voice.state}
      error={null}
      onStart={(): void => void voice.start()}
      onStop={(): void => void voice.stop()}
      shortcut={DICTATION_SHORTCUT_LABEL}
    />
  );

  const boxRef = useRef<HTMLDivElement>(null);
  const hasDraftText = serializeEditorValue(draftValue).text.length > 0;
  const [, setSelectionRevision] = useState(0);
  const composerMenu = useComposerMenu(editor, {
    enabled: true,
    dollar: false,
    scopeKey: 'lab',
    onChange: () => setDraftValue(structuredClone(editor.children)),
  });
  const fastAvailable =
    fastOffered &&
    modelConfigForProviderSupportsFastMode(
      getProviderForModel(modelId) ?? 'claude',
    );
  const composerCommands = useMemo(
    () =>
      buildComposerCommands(LAB_SLASH_COMMANDS, {
        home: false,
        fast: fastAvailable,
      }),
    [fastAvailable],
  );
  const syncDraft = (): void => setDraftValue(structuredClone(editor.children));
  const handleSelectCommand = (command: SlashCommandData): void => {
    const action = getComposerAction(command);
    if (action) {
      runComposerAction(action, {
        controller: composerMenu,
        handlers: {
          plan: () => setPlanMode((on) => !on),
          fast: () => setFastMode((on) => !on),
          thinking: () =>
            setThinking((level) => {
              const index = level ? THINKING_LEVELS.indexOf(level) : -1;
              return THINKING_LEVELS[(index + 1) % THINKING_LEVELS.length];
            }),
          model: () => {},
          plugins: () => {},
          attach: () => {},
          schedule: () => {},
        },
        syncDraft,
        onUnavailable: () => {},
      });
      return;
    }
    composerMenu.consumeTrigger();
    Transforms.insertText(editor, getSlashCommandInsertText(command));
    syncDraft();
    focusEditor(editor);
  };
  const inline = useOneLineComposer({
    boxRef,
    hasDraftText,
    allowed: true,
    draftRevision: draftValue,
  });
  useAnimatedComposerBox(boxRef);
  const statusRowRef = useRef<HTMLDivElement>(null);
  const statusRowCompact = useStatusRowCompact(statusRowRef);

  const isCodex = getProviderForModel(modelId) === 'codex';
  const modelLabel = getModelDisplayName(modelId);
  const contextWindow = getModelContextWindow(modelId) ?? 200_000;
  const modelLevels = getEffectiveSupportedThinkingLevelsForModel(
    modelId,
    modelRoute.billing === 'ai-credits' || isGatewayOnlyModel(modelId),
    isCodex ? 'codex' : 'claude',
    modelRoute.harness,
  );
  const thinkingLevels: readonly ThinkingLevel[] =
    iteration >= 2 &&
    modelId === 'gpt-6.3-astra' &&
    !autoModel &&
    modelRoute.billing !== 'ai-credits' &&
    (modelRoute.harness ?? 'codex') === 'codex'
      ? [...modelLevels, 'persistent']
      : modelLevels;
  const shownThinking = nearestSupportedLevel(thinking, thinkingLevels);
  const usage = labUsage(
    Math.round((contextWindow * contextPercent) / 100),
    contextWindow,
    modelId,
  );
  const panelWidth = width;
  const panelRef = useRef<HTMLElement | null>(null);
  const widthSliderRef = useRef<HTMLInputElement | null>(null);
  const pendingWidthRef = useRef(width);
  const widthFrameRef = useRef<number | null>(null);
  const resizePanel = (raw: number): void => {
    if (Math.abs(raw - pendingWidthRef.current) < PANEL_WIDTH_STEP) return;
    const next = Math.min(
      PANEL_MAX_WIDTH,
      Math.max(
        PANEL_MIN_WIDTH,
        Math.round(raw / PANEL_WIDTH_STEP) * PANEL_WIDTH_STEP,
      ),
    );
    pendingWidthRef.current = next;
    if (panelRef.current) panelRef.current.style.width = `${next}px`;
    if (widthFrameRef.current !== null) return;
    widthFrameRef.current = window.requestAnimationFrame((): void => {
      widthFrameRef.current = null;
      setWidth(pendingWidthRef.current);
    });
  };
  const compact = panelWidth < 640;

  const accountUsage = showLimits ? (
    <UsageIndicatorAccountSummary
      providerLabel={isCodex ? 'Codex' : 'Claude'}
      account="daniil@example.com"
      plan={isCodex ? 'ChatGPT Pro' : 'Claude Max 20x'}
      limits={[
        {
          id: 'five-hour',
          label: '5-hour limit',
          usedPercent: fiveHourPercent,
          resetsAt: hoursFromNow(2.75),
        },
        {
          id: 'weekly',
          label: 'Weekly · all models',
          usedPercent: weeklyPercent,
          resetsAt: hoursFromNow(80),
        },
        {
          id: 'weekly-model',
          label: isCodex ? 'Weekly · GPT-6' : 'Weekly · Fable',
          usedPercent: 0,
          resetsAt: hoursFromNow(80),
        },
      ]}
    />
  ) : undefined;

  const modelFirst = iteration >= 5;
  const noChevrons = iteration >= 6;
  const rowCompact = modelFirst ? false : statusRowCompact;
  const approvalPicker = (
    <ApprovalModePicker
      mode={approvalMode}
      onChange={setApprovalMode}
      compact={rowCompact}
      compactStyle="label"
      hideTriggerIcon={iteration >= 2}
      menuAlignRef={boxRef}
      menuAlignEdge={modelFirst ? 'right' : 'left'}
      hideTriggerChevron={noChevrons}
    />
  );
  const modelPicker = (
    <div
      className={`flex items-center ${rowCompact || modelFirst ? 'min-w-0' : 'shrink-0'}`}
    >
      <ModelPicker
        browserLayout="harnesses"
        currentModel={modelId}
        onModelChange={(next, billing, harness): void => {
          if (!next) return;
          setModelId(next);
          setModelRoute({ billing, harness });
          setAutoModel(false);
        }}
        auto={{
          selected: autoModel,
          onSelect: (): void => setAutoModel(true),
        }}
        allowCursor
        capsule
        allowTriggerShrink
        foldTriggerIconWhenTight
        foldTriggerIconOnTruncate={modelFirst}
        hideTriggerChevron={noChevrons}
        menuAlignRef={boxRef}
        menuAlignEdge={modelFirst ? 'left' : 'right'}
        triggerTooltip={null}
      />
    </div>
  );
  const effortPicker =
    thinkingLevels.length === 0 ? null : iteration >= 2 ? (
      <ThinkingLevelPanelPicker
        testId="chat-input-thinking-level-button"
        value={shownThinking}
        supportedLevels={thinkingLevels}
        onChange={setThinking}
        {...(modelFirst ? { menuAlignOffset: -8 } : { menuAlignRef: boxRef })}
        menuAlignEdge={modelFirst ? 'left' : 'right'}
        allowTriggerShrink={modelFirst}
        hideTriggerChevron={noChevrons}
        lowestLevel={iteration >= 4 && iteration < 6 ? 'low' : 'off'}
        includeLow={iteration >= 6}
        {...(fastAvailable
          ? {
              fastMode: {
                on: fastMode,
                onToggle: (): void => setFastMode((on) => !on),
              },
            }
          : {})}
      />
    ) : (
      <ThinkingLevelControl
        testId="chat-input-thinking-level-button"
        value={shownThinking}
        supportedLevels={thinkingLevels}
        onChange={setThinking}
        variant="capsule"
        compact={rowCompact}
      />
    );
  const usageIndicator = (
    <div className="shrink-0">
      <UsageIndicator
        usage={usage}
        isCodex={isCodex}
        modelLabel={modelLabel}
        accountUsage={accountUsage}
        onSeeDetails={(): void => {}}
        contextBreakdown={labContextBreakdown(usage)}
        capsule
        alignRef={boxRef}
      />
    </div>
  );

  return (
    <Surface variant="pane" extent="viewport">
      <div className="flex h-full flex-col fg-primary">
        <Surface variant="section" boundary="bottom">
          <div className="flex flex-wrap items-center gap-4 px-4 py-3">
            <span className="text-s">Chat composer lab</span>
            <LabField label="Version">
              <SettingsSelect
                aria-label="Version"
                data-testid="lab-iteration"
                width="fit"
                value={String(iteration)}
                options={LAB_ITERATIONS.map((option) => ({
                  value: String(option.id),
                  label: option.label,
                }))}
                onValueChange={(value): void => {
                  const next =
                    LAB_ITERATIONS.find((option) => option.id === Number(value))
                      ?.id ?? 1;
                  setIteration(next);
                  const url = new URL(window.location.href);
                  url.searchParams.set('iteration', String(next));
                  window.history.replaceState(null, '', url);
                }}
              />
            </LabField>
            <ChoiceField
              label="Dark"
              checked={dark}
              onChange={(event): void => {
                setDark(event.target.checked);
                applyTheme('default', event.target.checked ? 'dark' : 'light');
              }}
            />
            <ChoiceField
              label="Full-width chat"
              onChange={(event): void =>
                applyChatWidth(event.target.checked ? 'full' : 'default')
              }
            />
            <LabField label={`Chat panel ${width}px`}>
              <LabSlider
                aria-label="Chat panel width"
                min={PANEL_MIN_WIDTH}
                max={PANEL_MAX_WIDTH}
                ref={widthSliderRef}
                defaultValue={width}
                className="w-80"
                onInput={(event): void =>
                  resizePanel(Number(event.currentTarget.value))
                }
                onPointerUp={(event): void => {
                  event.currentTarget.value = String(pendingWidthRef.current);
                }}
              />
            </LabField>
            <LabField label={`Context ${contextPercent}%`}>
              <LabSlider
                aria-label="Context"
                min={0}
                max={100}
                value={contextPercent}
                onChange={(event): void =>
                  setContextPercent(Number(event.target.value))
                }
              />
            </LabField>
            <LabField label={`5-hour ${fiveHourPercent}%`}>
              <LabSlider
                aria-label="5-hour limit"
                min={0}
                max={100}
                value={fiveHourPercent}
                onChange={(event): void =>
                  setFiveHourPercent(Number(event.target.value))
                }
              />
            </LabField>
            <LabField label={`Weekly ${weeklyPercent}%`}>
              <LabSlider
                aria-label="Weekly limit"
                min={0}
                max={100}
                value={weeklyPercent}
                onChange={(event): void =>
                  setWeeklyPercent(Number(event.target.value))
                }
              />
            </LabField>
            <ChoiceField
              label="Fast mode (GPT models)"
              checked={fastOffered}
              onChange={(event): void => setFastOffered(event.target.checked)}
            />
            <ChoiceField
              label="Agent running"
              checked={streaming}
              onChange={(event): void => setStreaming(event.target.checked)}
            />
            <ChoiceField
              label="Voice options"
              checked={showVoiceOptions}
              onChange={(event): void =>
                setShowVoiceOptions(event.target.checked)
              }
            />
            <ChoiceField
              label="Plan limits"
              checked={showLimits}
              onChange={(event): void => setShowLimits(event.target.checked)}
            />
          </div>
        </Surface>

        {showVoiceOptions ? (
          <ComposerVoiceOptionsLab width={width} />
        ) : (
          <>
            <Surface
              variant="well"
              padding="compact"
              className="relative flex min-h-0 flex-1 justify-center"
            >
              <Surface
                as="section"
                variant="sunken"
                corner="8"
                ref={panelRef}
                data-testid="panel-content-chat"
                className="relative flex min-h-0 max-w-full flex-col overflow-hidden"
                paneWidth={panelWidth}
              >
                <PanelResizeHandle panelRef={panelRef} onResize={resizePanel} />
                <div className="flex h-9 shrink-0 items-center gap-2 px-3 text-xs fg-secondary">
                  <span className="fg-primary">Fix the flaky upload test</span>
                </div>
                <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                  <div className="mx-auto flex w-full max-w-[var(--chat-reading-width)] flex-col gap-4 px-4 py-6 text-s">
                    <div
                      className={`${BUBBLE_SURFACE_CLASS} self-end fg-primary`}
                    >
                      The upload test fails about one run in five. Can you find
                      out why?
                    </div>
                    <p className="fg-primary">
                      The test waits a fixed 200 ms for the upload to finish,
                      but the mock server sometimes takes longer under load. I
                      replaced the timeout with a wait on the upload&apos;s
                      completion event and ran the suite 50 times without a
                      failure.
                    </p>
                  </div>
                </div>
                <div
                  data-chat-composer-root
                  className="relative mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4 pb-2 pt-2"
                >
                  <div
                    ref={boxRef}
                    style={inline ? ONE_LINE_COMPOSER_BOX_STYLE : undefined}
                    className={
                      inline
                        ? `${CHAT_COMPOSER_SHELL_CLASS} ${ONE_LINE_COMPOSER_CLASS_NAMES.box}`
                        : `${CHAT_COMPOSER_SHELL_CLASS} ${ONE_LINE_COMPOSER_CLASS_NAMES.expandedBox}`
                    }
                  >
                    <span
                      ref={composerMenu.anchorRef}
                      aria-hidden
                      className="pointer-events-none absolute inset-0"
                    />
                    <ComposerEditor
                      editor={editor}
                      value={draftValue}
                      onChange={setDraftValue}
                      onSelectionChange={(): void =>
                        setSelectionRevision((revision) => revision + 1)
                      }
                      onKeyDown={(event): void => {
                        if (composerMenu.handleKeyDown(event)) return;
                        if (
                          event.key === 'Enter' &&
                          !event.shiftKey &&
                          hasDraftText
                        ) {
                          event.preventDefault();
                          setDraftValue(buildEditorValueFromMessage('', []));
                          setStreaming(true);
                        }
                      }}
                      placeholder={
                        voiceRecording
                          ? 'Start talking…'
                          : defaultChatPlaceholder(true, true)
                      }
                      density="minimal"
                      className={
                        inline
                          ? ONE_LINE_COMPOSER_CLASS_NAMES.editor
                          : undefined
                      }
                      containerClassName={
                        inline
                          ? ONE_LINE_COMPOSER_CLASS_NAMES.editorContainer
                          : expandedComposerEditorContainerClassName(
                              'comfortable',
                            )
                      }
                    />
                    {voiceRecording ? (
                      <DictationComposerRow
                        phase={
                          voice.state === 'listening' ? 'listening' : 'starting'
                        }
                        percent={null}
                        readLevel={readFakeLevel}
                        inline={inline}
                        onCancel={(): void => void voice.cancel()}
                        onAccept={(): void => void voice.stop()}
                      />
                    ) : (
                      <ChatComposerToolbar
                        capsuleLayout
                        compact={compact}
                        inline={inline}
                        leadingSlot={
                          <div
                            className={
                              inline
                                ? `relative shrink-0 ${ONE_LINE_COMPOSER_CLASS_NAMES.leading}`
                                : 'relative shrink-0'
                            }
                          >
                            <ComposerPlusMenu
                              dataTestIdPrefix="chat-input"
                              gap={PICKER_GAP}
                              capsuleTrigger
                              controller={composerMenu}
                              searchFiles={(query) =>
                                searchFileMentions(query, LAB_FILE_REPOS, 50)
                              }
                              onSelectFile={(file) =>
                                composerMenu.insertFile(
                                  file,
                                  LAB_FILE_REPOS.length,
                                )
                              }
                              commands={composerCommands}
                              onSelectCommand={handleSelectCommand}
                              providerScope="mixed"
                              onPickAttachment={(): void => {}}
                              additionalItems={buildChatComposerPlusItems({
                                onOpenPlugins: (): void => {},
                                hasPluginSelections: false,
                                plan: {
                                  on: planMode,
                                  readOnly: false,
                                  disabled: false,
                                  onToggle: (): void =>
                                    setPlanMode((on) => !on),
                                },
                                onSchedule: (): void => {},
                              })}
                            />
                          </div>
                        }
                        planMode={
                          planMode
                            ? buildPlanModeChip({
                                readOnly: false,
                                disabled: false,
                                onDisable: (): void => setPlanMode(false),
                              })
                            : undefined
                        }
                        trailingSlot={
                          streaming ? (
                            <>
                              {voiceButton()}
                              <ComposerSendButton
                                kind="stop"
                                onStop={(): void => setStreaming(false)}
                                pending={false}
                                armed={false}
                                shortcutReady
                                dataTestId="chat-stop-generation"
                              />
                            </>
                          ) : (
                            <>
                              {voiceButton()}
                              <ComposerSendButton
                                kind="send"
                                onSend={(): void => {
                                  setDraftValue(
                                    buildEditorValueFromMessage('', []),
                                  );
                                  setStreaming(true);
                                }}
                                disabled={!hasDraftText}
                                pending={false}
                              />
                            </>
                          )
                        }
                      />
                    )}
                  </div>

                  <ComposerStatusRow
                    rowRef={statusRowRef}
                    {...(modelFirst
                      ? {
                          fill: 'start' as const,
                          start: (
                            <>
                              {modelPicker}
                              {effortPicker}
                            </>
                          ),
                          end: (
                            <>
                              {approvalPicker}
                              {usageIndicator}
                            </>
                          ),
                        }
                      : {
                          start: approvalPicker,
                          end: (
                            <>
                              {modelPicker}
                              {effortPicker}
                              {fastAvailable && iteration < 2 && (
                                <ChatComposerToolbarChip
                                  {...buildFastModeChip({
                                    on: fastMode,
                                    disabled: false,
                                    compact: rowCompact,
                                    onToggle: (): void =>
                                      setFastMode((on) => !on),
                                  })}
                                />
                              )}
                              {usageIndicator}
                            </>
                          ),
                        })}
                  />
                </div>
              </Surface>
            </Surface>
          </>
        )}
      </div>
    </Surface>
  );
}

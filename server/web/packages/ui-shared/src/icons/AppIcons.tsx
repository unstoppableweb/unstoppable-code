import { memo, useMemo } from 'react';
import type { CSSProperties, ComponentType, JSX, SVGProps } from 'react';
import type { AppIconBaseProps } from './AppIconBase';
import { DEFAULT_ICON_SIZE, isIconSize, resolveIconSize } from './icon-size';
import {
  IconRedo,
  IconStar,
  IconListFilter,
  IconListStart,
  IconMessageCircleDashed,
  IconArrowUpDown,
  IconSearchX,
  IconFileDown,
  IconMonitorDown,
  IconMonitor,
  IconCircleStop,
  IconCircleDashed,
  IconCirclePause,
  IconCircleX,
  IconCoins,
  IconThumbsUp,
  IconThumbsDown,
  IconSteer,
  IconMention,
  IconSingleSignOn,
  IconAddPhotoAlternate,
  IconAgent,
  IconAgents,
  IconAndroid,
  IconApple,
  IconScanLine,
  IconCardAmericanExpress,
  IconCardDinersClub,
  IconCardDiscover,
  IconCardJcb,
  IconCardMastercard,
  IconCardVisa,
  IconCardStack,
  IconLinux,
  IconAllModels,
  IconAllModelsFilled,
  IconApps,
  IconArchive,
  IconArchive1,
  IconArrowBoxLeft,
  IconArrowBoxRight,
  IconArrowDownRight,
  IconArrowInbox,
  IconArrowLeft,
  IconArrowLoopDownLeft,
  IconArrowOutOfBox,
  IconArrowRight,
  IconArrowRotateClockwise,
  IconArrowRotateLeftRight,
  IconArrowRotateRightLeft,
  IconArrowSplitRight,
  IconArrowSplitUp,
  IconArrowUp,
  IconArrowUpRight,
  IconAutoAwesome,
  IconAutoplay,
  IconBarsThree,
  IconBarsTwo,
  IconBell,
  IconBell2,
  IconBoard,
  IconBottombarHiddenBottomWide,
  IconBrain1,
  IconBrain2,
  IconLightbulb,
  IconBranch,
  IconBranchSimple,
  IconBriefcase,
  IconBrightness,
  IconBubble2,
  IconBubblePlus,
  IconBubbleText,
  IconBubbles,
  IconBug,
  IconBuild,
  IconBuildingBlocks,
  IconBuildings,
  IconBulletList,
  IconCalendarClock,
  IconCamera1,
  IconCanvasGrid,
  IconChanges,
  IconChart4,
  IconCheckmark1,
  IconChevronDownMedium,
  IconChevronDownSmall,
  IconChevronLeftMedium,
  IconChevronRightMedium,
  IconChevronRightSmall,
  IconChevronTopMedium,
  IconChevronTopSmall,
  IconChipSimple,
  IconCircleCheck,
  IconCircleInfo,
  IconCircleQuestionmark,
  IconCircleXFilled,
  IconClipboard,
  IconClipboard2Sparkle,
  IconClock,
  IconClockSnooze,
  IconClockTimeslot,
  IconCloud,
  IconCodeBrackets,
  IconCodeMedium,
  IconCommits,
  IconConnectors2,
  IconConsole,
  IconConsoleSimple,
  IconCreditCard1,
  IconCrossLarge,
  IconCrossMedium,
  IconCrossSmall,
  IconCursorClick,
  IconDeepseek,
  IconOpenrouter,
  IconVercel,
  IconDevices,
  IconDifference,
  IconDollar,
  IconDotGrid1x3Horizontal,
  IconDotGrid1x3Vertical,
  IconDotGrid2x3,
  IconDraftSimple,
  IconEditBig,
  IconElectrocardiogram,
  IconEmail1,
  IconEmail2Check,
  IconExclamationTriangle,
  IconExpand45,
  IconBroadcast,
  IconEyeOpen,
  IconEyeSlash,
  IconEyeSparkle,
  IconFeed,
  IconFileText,
  IconFiles,
  IconFilter1,
  IconFocusSquare,
  IconFolder1,
  IconFolderAddRight,
  IconFolderData,
  IconFolderFilled,
  IconFolders,
  IconFoldersDashed,
  IconFrontHand,
  IconGit,
  IconGitFork,
  IconGitBranchLine,
  IconForkSplit,
  IconGithub,
  IconGoogle,
  IconGlobe,
  IconGlobe2,
  IconHammer2,
  IconHistory,
  IconHourglass,
  IconImages1,
  IconInputForm,
  IconKanbanView,
  IconKimi,
  IconLab,
  IconLayoutDashboard,
  IconLayoutGrid2FilledSquare,
  IconLayoutWindow,
  IconLetterACircle,
  IconLineChart1,
  IconLink,
  IconLinkOff,
  IconListAdd,
  IconListBullets,
  IconLoader,
  IconLock,
  IconMacbook,
  IconMagnifyingGlass,
  IconMap,
  IconMergeConflictSimple,
  IconMerged,
  IconMergedSimple,
  IconMergeQueue,
  IconMicrophone,
  IconMicrophoneOff,
  IconMinimax,
  IconMinimize45,
  IconMinusSmall,
  IconMoon,
  IconNoteText,
  IconOrbit,
  IconOtherProviders,
  IconPackage,
  IconPageAttachment,
  IconPageSearch,
  IconPageTextAdd,
  IconPause,
  IconPencil,
  IconPeopleIdCard,
  IconPhone,
  IconPhoneDynamicIsland,
  IconPhoneDynamicIslandFilled,
  IconPhoneFilled,
  IconPin,
  IconPinFilled,
  IconPlanning,
  IconPlay,
  IconPlayCircle,
  IconPlug,
  IconPlusLarge,
  IconPlusMedium,
  IconPlusSmall,
  IconProjectGit,
  IconProjectMemory,
  IconPullRequest,
  IconPullRequestClosedSimple,
  IconPullRequestSimple,
  IconPuzzle,
  IconRecord,
  IconRepeat,
  IconReplay,
  IconRequestClosed,
  IconResourceAgent,
  IconResourceAppProcesses,
  IconResourceBackgroundTab,
  IconResourceBrowser,
  IconResourceGpu,
  IconResourceGraph,
  IconResourceMain,
  IconResourceRenderer,
  IconResourceService,
  IconResourceTerminal,
  IconResourceUtility,
  IconReviewFilled,
  IconRobot,
  IconRobot2,
  IconRocket,
  IconRunShortcut,
  IconServer,
  IconServer2,
  IconSettingsGear2,
  IconSettingsSliderHor,
  IconShareAndroid,
  IconShield,
  IconShieldAccess,
  IconShieldAi,
  IconShieldCheck,
  IconShieldCheck3,
  IconShimmer,
  IconShortcut,
  IconSidebar,
  IconSidebarHiddenLeftWide,
  IconSidebarHiddenRightWide,
  IconSparkle,
  IconBotModeAsksFirst,
  IconBotModeAutopilot,
  IconBotModeDecides,
  IconBotModeReadOnly,
  IconSpeaker,
  IconVoiceMode,
  IconSplit,
  IconSquareArrowTopRight,
  IconSquareBehindSquare1,
  IconSquareChecklist,
  IconSquarePlus,
  IconStackedBarChart,
  IconStop,
  IconStopFilled,
  IconStopwatch,
  IconStore1,
  IconSummary,
  IconSun,
  IconTag,
  IconTarget,
  IconTextIndentLeft,
  IconTextIndentRight,
  IconTrashCan,
  IconTrashPermanently,
  IconUnarchive,
  IconUnfoldMore,
  IconUser,
  IconUserAdd,
  IconUserGroup,
  IconVibeCoding,
  IconWarningSign,
  IconWatching,
  IconWebhooks,
  IconWorkflows,
  IconDiscord,
  IconReddit,
  IconXSocial,
  IconZai,
  IconZap,
  IconZapFilled,
} from './AppGlyphs.generated';
import { AntigravityLogo } from './AntigravityLogo';
import { ClaudeLogo } from './ClaudeLogo';
import { CodexLogo } from './CodexLogo';
import { CursorLogo } from './CursorLogo';
import { JiraLogo } from './JiraLogo';
import { LinearLogo } from './LinearLogo';
import { SlackColorLogo } from './SlackColorLogo';
import { TelegramLogo } from './TelegramLogo';
import { SlackLogo } from './SlackLogo';
import { LinkedInLogo } from './LinkedInLogo';
import { OllamaLogo } from './OllamaLogo';

export { AppIconBase, type AppIconBaseProps } from './AppIconBase';
export { FolderDropIllustration } from './FolderDropIllustration';
export {
  ProjectMarkIcon,
  projectMarks,
  isProjectMark,
  type ProjectMark,
} from './ProjectGlyphs';

export { DEFAULT_ICON_SIZE, ICON_SIZE_PX, type IconSize } from './icon-size';

export type AppIconProps = Omit<SVGProps<SVGSVGElement>, 'strokeWidth'> & {
  active?: boolean;
  ariaHidden?: boolean;
  size?: number | string;
  title?: string;
  exactSize?: boolean;
  drawnStrokeWidth?: number;
};

type AppGlyph = ComponentType<AppIconBaseProps>;
export type AppIcon = (props: AppIconProps) => JSX.Element;

const ICON_GLYPHS = new WeakMap<object, AppGlyph>();

export function appIconGlyph(icon: object): AppGlyph | undefined {
  return ICON_GLYPHS.get(icon);
}

function resolveRequestedSize(
  requestedSize: number | string | undefined,
  requestedExactSize: boolean | undefined,
  unsizedDefault: { exactSize: boolean } | null,
): { size: number | string | undefined; exactSize: boolean | undefined } {
  const named = isIconSize(requestedSize)
    ? resolveIconSize(requestedSize)
    : null;
  const flagSource =
    named ?? (requestedSize === undefined ? unsizedDefault : null);
  return {
    size: named ? named.px : requestedSize,
    exactSize: requestedExactSize ?? (flagSource?.exactSize || undefined),
  };
}

function createAppIcon(Glyph: AppGlyph): AppIcon {
  const fallback = resolveIconSize(DEFAULT_ICON_SIZE);
  const defaultSize = fallback.px;
  const StableGlyph = memo(Glyph);
  function AppIcon({
    width,
    height,
    size: requestedSize,
    exactSize: requestedExactSize,
    style,
    title,
    active = false,
    ariaHidden,
    'aria-hidden': ariaHiddenAttribute,
    ...props
  }: AppIconProps): JSX.Element {
    const { size, exactSize } = resolveRequestedSize(
      requestedSize,
      requestedExactSize,
      width === undefined && height === undefined ? fallback : null,
    );
    const resolvedWidth = width ?? size ?? defaultSize;
    const resolvedHeight = height ?? size ?? defaultSize;
    const resolvedStyle = useMemo<CSSProperties>(
      () => ({
        ...(width !== undefined || size !== undefined
          ? { width: resolvedWidth }
          : {}),
        ...(height !== undefined || size !== undefined
          ? { height: resolvedHeight }
          : {}),
        ...style,
      }),
      [width, height, size, resolvedWidth, resolvedHeight, style],
    );
    const isAriaHidden =
      ariaHidden ??
      (ariaHiddenAttribute === undefined
        ? true
        : ariaHiddenAttribute === true || ariaHiddenAttribute === 'true');

    return (
      <StableGlyph
        {...props}
        {...(exactSize === undefined ? {} : { exactSize })}
        data-app-icon="true"
        size={size ?? defaultSize}
        ariaHidden={isAriaHidden}
        aria-label={title ?? props['aria-label']}
        data-active={active || undefined}
        style={resolvedStyle}
      />
    );
  }

  ICON_GLYPHS.set(AppIcon, Glyph);
  return AppIcon;
}

type LogoComponent = ComponentType<SVGProps<SVGSVGElement>>;

function adaptLogo(Logo: LogoComponent, glyphName: string): AppIcon {
  function AdaptedLogo({
    size = 24,
    ariaHidden = true,
    title,
    color,
    style,
    exactSize = false,
    ...props
  }: AppIconBaseProps): JSX.Element {
    const dimension = typeof size === 'number' ? `${size}px` : size;
    return (
      <Logo
        {...props}
        aria-hidden={ariaHidden}
        role={ariaHidden ? undefined : 'img'}
        aria-label={title ?? props['aria-label']}
        width={dimension}
        height={dimension}
        style={{ color, ...style }}
        data-glyph={glyphName}
        data-icon-size={exactSize ? 'exact' : undefined}
      />
    );
  }

  return createAppIcon(AdaptedLogo);
}

export const AddChatIcon = /* @__PURE__ */ createAppIcon(IconBubblePlus);
export const AutoIcon = /* @__PURE__ */ createAppIcon(IconLetterACircle);
export const AutoplayIcon = /* @__PURE__ */ createAppIcon(IconAutoplay);
export const AgentIcon = /* @__PURE__ */ createAppIcon(IconRobot);
export const AppAdvisorIcon = /* @__PURE__ */ createAppIcon(IconOrbit);
export const AgentAssistantIcon = /* @__PURE__ */ createAppIcon(IconRobot2);
export const AppAdvisorWatcherIcon =
  /* @__PURE__ */ createAppIcon(IconBroadcast);
export const AndroidPlatformIcon = /* @__PURE__ */ createAppIcon(IconAndroid);
export const ApplePlatformIcon = /* @__PURE__ */ createAppIcon(IconApple);
export const ArchiveIcon = /* @__PURE__ */ createAppIcon(IconArchive);
export const CardAmericanExpressIcon = /* @__PURE__ */ createAppIcon(
  IconCardAmericanExpress,
);
export const CardDinersClubIcon =
  /* @__PURE__ */ createAppIcon(IconCardDinersClub);
export const CardDiscoverIcon = /* @__PURE__ */ createAppIcon(IconCardDiscover);
export const CardJcbIcon = /* @__PURE__ */ createAppIcon(IconCardJcb);
export const CardMastercardIcon =
  /* @__PURE__ */ createAppIcon(IconCardMastercard);
export const CardVisaIcon = /* @__PURE__ */ createAppIcon(IconCardVisa);
export const CardStackIcon = /* @__PURE__ */ createAppIcon(IconCardStack);
export const ArchiveBoxIcon = /* @__PURE__ */ createAppIcon(IconArchive1);
export const ArticleShortcutIcon = /* @__PURE__ */ createAppIcon(IconShortcut);
export const AssignmentIcon = /* @__PURE__ */ createAppIcon(IconClipboard);
export const AssignmentAddIcon = /* @__PURE__ */ createAppIcon(
  IconClipboard2Sparkle,
);
export const AutomationsIcon = /* @__PURE__ */ createAppIcon(IconClock);
export const BackIcon = /* @__PURE__ */ createAppIcon(IconArrowLeft);
export const ArrowUpIcon = /* @__PURE__ */ createAppIcon(IconArrowUp);
export const BarChart4BarsIcon =
  /* @__PURE__ */ createAppIcon(IconStackedBarChart);
export const BellIcon = /* @__PURE__ */ createAppIcon(IconBell);
export const Bell2Icon = /* @__PURE__ */ createAppIcon(IconBell2);
export const BranchIcon = /* @__PURE__ */ createAppIcon(IconBranch);
export const BrightnessAutoIcon = /* @__PURE__ */ createAppIcon(IconBrightness);
export const BugReportIcon = /* @__PURE__ */ createAppIcon(IconBug);
export const BuildingIcon = /* @__PURE__ */ createAppIcon(IconBuildings);
export const BundleIcon = /* @__PURE__ */ createAppIcon(IconPackage);
export const ChatIcon = /* @__PURE__ */ createAppIcon(IconBubble2);
export const CloseIcon = /* @__PURE__ */ createAppIcon(IconCrossSmall);
export const ClearFilledIcon = /* @__PURE__ */ createAppIcon(IconCircleXFilled);
export const CloseMediumIcon = /* @__PURE__ */ createAppIcon(IconCrossMedium);
export const CloseLargeIcon = /* @__PURE__ */ createAppIcon(IconCrossLarge);
export const CheckIcon = /* @__PURE__ */ createAppIcon(IconCheckmark1);
export const ChipSimpleIcon = /* @__PURE__ */ createAppIcon(IconChipSimple);
export const ChevronDownMediumIcon = /* @__PURE__ */ createAppIcon(
  IconChevronDownMedium,
);
export const ChevronDownIcon =
  /* @__PURE__ */ createAppIcon(IconChevronDownSmall);
export const ChevronUpIcon = /* @__PURE__ */ createAppIcon(IconChevronTopSmall);
export const ChevronLeftMediumIcon = /* @__PURE__ */ createAppIcon(
  IconChevronLeftMedium,
);
export const ChevronTopMediumIcon =
  /* @__PURE__ */ createAppIcon(IconChevronTopMedium);
export const LineChart1Icon = /* @__PURE__ */ createAppIcon(IconLineChart1);
export const BulletListIcon = /* @__PURE__ */ createAppIcon(IconBulletList);
export const PanelLayoutIcon = /* @__PURE__ */ createAppIcon(IconCanvasGrid);
export const ChevronRightMediumIcon = /* @__PURE__ */ createAppIcon(
  IconChevronRightMedium,
);
export const ChevronRightIcon = /* @__PURE__ */ createAppIcon(
  IconChevronRightSmall,
);
export const CodeBracketsIcon = /* @__PURE__ */ createAppIcon(IconCodeBrackets);
export const CodeMediumIcon = /* @__PURE__ */ createAppIcon(IconCodeMedium);
export const ClaudeIcon = /* @__PURE__ */ adaptLogo(ClaudeLogo, 'ClaudeLogo');
export const CodexIcon = /* @__PURE__ */ adaptLogo(CodexLogo, 'CodexLogo');
export const CursorIcon = /* @__PURE__ */ adaptLogo(CursorLogo, 'CursorLogo');
export const GoogleIcon = /* @__PURE__ */ createAppIcon(IconGoogle);
export const AntigravityIcon = /* @__PURE__ */ adaptLogo(
  AntigravityLogo,
  'AntigravityLogo',
);
export const DeepSeekIcon = /* @__PURE__ */ createAppIcon(IconDeepseek);
export const OpenRouterIcon = /* @__PURE__ */ createAppIcon(IconOpenrouter);
export const OtherProvidersIcon =
  /* @__PURE__ */ createAppIcon(IconOtherProviders);
export const VercelIcon = /* @__PURE__ */ createAppIcon(IconVercel);
export const MiniMaxIcon = /* @__PURE__ */ createAppIcon(IconMinimax);
export const MoonshotIcon = /* @__PURE__ */ createAppIcon(IconKimi);
export const ZaiIcon = /* @__PURE__ */ createAppIcon(IconZai);
export const CognitionIcon = /* @__PURE__ */ createAppIcon(IconBrain1);
export const CommandIcon = /* @__PURE__ */ createAppIcon(IconRunShortcut);
export const CopyIcon = /* @__PURE__ */ createAppIcon(IconSquareBehindSquare1);
export const ClipboardIcon = /* @__PURE__ */ createAppIcon(IconClipboard);
export const CutIcon = /* @__PURE__ */ createAppIcon(IconArrowOutOfBox);
export const CostIcon = /* @__PURE__ */ createAppIcon(IconDollar);
export const CoworkWorkspaceIcon =
  /* @__PURE__ */ createAppIcon(IconFolderFilled);
export const DataUsageIcon = /* @__PURE__ */ createAppIcon(IconChart4);
export const DocumentIcon = /* @__PURE__ */ createAppIcon(IconFileText);
export const DocumentPencilIcon = /* @__PURE__ */ createAppIcon(IconEditBig);
export const DocumentSearchIcon = /* @__PURE__ */ createAppIcon(IconPageSearch);
export const PageTextAddIcon = /* @__PURE__ */ createAppIcon(IconPageTextAdd);
export const DragHandleIcon = /* @__PURE__ */ createAppIcon(IconDotGrid2x3);
export const DotIcon = /* @__PURE__ */ createAppIcon(IconDotGrid1x3Horizontal);
export const DownloadIcon = /* @__PURE__ */ createAppIcon(IconArrowInbox);
export const EditBigIcon = /* @__PURE__ */ createAppIcon(IconEditBig);
export const EyeIcon = /* @__PURE__ */ createAppIcon(IconEyeOpen);
export const EyeOffIcon = /* @__PURE__ */ createAppIcon(IconEyeSlash);
export const MailIcon = /* @__PURE__ */ createAppIcon(IconEmail1);
export const MailCheckIcon = /* @__PURE__ */ createAppIcon(IconEmail2Check);
export const ExperimentIcon = /* @__PURE__ */ createAppIcon(IconLab);
export const FailedIcon = /* @__PURE__ */ createAppIcon(IconCrossSmall);
export const FeedIcon = /* @__PURE__ */ createAppIcon(IconFeed);
export const FileIcon = /* @__PURE__ */ createAppIcon(IconFileText);
export const FilesIcon = /* @__PURE__ */ createAppIcon(IconFiles);
export const FocusSquareIcon = /* @__PURE__ */ createAppIcon(IconFocusSquare);
export const ChangeDiagramIcon = /* @__PURE__ */ createAppIcon(IconConnectors2);
export const MaximizeIcon = /* @__PURE__ */ createAppIcon(IconExpand45);
export const RestoreIcon = /* @__PURE__ */ createAppIcon(IconMinimize45);
export const FolderIcon = /* @__PURE__ */ createAppIcon(IconFolder1);
export const FolderPlusIcon = /* @__PURE__ */ createAppIcon(IconFolderAddRight);
export const ForwardIcon = /* @__PURE__ */ createAppIcon(IconArrowRight);
export const FormatIndentDecreaseIcon =
  /* @__PURE__ */ createAppIcon(IconTextIndentRight);
export const FormatIndentIncreaseIcon =
  /* @__PURE__ */ createAppIcon(IconTextIndentLeft);
export const GitCommitIcon = /* @__PURE__ */ createAppIcon(IconCommits);
export const GitIcon = /* @__PURE__ */ createAppIcon(IconGit);
export const GitBranchCompactIcon =
  /* @__PURE__ */ createAppIcon(IconBranchSimple);
export const GitDraftIcon = /* @__PURE__ */ createAppIcon(IconDraftSimple);
export const WorktreeIcon = /* @__PURE__ */ createAppIcon(IconArrowSplitRight);
export const GitHubIcon = /* @__PURE__ */ createAppIcon(IconGithub);
export const GitMergeConflictIcon = /* @__PURE__ */ createAppIcon(
  IconMergeConflictSimple,
);
export const GitMergeIcon = /* @__PURE__ */ createAppIcon(IconMergedSimple);
export const GitMergeQueueIcon = /* @__PURE__ */ createAppIcon(IconMergeQueue);
export const GitPullRequestClosedIcon = /* @__PURE__ */ createAppIcon(
  IconPullRequestClosedSimple,
);
export const GitPullRequestIcon = /* @__PURE__ */ createAppIcon(
  IconPullRequestSimple,
);
export const GitPullRequestNeutralIcon = /* @__PURE__ */ createAppIcon(
  IconPullRequestSimple,
);
export const GitRequestClosedIcon =
  /* @__PURE__ */ createAppIcon(IconRequestClosed);
export const GlobeIcon = /* @__PURE__ */ createAppIcon(IconGlobe);
export const GraphIcon = /* @__PURE__ */ createAppIcon(IconAgents);
export const Hammer2Icon = /* @__PURE__ */ createAppIcon(IconHammer2);
export const HookIcon = /* @__PURE__ */ createAppIcon(IconWebhooks);
export const HistoryIcon = /* @__PURE__ */ createAppIcon(IconHistory);
export const HourglassIcon = /* @__PURE__ */ createAppIcon(IconHourglass);
export const InfoIcon = /* @__PURE__ */ createAppIcon(IconCircleInfo);
export const CircleCheckIcon = /* @__PURE__ */ createAppIcon(IconCircleCheck);
export const InputIcon = /* @__PURE__ */ createAppIcon(IconInputForm);
export const LabelIcon = /* @__PURE__ */ createAppIcon(IconTag);
export const KanbanIcon = /* @__PURE__ */ createAppIcon(IconKanbanView);
export const LayoutDashboardIcon =
  /* @__PURE__ */ createAppIcon(IconLayoutDashboard);
export const WindowsPlatformIcon = /* @__PURE__ */ createAppIcon(
  IconLayoutGrid2FilledSquare,
);
export const LinuxPlatformIcon = /* @__PURE__ */ createAppIcon(IconLinux);
export const LayoutWindowIcon = /* @__PURE__ */ createAppIcon(IconLayoutWindow);
export const LinkIcon = /* @__PURE__ */ createAppIcon(IconLink);
export const ScanLineIcon = /* @__PURE__ */ createAppIcon(IconScanLine);
export const BoardIcon = /* @__PURE__ */ createAppIcon(IconBoard);
export const JiraIcon = /* @__PURE__ */ adaptLogo(JiraLogo, 'JiraLogo');
export const LinearIcon = /* @__PURE__ */ adaptLogo(LinearLogo, 'LinearLogo');
export const SlackIcon = /* @__PURE__ */ adaptLogo(SlackLogo, 'SlackLogo');
export const SlackColorIcon = /* @__PURE__ */ adaptLogo(
  SlackColorLogo,
  'SlackColorLogo',
);
export const TelegramIcon = /* @__PURE__ */ adaptLogo(
  TelegramLogo,
  'TelegramLogo',
);
export const XSocialIcon = /* @__PURE__ */ createAppIcon(IconXSocial);
export const LinkedInSocialIcon = /* @__PURE__ */ adaptLogo(
  LinkedInLogo,
  'LinkedInLogo',
);
export const RedditSocialIcon = /* @__PURE__ */ createAppIcon(IconReddit);
export const DiscordSocialIcon = /* @__PURE__ */ createAppIcon(IconDiscord);
export const LoginIcon = /* @__PURE__ */ createAppIcon(IconArrowBoxRight);
export const LogoutIcon = /* @__PURE__ */ createAppIcon(IconArrowBoxLeft);
export const MacbookIcon = /* @__PURE__ */ createAppIcon(IconMacbook);
export const MagnifyingGlassIcon =
  /* @__PURE__ */ createAppIcon(IconMagnifyingGlass);
export const MapIcon = /* @__PURE__ */ createAppIcon(IconMap);
export const McpIcon = /* @__PURE__ */ createAppIcon(IconServer2);
export const McpServerIcon = McpIcon;
export const MessageIcon = /* @__PURE__ */ createAppIcon(IconBubbleText);
export const MicIcon = /* @__PURE__ */ createAppIcon(IconMicrophone);
export const MicOffIcon = /* @__PURE__ */ createAppIcon(IconMicrophoneOff);
export const MinusIcon = /* @__PURE__ */ createAppIcon(IconMinusSmall);
export const LaptopIcon = /* @__PURE__ */ createAppIcon(IconMacbook);
export const MonitorIcon = /* @__PURE__ */ createAppIcon(IconDevices);
export const MoreHorizontalIcon = /* @__PURE__ */ createAppIcon(
  IconDotGrid1x3Horizontal,
);
export const MoreVerticalIcon = /* @__PURE__ */ createAppIcon(
  IconDotGrid1x3Vertical,
);
export const MultiRepoIcon = /* @__PURE__ */ createAppIcon(IconFolders);
export const PencilIcon = /* @__PURE__ */ createAppIcon(IconPencil);
export const PersonIcon = /* @__PURE__ */ createAppIcon(IconUser);
export const UserGroupIcon = /* @__PURE__ */ createAppIcon(IconUserGroup);
export const PipelineIcon = /* @__PURE__ */ createAppIcon(IconAgent);
export const PinIcon = /* @__PURE__ */ createAppIcon(IconPin);
export const PinFilledIcon = /* @__PURE__ */ createAppIcon(IconPinFilled);
export const PauseIcon = /* @__PURE__ */ createAppIcon(IconPause);
export const PlanModeIcon = MapIcon;
export const PlansIcon = MapIcon;
export const PlayIcon = /* @__PURE__ */ createAppIcon(IconPlay);
export const PlayCircleIcon = /* @__PURE__ */ createAppIcon(IconPlayCircle);
export const ConnectorsIcon = /* @__PURE__ */ createAppIcon(IconPlug);
export const PluginsIcon = /* @__PURE__ */ createAppIcon(IconPuzzle);
export const PlusIcon = /* @__PURE__ */ createAppIcon(IconPlusSmall);
export const ProjectGitIcon = /* @__PURE__ */ createAppIcon(IconProjectGit);
export const ProjectMemoryIcon =
  /* @__PURE__ */ createAppIcon(IconProjectMemory);
export const PlusLargeIcon = /* @__PURE__ */ createAppIcon(IconPlusLarge);
export const PlusMediumIcon = /* @__PURE__ */ createAppIcon(IconPlusMedium);
export const RemoteControlIcon = /* @__PURE__ */ createAppIcon(IconGlobe2);
export const PrivacyIcon = /* @__PURE__ */ createAppIcon(IconShield);
export const ProcessIcon = /* @__PURE__ */ createAppIcon(IconServer);
export const RaisedHandIcon = /* @__PURE__ */ createAppIcon(IconFrontHand);
export const ApprovalAskIcon = /* @__PURE__ */ createAppIcon(IconFrontHand);
export const ApprovalAutoIcon = /* @__PURE__ */ createAppIcon(IconShieldCheck3);
export const RecordIcon = /* @__PURE__ */ createAppIcon(IconRecord);
export const ResourceAgentIcon =
  /* @__PURE__ */ createAppIcon(IconResourceAgent);
export const ResourceAppProcessesIcon = /* @__PURE__ */ createAppIcon(
  IconResourceAppProcesses,
);
export const ResourceBackgroundTabIcon = /* @__PURE__ */ createAppIcon(
  IconResourceBackgroundTab,
);
export const ResourceBrowserIcon =
  /* @__PURE__ */ createAppIcon(IconResourceBrowser);
export const ResourceGpuIcon = /* @__PURE__ */ createAppIcon(IconResourceGpu);
export const ResourceGraphIcon =
  /* @__PURE__ */ createAppIcon(IconResourceGraph);
export const ResourceMainIcon = /* @__PURE__ */ createAppIcon(IconResourceMain);
export const ResourceRendererIcon =
  /* @__PURE__ */ createAppIcon(IconResourceRenderer);
export const ResourceServiceIcon =
  /* @__PURE__ */ createAppIcon(IconResourceService);
export const ResourceTerminalIcon =
  /* @__PURE__ */ createAppIcon(IconResourceTerminal);
export const ResourceUtilityIcon =
  /* @__PURE__ */ createAppIcon(IconResourceUtility);
export const ResourceMonitorIcon = /* @__PURE__ */ createAppIcon(
  IconElectrocardiogram,
);
export const RefreshIcon = /* @__PURE__ */ createAppIcon(
  IconArrowRotateClockwise,
);
export const QuestionMarkIcon = /* @__PURE__ */ createAppIcon(
  IconCircleQuestionmark,
);
export const RepoIcon = /* @__PURE__ */ createAppIcon(IconFolderData);
export const RepeatIcon = /* @__PURE__ */ createAppIcon(IconRepeat);
export const RerunIcon = /* @__PURE__ */ createAppIcon(IconReplay);
export const RestartIcon = /* @__PURE__ */ createAppIcon(
  IconArrowRotateRightLeft,
);
export const RetryIcon = /* @__PURE__ */ createAppIcon(
  IconArrowRotateClockwise,
);
export const RevertIcon = /* @__PURE__ */ createAppIcon(IconArrowLoopDownLeft);
export const RocketLaunchIcon = /* @__PURE__ */ createAppIcon(IconRocket);
export const OllamaIcon = /* @__PURE__ */ adaptLogo(OllamaLogo, 'OllamaLogo');
export const ScheduleIcon = /* @__PURE__ */ createAppIcon(IconCalendarClock);
export const SettingsIcon = /* @__PURE__ */ createAppIcon(IconSettingsGear2);
export const SettingsSliderHorIcon = /* @__PURE__ */ createAppIcon(
  IconSettingsSliderHor,
);
export const ShareIcon = /* @__PURE__ */ createAppIcon(IconShareAndroid);
export const ShieldIcon = /* @__PURE__ */ createAppIcon(IconShield);
export const ShieldAiIcon = /* @__PURE__ */ createAppIcon(IconShieldAi);
export const ShieldAccessIcon = /* @__PURE__ */ createAppIcon(IconShieldAccess);
export const SidebarIcon = /* @__PURE__ */ createAppIcon(IconSidebar);
export const SidebarHiddenLeftWideIcon = /* @__PURE__ */ createAppIcon(
  IconSidebarHiddenLeftWide,
);
export const SidebarHiddenRightWideIcon = /* @__PURE__ */ createAppIcon(
  IconSidebarHiddenRightWide,
);
export const BottombarHiddenBottomWideIcon = /* @__PURE__ */ createAppIcon(
  IconBottombarHiddenBottomWide,
);
export const SingleRepoWorkspaceIcon =
  /* @__PURE__ */ createAppIcon(IconFolderFilled);
export const SkillIcon = /* @__PURE__ */ createAppIcon(IconApps);
export const ProvidersIcon = /* @__PURE__ */ createAppIcon(IconApps);
export const SnoozeIcon = /* @__PURE__ */ createAppIcon(IconClockSnooze);
export const TimeslotIcon = /* @__PURE__ */ createAppIcon(IconClockTimeslot);
export const SplitPrIcon = /* @__PURE__ */ createAppIcon(IconArrowSplitUp);
export const SpeakerIcon = /* @__PURE__ */ createAppIcon(IconSpeaker);
export const VoiceModeIcon = /* @__PURE__ */ createAppIcon(IconVoiceMode);
export const SplitIcon = /* @__PURE__ */ createAppIcon(IconSplit);
export const GitForkIcon = /* @__PURE__ */ createAppIcon(IconGitFork);
export const ForkSplitIcon = /* @__PURE__ */ createAppIcon(IconForkSplit);
export const GitBranchLineIcon =
  /* @__PURE__ */ createAppIcon(IconGitBranchLine);
export const StopIcon = /* @__PURE__ */ createAppIcon(IconStop);
export const StopFilledIcon = /* @__PURE__ */ createAppIcon(IconStopFilled);
export const StopwatchIcon = /* @__PURE__ */ createAppIcon(IconStopwatch);
export const StorefrontIcon = /* @__PURE__ */ createAppIcon(IconStore1);
export const CustomizeIcon = /* @__PURE__ */ createAppIcon(IconBriefcase);
export const SquarePlusIcon = /* @__PURE__ */ createAppIcon(IconSquarePlus);
export const ListAddIcon = /* @__PURE__ */ createAppIcon(IconListAdd);
export const NoteIcon = /* @__PURE__ */ createAppIcon(IconNoteText);
export const AttachmentIcon = /* @__PURE__ */ createAppIcon(IconPageAttachment);
export const SummaryIcon = /* @__PURE__ */ createAppIcon(IconSummary);
export const SyncIcon = /* @__PURE__ */ createAppIcon(IconArrowRotateLeftRight);
export const TaskIcon = /* @__PURE__ */ createAppIcon(IconSquareChecklist);
export const TargetIcon = /* @__PURE__ */ createAppIcon(IconTarget);
export const TasksIcon = /* @__PURE__ */ createAppIcon(IconPlanning);
export const TemporaryMultiRepoIcon =
  /* @__PURE__ */ createAppIcon(IconFoldersDashed);
export const TerminalBorderedIcon = /* @__PURE__ */ createAppIcon(IconConsole);
export const TerminalIcon = /* @__PURE__ */ createAppIcon(IconConsoleSimple);
export const ThinkingIcon = /* @__PURE__ */ createAppIcon(IconBrain2);
export const LightbulbIcon = /* @__PURE__ */ createAppIcon(IconLightbulb);
export const TimeFliesIcon = /* @__PURE__ */ createAppIcon(IconClock);
export const TrashIcon = /* @__PURE__ */ createAppIcon(IconTrashCan);
export const TrashPermanentlyIcon =
  /* @__PURE__ */ createAppIcon(IconTrashPermanently);
export const TriggerIcon = /* @__PURE__ */ createAppIcon(IconCursorClick);
export const UnshareIcon = /* @__PURE__ */ createAppIcon(IconLinkOff);
export const FastModeIcon = /* @__PURE__ */ createAppIcon(IconZap);
export const FastModeOnIcon = /* @__PURE__ */ createAppIcon(IconZapFilled);
export const AutoModelIcon = /* @__PURE__ */ createAppIcon(IconShimmer);
export const UnarchiveIcon = /* @__PURE__ */ createAppIcon(IconUnarchive);
export const WarningIcon = /* @__PURE__ */ createAppIcon(
  IconExclamationTriangle,
);
export const WatchingIcon = /* @__PURE__ */ createAppIcon(IconWatching);
export const BeingWatchedIcon = /* @__PURE__ */ createAppIcon(IconEyeSparkle);
export const WatcherEyeIcon = /* @__PURE__ */ createAppIcon(IconEyeSparkle);
export const WrenchIcon = /* @__PURE__ */ createAppIcon(IconBuild);

export const CameraIcon = /* @__PURE__ */ createAppIcon(IconCamera1);
export const CautionIcon = /* @__PURE__ */ createAppIcon(IconWarningSign);
export const CodeIcon = /* @__PURE__ */ createAppIcon(IconCodeBrackets);
export const ContextIcon = /* @__PURE__ */ createAppIcon(IconFileText);
export const DetailsIcon = /* @__PURE__ */ createAppIcon(IconListBullets);
export const DiagramIcon = /* @__PURE__ */ createAppIcon(IconAgent);
export const ExplanationIcon = /* @__PURE__ */ createAppIcon(IconCircleInfo);
export const ArrowUpRightIcon = /* @__PURE__ */ createAppIcon(IconArrowUpRight);
export const ExternalIcon = /* @__PURE__ */ createAppIcon(
  IconSquareArrowTopRight,
);
export const FilterIcon = /* @__PURE__ */ createAppIcon(IconFilter1);
export const MoonIcon = /* @__PURE__ */ createAppIcon(IconMoon);
export const PickIcon = /* @__PURE__ */ createAppIcon(IconCursorClick);
export const PeopleIdCardIcon = /* @__PURE__ */ createAppIcon(IconPeopleIdCard);
export const SearchIcon = /* @__PURE__ */ createAppIcon(IconMagnifyingGlass);
export const SunIcon = /* @__PURE__ */ createAppIcon(IconSun);
export const WorkflowIcon = /* @__PURE__ */ createAppIcon(IconWorkflows);
export const WorkflowsIcon = /* @__PURE__ */ createAppIcon(IconWorkflows);

export interface RefreshSpinnerIconProps extends AppIconProps {
  spinning?: boolean;
}

const RefreshGlyph = createAppIcon(IconArrowRotateClockwise);

export function RefreshSpinnerIcon({
  spinning = false,
  className,
  ...props
}: RefreshSpinnerIconProps): JSX.Element {
  return (
    <RefreshGlyph
      {...props}
      className={`${spinning ? 'animate-spin' : ''}${className ? ` ${className}` : ''}`}
    />
  );
}

export type LucideIcon = AppIcon;
const lucide = (Glyph: AppGlyph): LucideIcon => createAppIcon(Glyph);

export const Activity = /* @__PURE__ */ lucide(IconElectrocardiogram);
export const AlertTriangle = /* @__PURE__ */ lucide(IconWarningSign);
export const ArrowDownRight = /* @__PURE__ */ lucide(IconArrowDownRight);
export const ArrowUp = /* @__PURE__ */ lucide(IconArrowUp);
export const ArrowUpRight = /* @__PURE__ */ lucide(IconArrowUpRight);
export const BarChart3 = /* @__PURE__ */ lucide(IconChart4);
export const Bot = /* @__PURE__ */ lucide(IconRobot);
export const Boxes = /* @__PURE__ */ lucide(IconBuildingBlocks);
export const CalendarClock = /* @__PURE__ */ lucide(IconCalendarClock);
export const Camera = /* @__PURE__ */ lucide(IconCamera1);
export const Check = /* @__PURE__ */ lucide(IconCheckmark1);
export const ChevronDown = /* @__PURE__ */ lucide(IconChevronDownSmall);
export const ChevronRight = /* @__PURE__ */ lucide(IconChevronRightSmall);
export const ChevronUp = /* @__PURE__ */ lucide(IconChevronTopSmall);
export const ChevronsUpDown = /* @__PURE__ */ lucide(IconUnfoldMore);
export const CircleDollarSign = /* @__PURE__ */ lucide(IconDollar);
export const ClipboardCheck = /* @__PURE__ */ lucide(IconSquareChecklist);
export const ClipboardList = /* @__PURE__ */ lucide(IconClipboard);
export const Cloud = /* @__PURE__ */ lucide(IconCloud);
export const Copy = /* @__PURE__ */ lucide(IconSquareBehindSquare1);
export const CreditCard = /* @__PURE__ */ lucide(IconCreditCard1);
export const Download = /* @__PURE__ */ lucide(IconArrowInbox);
export const ExternalLink = /* @__PURE__ */ lucide(IconSquareArrowTopRight);
export const Eye = /* @__PURE__ */ lucide(IconEyeOpen);
export const FileDiff = /* @__PURE__ */ lucide(IconDifference);
export const FileText = /* @__PURE__ */ lucide(IconFileText);
export const Folder = /* @__PURE__ */ lucide(IconFolder1);
export const FolderGit2 = /* @__PURE__ */ lucide(IconFolderData);
export const GitBranch = /* @__PURE__ */ lucide(IconBranch);
export const GitMerge = /* @__PURE__ */ lucide(IconMerged);
export const GitPullRequest = /* @__PURE__ */ lucide(IconPullRequest);
export const Github = /* @__PURE__ */ lucide(IconGithub);
export const Globe = /* @__PURE__ */ lucide(IconGlobe);
export const Globe2 = /* @__PURE__ */ lucide(IconGlobe2);
export const History = /* @__PURE__ */ lucide(IconHistory);
export const ChatVisualsIcon = /* @__PURE__ */ createAppIcon(IconImages1);
export const Image = /* @__PURE__ */ lucide(IconImages1);
export const ImagePlus = /* @__PURE__ */ lucide(IconAddPhotoAlternate);
export const Info = /* @__PURE__ */ lucide(IconCircleInfo);
export const Link = /* @__PURE__ */ lucide(IconLink);
export const Link2 = /* @__PURE__ */ lucide(IconLink);
export const ListChecks = /* @__PURE__ */ lucide(IconSquareChecklist);
export const ListTodo = /* @__PURE__ */ lucide(IconListBullets);
export const Loader2 = /* @__PURE__ */ lucide(IconLoader);
export const Lock = /* @__PURE__ */ lucide(IconLock);
export const LogOut = /* @__PURE__ */ lucide(IconArrowBoxLeft);
export const Mail = /* @__PURE__ */ lucide(IconEmail1);
export const Database = /* @__PURE__ */ lucide(IconBrain1);
export const MailCheck = /* @__PURE__ */ lucide(IconEmail2Check);
export const Menu = /* @__PURE__ */ lucide(IconBarsThree);
export const MenuSimpleIcon = /* @__PURE__ */ createAppIcon(IconBarsTwo);
export const MessageSquare = /* @__PURE__ */ lucide(IconBubble2);
export const MessageSquarePlus = /* @__PURE__ */ lucide(IconBubblePlus);
export const MessagesSquare = /* @__PURE__ */ lucide(IconBubbles);
export const Minus = /* @__PURE__ */ lucide(IconMinusSmall);
export const Network = /* @__PURE__ */ lucide(IconAgents);
export const Newspaper = /* @__PURE__ */ lucide(IconSummary);
export const MonitorSmartphone = /* @__PURE__ */ lucide(IconDevices);
export const Moon = /* @__PURE__ */ lucide(IconMoon);
export const MoreHorizontal = /* @__PURE__ */ lucide(IconDotGrid1x3Horizontal);
export const Pause = /* @__PURE__ */ lucide(IconPause);
export const Pencil = /* @__PURE__ */ lucide(IconPencil);
export const Play = /* @__PURE__ */ lucide(IconPlay);
export const Plus = /* @__PURE__ */ lucide(IconPlusSmall);
export const Puzzle = /* @__PURE__ */ lucide(IconPuzzle);
export const RefreshCw = /* @__PURE__ */ lucide(IconArrowRotateClockwise);
export const Search = /* @__PURE__ */ lucide(IconMagnifyingGlass);
export const Settings = /* @__PURE__ */ lucide(IconSettingsGear2);
export const Settings2 = /* @__PURE__ */ lucide(IconSettingsSliderHor);
export const Shield = /* @__PURE__ */ lucide(IconShield);
export const ShieldCheck = /* @__PURE__ */ lucide(IconShieldCheck);
export const SlidersHorizontal = /* @__PURE__ */ lucide(IconSettingsSliderHor);
export const Smartphone = /* @__PURE__ */ lucide(IconPhone);
export const PhoneFilledIcon = /* @__PURE__ */ createAppIcon(IconPhoneFilled);
export const PhoneDynamicIslandFilledIcon = /* @__PURE__ */ createAppIcon(
  IconPhoneDynamicIslandFilled,
);
export const PhoneDynamicIslandIcon = /* @__PURE__ */ createAppIcon(
  IconPhoneDynamicIsland,
);
export const Sparkles = /* @__PURE__ */ lucide(IconAutoAwesome);
export const SquarePlus = /* @__PURE__ */ lucide(IconSquarePlus);
export const Sun = /* @__PURE__ */ lucide(IconSun);
export const Terminal = /* @__PURE__ */ lucide(IconConsoleSimple);
export const Trash2 = /* @__PURE__ */ lucide(IconTrashCan);
export const User = /* @__PURE__ */ lucide(IconUser);
export const UserCircle = /* @__PURE__ */ lucide(IconUser);
export const UserPlus = /* @__PURE__ */ lucide(IconUserAdd);
export const Users = /* @__PURE__ */ lucide(IconUserGroup);
export const Workflow = /* @__PURE__ */ lucide(IconWorkflows);
export const X = /* @__PURE__ */ lucide(IconCrossSmall);

export const StarSquareIcon = /* @__PURE__ */ createAppIcon(IconReviewFilled);

export const SparkleIcon = /* @__PURE__ */ createAppIcon(IconSparkle);

export const BotModeReadOnlyIcon =
  /* @__PURE__ */ createAppIcon(IconBotModeReadOnly);
export const BotModeAsksFirstIcon =
  /* @__PURE__ */ createAppIcon(IconBotModeAsksFirst);
export const BotModeDecidesIcon =
  /* @__PURE__ */ createAppIcon(IconBotModeDecides);
export const BotModeAutopilotIcon =
  /* @__PURE__ */ createAppIcon(IconBotModeAutopilot);

export const AllModelsIcon = /* @__PURE__ */ createAppIcon(IconAllModels);
export const AllModelsFilledIcon =
  /* @__PURE__ */ createAppIcon(IconAllModelsFilled);

export const ChangesIcon = /* @__PURE__ */ createAppIcon(IconChanges);

export const VibeCodingIcon = /* @__PURE__ */ createAppIcon(IconVibeCoding);

export const RedoIcon = /* @__PURE__ */ createAppIcon(IconRedo);
export const StarIcon = /* @__PURE__ */ createAppIcon(IconStar);
export const ListFilterIcon = /* @__PURE__ */ createAppIcon(IconListFilter);
export const ListStartIcon = /* @__PURE__ */ createAppIcon(IconListStart);
export const MessageCircleDashedIcon = /* @__PURE__ */ createAppIcon(
  IconMessageCircleDashed,
);
export const ArrowUpDownIcon = /* @__PURE__ */ createAppIcon(IconArrowUpDown);
export const SearchXIcon = /* @__PURE__ */ createAppIcon(IconSearchX);
export const FileDownIcon = /* @__PURE__ */ createAppIcon(IconFileDown);
export const MonitorDownIcon = /* @__PURE__ */ createAppIcon(IconMonitorDown);
export const ComputerIcon = /* @__PURE__ */ createAppIcon(IconMonitor);
export const CircleStopIcon = /* @__PURE__ */ createAppIcon(IconCircleStop);
export const CircleDashedIcon = /* @__PURE__ */ createAppIcon(IconCircleDashed);
export const CirclePauseIcon = /* @__PURE__ */ createAppIcon(IconCirclePause);
export const CircleXIcon = /* @__PURE__ */ createAppIcon(IconCircleX);

export const CoinsIcon = /* @__PURE__ */ createAppIcon(IconCoins);
export const ThumbsUpIcon = /* @__PURE__ */ createAppIcon(IconThumbsUp);
export const ThumbsDownIcon = /* @__PURE__ */ createAppIcon(IconThumbsDown);
export const SteerIcon = /* @__PURE__ */ createAppIcon(IconSteer);
export const MentionIcon = /* @__PURE__ */ createAppIcon(IconMention);
export const SingleSignOnIcon = /* @__PURE__ */ createAppIcon(IconSingleSignOn);
export const KeyIcon = /* @__PURE__ */ createAppIcon(IconSingleSignOn);

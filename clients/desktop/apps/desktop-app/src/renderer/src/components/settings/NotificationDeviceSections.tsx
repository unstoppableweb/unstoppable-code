import { type JSX, type ReactNode, useId } from 'react';
import { CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import {
  OS_NOTIFICATION_TOP_LEVEL_SOUNDS,
  type OsNotificationTopLevelSound,
  type PromotionalNotificationCategory,
} from '@canopy/desktop-shared/types';
import {
  osNotificationSoundsForPlatform,
  resolveOsNotificationSoundForPlatform,
} from '@canopy/desktop-shared/notification-sounds';
import { WORKFLOW_ITEM_LABEL_PLURAL } from '@canopy/ui-shared/lib/workflow-labels';
import {
  Bell2Icon,
  BranchIcon,
  ChatIcon,
  LaptopIcon,
  MessageIcon,
  PlayIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { brandText } from '@/lib/brand';
import { localPlatform } from '@/lib/local-platform';
import {
  Notice,
  SettingsMarkLabel,
  SettingsMultiSelect,
  SettingsRowFailureText,
  SettingsSelect,
  SettingsSwitchWithChoice,
  ToggleSwitch,
  type SettingsMultiSelectOption,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsLayout';
import {
  NOTIFICATION_PLACES,
  notificationKindPlaces,
  type NotificationControl,
  type NotificationKind,
  type NotificationPlace,
  type NotificationSettingsController,
} from './notification-settings';

// This computer's notification settings, shared by the local Notifications
// tab and the hosted Notifications page (which places the rows among the
// account's own). They live in their own module so both chunks share one
// copy. Until the preferences load, every switch shows busy and off.

interface NotificationRowsProps {
  settings: NotificationSettingsController;
}

interface KindEntry {
  kind: NotificationKind;
  /** The row's leading mark, at the mark column's one size. */
  mark: ReactNode;
  label: string;
  description: string;
}

const KIND_ENTRIES: readonly KindEntry[] = [
  {
    kind: 'chats',
    mark: <ChatIcon size="md" className="shrink-0" />,
    label: CHAT_UNIT_LABEL_PLURAL,
    description: 'An agent finished or needs you.',
  },
  {
    kind: 'git',
    mark: <BranchIcon size="md" className="shrink-0" />,
    label: 'Git',
    description: 'Commits, pushes, pull requests.',
  },
  {
    kind: 'runs',
    mark: <PlayIcon size="md" className="shrink-0" />,
    label: 'Runs',
    description: `Scripts, hooks, terminal, ${WORKFLOW_ITEM_LABEL_PLURAL.toLowerCase()}.`,
  },
  {
    kind: 'comments',
    mark: <MessageIcon size="md" className="shrink-0" />,
    label: 'Comments',
    description: 'On runs you shared.',
  },
];

const PLACE_LABELS: Readonly<Record<NotificationPlace, string>> = {
  'in-app': 'In the app',
  os: 'On this computer',
};

// The sentence other Settings rows say for a failed save. It has no button:
// the control shows what is stored again, and changing it tries again.
const SAVE_FAILED = "Couldn't save this setting. Try again.";

/**
 * A row's one line of text: that the last change of `control` was not saved
 * while that stands, and `usual` otherwise.
 */
function subtitleOrSaveFailure(
  settings: NotificationSettingsController,
  control: NotificationControl,
  usual: ReactNode,
): ReactNode {
  if (!settings.failedSaves.has(control)) return usual;
  return (
    <SettingsRowFailureText
      failure={{
        message: SAVE_FAILED,
        errorSource: 'notification-settings-save',
        testId: `notifications-save-error-${control}`,
      }}
    />
  );
}

interface PromotionalChildEntry {
  key: PromotionalNotificationCategory;
  label: string;
  description: string;
  testId: string;
}

/**
 * Children of the promotional master (CAN-3013). Campaigns are sent by main
 * as OS notifications only, so they are not a kind with places.
 */
const PROMOTIONAL_CHILD_ENTRIES: PromotionalChildEntry[] = [
  {
    key: 'arbitrary',
    label: 'Other promotional notifications',
    description: 'Occasional product tips and offers.',
    testId: 'notifications-toggle-promotional-arbitrary',
  },
];

const HOUR_OPTIONS: readonly SettingsSelectOption[] = Array.from(
  { length: 24 },
  (_unused, hour) => ({
    value: String(hour),
    label: `${String(hour).padStart(2, '0')}:00`,
  }),
);

/**
 * The places this computer notifies, the rows that lead "Show
 * notifications": in the app, and on this computer with its sound beside the
 * switch while it is on. Rows of a settings box.
 */
export function ShowNotificationsDeviceRows({
  settings,
}: NotificationRowsProps): JSX.Element {
  const { inAppPrefs, osPrefs, loaded } = settings;
  const inAppId = useId();
  const osId = useId();
  return (
    <>
      <SettingsRow
        label={
          <SettingsMarkLabel
            mark={<Bell2Icon size="md" className="shrink-0" />}
            title={PLACE_LABELS['in-app']}
            subtitle={subtitleOrSaveFailure(
              settings,
              'in-app',
              'Banners while you work.',
            )}
          />
        }
        htmlFor={inAppId}
        dataTestId="notifications-in-app"
        control={
          <ToggleSwitch
            id={inAppId}
            checked={loaded && inAppPrefs.enabled}
            busy={!loaded}
            disabled={!loaded}
            label={PLACE_LABELS['in-app']}
            onChange={(value) => {
              void settings.handleInAppEnabledToggle(value);
            }}
            dataTestId="notifications-toggle-in-app-enabled"
          />
        }
      />
      <SettingsRow
        label={
          <SettingsMarkLabel
            mark={<LaptopIcon size="md" className="shrink-0" />}
            title={PLACE_LABELS.os}
            subtitle={subtitleOrSaveFailure(
              settings,
              'os',
              'When the app is in the background.',
            )}
          />
        }
        htmlFor={osId}
        dataTestId="notifications-os"
        control={
          <SettingsSwitchWithChoice
            choice={
              loaded && osPrefs.enabled ? (
                <SoundSelect
                  value={osPrefs.defaultSound}
                  onChange={(value) => {
                    void settings.handleDefaultSoundChange(value);
                  }}
                />
              ) : undefined
            }
          >
            <ToggleSwitch
              id={osId}
              checked={loaded && osPrefs.enabled}
              busy={!loaded}
              disabled={!loaded}
              label={PLACE_LABELS.os}
              onChange={(value) => {
                void settings.handleMasterToggle(value);
              }}
              dataTestId="notifications-toggle-master"
            />
          </SettingsSwitchWithChoice>
        }
      />
    </>
  );
}

/**
 * "Notify me about": one row per kind of event, each a switch with a quiet
 * dropdown of its places beside it while it is on. Every kind plays the one
 * sound set beside "On this computer".
 */
export function NotifyAboutSection({
  settings,
}: NotificationRowsProps): JSX.Element {
  return (
    <SettingsSection
      title="Notify me about"
      headingId="notifications-kinds-heading"
      dataTestId="notifications-kinds-section"
    >
      <SettingsGroup>
        {KIND_ENTRIES.map((entry) => (
          <NotificationKindRow
            key={entry.kind}
            entry={entry}
            settings={settings}
          />
        ))}
      </SettingsGroup>
    </SettingsSection>
  );
}

function placesSummary(places: readonly NotificationPlace[]): string {
  if (places.length === NOTIFICATION_PLACES.length) return 'Everywhere';
  const [only] = places;
  return only === undefined ? 'Nowhere' : PLACE_LABELS[only];
}

function NotificationKindRow({
  entry,
  settings,
}: NotificationRowsProps & { entry: KindEntry }): JSX.Element {
  const { inAppPrefs, osPrefs, loaded } = settings;
  const switchId = useId();
  const places = notificationKindPlaces(entry.kind, inAppPrefs, osPrefs);
  const on = loaded && places.length > 0;
  const placeOptions: readonly SettingsMultiSelectOption<NotificationPlace>[] =
    NOTIFICATION_PLACES.map((place) => ({
      value: place,
      label: PLACE_LABELS[place],
      testId: `notifications-kind-place-${entry.kind}-${place}`,
    }));
  return (
    <SettingsRow
      label={
        <SettingsMarkLabel
          mark={entry.mark}
          title={entry.label}
          subtitle={subtitleOrSaveFailure(
            settings,
            entry.kind,
            entry.description,
          )}
        />
      }
      htmlFor={switchId}
      dataTestId={`notify-${entry.kind}`}
      control={
        <SettingsSwitchWithChoice
          choice={
            on ? (
              <SettingsMultiSelect
                appearance="quiet"
                options={placeOptions}
                values={places}
                aria-label={`Where ${entry.label.toLowerCase()} notifications show`}
                summary={() => placesSummary(places)}
                onValuesChange={(next) => {
                  // No places left turns the kind off, and the dropdown goes
                  // with the switch.
                  void settings.handleKindPlacesChange(entry.kind, next);
                }}
                data-testid={`notifications-kind-places-${entry.kind}`}
              />
            ) : undefined
          }
        >
          <ToggleSwitch
            id={switchId}
            checked={on}
            busy={!loaded}
            disabled={!loaded}
            label={entry.label}
            onChange={(value) => {
              void settings.handleKindToggle(entry.kind, value);
            }}
            dataTestId={`notifications-kind-toggle-${entry.kind}`}
          />
        </SettingsSwitchWithChoice>
      }
    />
  );
}

/**
 * Promotional notifications, with their quiet hours and, on Windows, whether
 * the app keeps running in the tray. Nothing while the activation journey is
 * dark or the preferences have not loaded.
 */
export function PromotionalNotificationsSection({
  settings,
}: NotificationRowsProps): JSX.Element | null {
  const {
    promoPrefs,
    quietHours,
    closeToTray,
    loaded,
    loadFailed,
    activationJourneyEnabled,
    isWindows,
    persistQuietHours,
  } = settings;
  if (!activationJourneyEnabled || !loaded) return null;
  return (
    <SettingsSection
      title="Promotional notifications"
      description={`Tips and product news from ${brandText.appName}, sent as notifications on this computer. Agent, approval, and failure alerts are not affected.`}
      dataTestId="notifications-promotional-section"
    >
      {loadFailed ? (
        <Notice
          intent="attention"
          title="Reopen Settings to change these"
          data-testid="notifications-promotional-load-failed"
        >
          Your saved choices could not be read, so these promotional and
          quiet-hours settings show defaults and are locked to keep them from
          being overwritten.
        </Notice>
      ) : null}
      <SettingsGroup>
        <ToggleRow
          label="All promotional notifications"
          description={subtitleOrSaveFailure(
            settings,
            'promotional',
            undefined,
          )}
          checked={promoPrefs.enabled}
          disabled={loadFailed}
          onChange={(value) => {
            void settings.persistPromotional({ enabled: value });
          }}
          testId="notifications-toggle-promotional-master"
        />
        {PROMOTIONAL_CHILD_ENTRIES.map((entry) => (
          <ToggleRow
            key={entry.key}
            label={entry.label}
            description={entry.description}
            checked={promoPrefs[entry.key]}
            disabled={!promoPrefs.enabled || loadFailed}
            onChange={(value) => {
              void settings.persistPromotional({ [entry.key]: value });
            }}
            testId={entry.testId}
          />
        ))}
        <ToggleRow
          label="Quiet hours for promotional notifications"
          description={subtitleOrSaveFailure(
            settings,
            'quiet-hours',
            'Holds promotional notifications only. Agent and workflow alerts still come through.',
          )}
          checked={quietHours.enabled}
          disabled={loadFailed}
          onChange={(value) => {
            void persistQuietHours({ ...quietHours, enabled: value });
          }}
          testId="notifications-toggle-quiet-hours"
        />
        {quietHours.enabled ? (
          <>
            <HourRow
              label="Quiet hours start"
              value={quietHours.startHour}
              disabled={loadFailed}
              onChange={(startHour) => {
                void persistQuietHours({ ...quietHours, startHour });
              }}
              testId="notifications-quiet-hours-start"
            />
            <HourRow
              label="Quiet hours end"
              description={
                quietHours.startHour === quietHours.endHour
                  ? 'Start and end are the same, so no quiet time applies. Pick different hours.'
                  : undefined
              }
              value={quietHours.endHour}
              disabled={loadFailed}
              onChange={(endHour) => {
                void persistQuietHours({ ...quietHours, endHour });
              }}
              testId="notifications-quiet-hours-end"
            />
          </>
        ) : null}
        {/*
          Windows-only: closing the window quits the app there, which ends
          every scheduled notification. macOS keeps the app alive on window
          close by platform convention, so the toggle would be a no-op, and
          Linux is excluded because tray support varies by desktop
          environment.
        */}
        {isWindows ? (
          <ToggleRow
            label="Keep running in the tray when the window closes"
            description={subtitleOrSaveFailure(
              settings,
              'close-to-tray',
              undefined,
            )}
            checked={closeToTray}
            disabled={loadFailed}
            onChange={(value) => {
              void settings.handleCloseToTrayToggle(value);
            }}
            testId="notifications-toggle-close-to-tray"
          />
        ) : null}
      </SettingsGroup>
    </SettingsSection>
  );
}

interface SoundSelectProps {
  value: OsNotificationTopLevelSound;
  onChange: (next: OsNotificationTopLevelSound) => void;
}

/**
 * The one notification sound, a quiet dropdown beside "On this computer".
 * Every kind of notification plays it. The OS only plays the sounds its own
 * platform offers, so the list is the platform's. A saved sound from another
 * platform shows as System, which is what actually plays. The toast always
 * plays on this computer, so in a window that shows another computer the list
 * is still this one's.
 */
function SoundSelect({ value, onChange }: SoundSelectProps): JSX.Element {
  const platform = localPlatform();
  return (
    <SettingsSelect
      appearance="quiet"
      prefix="Sound"
      options={osNotificationSoundsForPlatform(platform).map((sound) => ({
        value: sound,
        label: sound,
      }))}
      value={resolveOsNotificationSoundForPlatform(value, platform)}
      aria-label="Notification sound"
      onValueChange={(next) => {
        if (isTopLevelSoundValue(next)) onChange(next);
      }}
      data-testid="notifications-default-sound"
    />
  );
}

function isTopLevelSoundValue(
  value: string,
): value is OsNotificationTopLevelSound {
  return OS_NOTIFICATION_TOP_LEVEL_SOUNDS.some((option) => option === value);
}

interface HourRowProps {
  label: string;
  description?: string;
  value: number;
  disabled: boolean;
  onChange: (hour: number) => void;
  testId: string;
}

/** An hour of the day, one dropdown in its own row. */
function HourRow({
  label,
  description,
  value,
  disabled,
  onChange,
  testId,
}: HourRowProps): JSX.Element {
  const id = useId();
  return (
    <SettingsRow
      label={label}
      description={description}
      htmlFor={id}
      control={
        <SettingsSelect
          id={id}
          options={HOUR_OPTIONS}
          value={String(value)}
          disabled={disabled}
          onValueChange={(next) => onChange(Number(next))}
          data-testid={testId}
        />
      }
    />
  );
}

interface ToggleRowProps {
  label: string;
  description?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  testId?: string;
}

/** One on/off setting: a switch on the row's trailing edge. */
function ToggleRow({
  label,
  description,
  checked,
  disabled = false,
  onChange,
  testId,
}: ToggleRowProps): JSX.Element {
  const id = useId();
  return (
    <SettingsRow
      label={label}
      description={description}
      htmlFor={id}
      control={
        <ToggleSwitch
          id={id}
          checked={checked}
          disabled={disabled}
          label={label}
          onChange={onChange}
          dataTestId={testId}
        />
      }
    />
  );
}

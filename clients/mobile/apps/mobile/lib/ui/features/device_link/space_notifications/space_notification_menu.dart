import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/models/space_notification_policy.dart';

const spaceNotificationsMenuValue = 'notifications';

PopupMenuItem<String> spaceNotificationsMenuItem(
  BuildContext context, {
  required Key key,
}) => PopupMenuItem<String>(
  key: key,
  value: spaceNotificationsMenuValue,
  child: Row(
    children: [
      CanopyIcon(
        glyph: CanopyGlyph.bell,
        size: 20,
        tint: Theme.of(context).colorScheme.onSurface,
      ),
      const SizedBox(width: 12),
      const Text(SpaceNotificationCopy.heading),
    ],
  ),
);

abstract final class SpaceNotificationCopy {
  static const heading = 'Notifications';
  static const loading = 'Loading…';
  static const writesClosed = 'Changing this isn’t available right now.';
  static const loadFailed = 'Couldn’t load. Reopen this menu to try again.';
  static const saveFailed = 'Couldn’t save. Try again.';
  static const changedElsewhere =
      'This changed somewhere else. Showing the latest.';
  static const deliveryInProgress =
      'A notification is being delivered. Try again in a moment.';
  static const unconfirmed =
      'Couldn’t confirm the change. Check your connection.';
}

enum SpaceNotificationChoice {
  all(null, 'all'),
  attention(SpaceNotificationLevel.attention, 'attention'),
  mute(SpaceNotificationLevel.mute, 'mute');

  const SpaceNotificationChoice(this.level, this.key);

  final SpaceNotificationLevel? level;

  final String key;

  static SpaceNotificationChoice of(SpaceNotificationLevel? level) =>
      switch (level) {
        null || SpaceNotificationLevel.all => all,
        SpaceNotificationLevel.attention => attention,
        SpaceNotificationLevel.mute => mute,
      };
}

enum SpaceNotificationMenuStatus { loading, ready, saving, failed }

class SpaceNotificationMenuState {
  const SpaceNotificationMenuState({
    required this.status,
    required this.override,
    required this.selectionKnown,
    this.pendingOverride,
    this.disabledReason,
    this.failure,
  });

  final SpaceNotificationMenuStatus status;
  final SpaceNotificationLevel? override;

  final SpaceNotificationLevel? pendingOverride;

  final bool selectionKnown;

  final String? disabledReason;

  final String? failure;

  SpaceNotificationChoice? get checked =>
      selectionKnown ? SpaceNotificationChoice.of(override) : null;

  SpaceNotificationChoice? get pending {
    if (status != SpaceNotificationMenuStatus.saving) return null;
    final choice = SpaceNotificationChoice.of(pendingOverride);
    return choice == checked ? null : choice;
  }

  bool get choicesEnabled => selectionKnown && disabledReason == null;

  bool get canSelect =>
      choicesEnabled && status != SpaceNotificationMenuStatus.saving;

  ({String text, bool isFailure})? get statusLine => switch (status) {
    SpaceNotificationMenuStatus.loading => (
      text: SpaceNotificationCopy.loading,
      isFailure: false,
    ),
    SpaceNotificationMenuStatus.saving => null,
    SpaceNotificationMenuStatus.failed => (
      text: failure ?? SpaceNotificationCopy.saveFailed,
      isFailure: true,
    ),
    SpaceNotificationMenuStatus.ready => switch (disabledReason) {
      final reason? => (text: reason, isFailure: false),
      null => null,
    },
  };
}

String spaceNotificationChoiceLabel(SpaceNotificationChoice choice) =>
    switch (choice) {
      SpaceNotificationChoice.all => 'All activity',
      SpaceNotificationChoice.attention => 'Needs my attention',
      SpaceNotificationChoice.mute => 'Mute',
    };

String spaceNotificationChoiceDescription(
  SpaceNotificationChoice choice,
) => switch (choice) {
  SpaceNotificationChoice.all => 'Notify me about everything in this space',
  SpaceNotificationChoice.attention =>
    'Notify me only when work needs input, approval, or review, is blocked, or fails',
  SpaceNotificationChoice.mute => 'Send no notifications from this space',
};

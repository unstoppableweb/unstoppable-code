import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_action_sheet.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_primary_slot.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';

import 'voice_mode_controller.dart';
import 'voice_mode_state.dart';

/// What to tell the person when voice mode stopped or couldn't start,
/// following desktop voice mode's failure copy for a paired phone. The
/// notice's **Try again** button follows where [voiceModeIssueRetryable]
/// allows it, so the message doesn't say it again.
String voiceModeIssueMessage(VoiceModeIssue issue) => switch (issue.code) {
  'busy' || 'voice_call_busy' =>
    'Voice is in use on your computer or another phone. End it there, then try again.',
  'language_model_unavailable' =>
    "Your computer's voice agent model can't answer right now. Check Settings, Voice on your computer.",
  'speech_models_unavailable' => switch (issue.detail) {
    'cancelled' => 'The voice download was cancelled.',
    'storage' =>
      "Your computer couldn't save its voice files. Free up space on it, then try again.",
    'source_unavailable' => "Your computer can't download voice files.",
    _ => "Couldn't get voice ready.",
  },
  'speech_models_missing' ||
  'speech_models_downloading' => "Couldn't get voice ready.",
  'disabled' ||
  'voice_call_unavailable' => 'Voice mode is off on your computer.',
  'unsupported_version' => 'Update your computer to use voice mode.',
  'voice_call_chat_unavailable' => "Voice mode can't use this chat.",
  'microphone_denied' || 'voice_call_microphone_denied' =>
    "Couldn't open the microphone. Check that microphone access is on for this app in Settings, then try again.",
  'connect_timeout' => "Voice mode couldn't connect to your computer.",
  'media_failed' => 'The connection to your computer stopped working.',
  'speech_failed' => "Your computer's speech engine stopped.",
  'expired' => 'Voice mode reached its time limit.',
  _ => "Voice mode can't start right now.",
};

/// Whether starting again can help: not while voice mode is off on the
/// computer, the computer is too old, the chat can't take it, or the
/// computer can't download its voice files.
bool voiceModeIssueRetryable(VoiceModeIssue issue) => switch (issue.code) {
  'disabled' ||
  'voice_call_unavailable' ||
  'unsupported_version' ||
  'voice_call_chat_unavailable' => false,
  'speech_models_unavailable' => issue.detail != 'source_unavailable',
  _ => true,
};

/// The composer control that starts voice mode: a 40px circle in a 48px
/// touch target with the waveform glyph, so it doesn't read as dictation.
/// The muted fill beside the dictation microphone, or Send's solid look when
/// the composer puts it in Send's slot ([CanopyComposerPrimarySlot]).
class VoiceModeButton extends StatelessWidget {
  const VoiceModeButton({super.key, required this.onPressed});

  static const double dimension = 40;
  static const double iconSize = 20;

  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    // In Send's slot (nothing to send), it takes Send's solid look.
    final primary = CanopyComposerPrimarySlot.of(context);
    final enabled = onPressed != null;
    final fill = primary && enabled ? colors.accent : colors['bg-muted'];
    return Material(
      type: MaterialType.transparency,
      child: IconButton(
        key: const ValueKey('composer-voice-mode'),
        tooltip: 'Voice mode',
        onPressed: onPressed,
        style: IconButton.styleFrom(
          backgroundColor: fill,
          disabledBackgroundColor: fill,
          highlightColor: colors.foreground.withValues(alpha: 0.12),
          padding: EdgeInsets.zero,
          minimumSize: const Size.square(dimension),
          fixedSize: const Size.square(dimension),
          tapTargetSize: MaterialTapTargetSize.padded,
          visualDensity: VisualDensity.standard,
          shape: const CircleBorder(),
        ),
        icon: CanopyIcon(
          glyph: CanopyGlyph.voiceMode,
          size: iconSize,
          tint: !enabled
              ? colors.disabledTint
              : primary
              ? colors.onAccent
              : colors.foregroundSecondary,
        ),
      ),
    );
  }
}

/// Why voice mode last stopped, above the composer, until the person starts
/// again or dismisses it.
class VoiceModeIssueNotice extends StatelessWidget {
  const VoiceModeIssueNotice({
    super.key,
    required this.issue,
    required this.onRetry,
    required this.onDismiss,
  });

  final VoiceModeIssue issue;

  /// Null where trying again can't help or voice mode isn't offered now.
  final VoidCallback? onRetry;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final retry = voiceModeIssueRetryable(issue) ? onRetry : null;
    return Padding(
      padding: const EdgeInsets.fromLTRB(8, 8, 8, 0),
      child: Semantics(
        liveRegion: true,
        child: InlineNotice(
          key: const ValueKey('voice-mode-issue'),
          glyph: CanopyGlyph.exclamationTriangle,
          state: voiceModeIssueMessage(issue),
          actions: [
            if (retry != null)
              (
                label: 'Try again',
                glyph: CanopyGlyph.arrowRotateClockwise,
                onPressed: retry,
              ),
            (
              label: 'Dismiss',
              glyph: CanopyGlyph.crossSmall,
              onPressed: onDismiss,
            ),
          ],
        ),
      ),
    );
  }
}

/// A round icon control in the voice bar, with a 48px touch target.
class VoiceModeIconButton extends StatelessWidget {
  const VoiceModeIconButton({
    super.key,
    required this.glyph,
    required this.tooltip,
    required this.onPressed,
    this.tint,
    this.background,
  });

  final CanopyGlyph glyph;
  final String tooltip;
  final VoidCallback? onPressed;
  final Color? tint;
  final Color? background;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final fill = background ?? colors['bg-muted'];
    return Material(
      type: MaterialType.transparency,
      child: IconButton(
        tooltip: tooltip,
        onPressed: onPressed,
        style: IconButton.styleFrom(
          backgroundColor: fill,
          disabledBackgroundColor: fill,
          highlightColor: colors.foreground.withValues(alpha: 0.12),
          padding: EdgeInsets.zero,
          minimumSize: const Size.square(VoiceModeButton.dimension),
          fixedSize: const Size.square(VoiceModeButton.dimension),
          tapTargetSize: MaterialTapTargetSize.padded,
          visualDensity: VisualDensity.standard,
          shape: const CircleBorder(),
        ),
        icon: CanopyIcon(
          glyph: glyph,
          size: VoiceModeButton.iconSize,
          tint: onPressed == null
              ? colors.disabledTint
              : tint ?? colors.foregroundSecondary,
        ),
      ),
    );
  }
}

/// A handoff the voice agent proposed: the person can say yes or no, or
/// tap. The voice agent sends it to the chat's agent itself. Both buttons
/// wait while a tap's answer is on its way.
class VoiceProposalCard extends StatelessWidget {
  const VoiceProposalCard({
    super.key,
    required this.proposal,
    required this.answering,
    required this.onAnswer,
  });

  final VoiceHandoffProposal proposal;
  final bool answering;
  final ValueChanged<bool> onAnswer;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Padding(
      key: ValueKey('voice-handoff-${proposal.id}'),
      padding: const EdgeInsets.all(4),
      child: CanopyCard(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 12,
            children: [
              Row(
                spacing: 8,
                children: [
                  CanopyIcon(
                    glyph: CanopyGlyph.agent,
                    size: 16,
                    tint: colors['fg-special'],
                  ),
                  Expanded(
                    child: Text(
                      'Send this to the agent?',
                      style: AppTypography.sectionLabel.copyWith(
                        color: colors.foregroundSecondary,
                      ),
                    ),
                  ),
                ],
              ),
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 120),
                child: SingleChildScrollView(
                  child: Text(
                    proposal.request ?? proposal.title,
                    style: AppTypography.bodyLarge.copyWith(
                      color: colors.foreground,
                    ),
                  ),
                ),
              ),
              Row(
                spacing: 8,
                children: [
                  Expanded(
                    child: CanopyButton(
                      key: ValueKey('voice-handoff-send-${proposal.id}'),
                      label: 'Send',
                      expand: true,
                      onPressed: answering ? null : () => onAnswer(true),
                    ),
                  ),
                  Expanded(
                    child: CanopyButton(
                      key: ValueKey('voice-handoff-decline-${proposal.id}'),
                      label: "Don't send",
                      variant: CanopyButtonVariant.inline,
                      foregroundColor: colors.foreground,
                      expand: true,
                      onPressed: answering ? null : () => onAnswer(false),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The audio outputs the call can switch to: the earpiece, the
/// loudspeaker, a wired headset or a Bluetooth device.
Future<void> showVoiceRouteSheet(
  BuildContext context,
  VoiceModeController controller,
) async {
  final routes = await controller.audioRoutes();
  if (!context.mounted) return;
  await showCanopyComposerActionSheet(
    context,
    actions: [
      if (routes.isEmpty)
        CanopyComposerSheetAction(
          id: 'voice-route-none',
          glyph: CanopyGlyph.speaker,
          label: 'No other audio outputs right now',
          enabled: false,
          onSelected: () {},
        )
      else
        for (final route in routes)
          CanopyComposerSheetAction(
            id: 'voice-route-${route.id}',
            glyph: CanopyGlyph.speaker,
            label: route.label,
            onSelected: () => unawaited(controller.selectAudioRoute(route.id)),
          ),
    ],
  );
}

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_action_sheet.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

import 'voice_mode_controller.dart';
import 'voice_mode_state.dart';

/// The line voice mode shows while no one is talking, as desktop's
/// `ComposerVoiceModeRow` words it.
String voiceModeStatusLabel(VoiceModeState state) => switch (state.phase) {
  VoiceModePhase.idle => '',
  VoiceModePhase.preparing => switch (state.downloadPercent) {
    final percent? => 'Getting voice ready, $percent%',
    null => 'Getting voice ready…',
  },
  VoiceModePhase.connecting => 'Connecting…',
  VoiceModePhase.listening => 'Listening…',
  VoiceModePhase.thinking => 'Thinking…',
  VoiceModePhase.speaking => 'Speaking…',
  VoiceModePhase.muted => 'Muted',
};

/// What to tell the person when voice mode stopped or couldn't start,
/// following desktop voice mode's failure copy for a paired phone.
String voiceModeIssueMessage(VoiceModeIssue issue) => switch (issue.code) {
  'busy' || 'voice_call_busy' =>
    'Voice is in use on your computer or another phone. End it there, then try again.',
  'language_model_unavailable' =>
    "Your computer's voice agent model can't answer right now. Check Settings, Voice on your computer.",
  'speech_models_unavailable' => switch (issue.detail) {
    'cancelled' => 'The voice download was cancelled. Try again.',
    'storage' =>
      "Your computer couldn't save its voice files. Free up space on it, then try again.",
    'source_unavailable' => "Your computer can't download voice files.",
    _ => "Couldn't get voice ready. Try again.",
  },
  'speech_models_missing' ||
  'speech_models_downloading' => "Couldn't get voice ready. Try again.",
  'disabled' ||
  'voice_call_unavailable' => 'Voice mode is off on your computer.',
  'unsupported_version' => 'Update your computer to use voice mode.',
  'voice_call_chat_unavailable' => "Voice mode can't use this chat.",
  'microphone_denied' || 'voice_call_microphone_denied' =>
    "Couldn't open the microphone. Check that microphone access is on for this app in Settings, then try again.",
  'connect_timeout' =>
    "Voice mode couldn't connect to your computer. Try again.",
  'media_failed' => 'The connection to your computer stopped working.',
  'speech_failed' => "Your computer's speech engine stopped. Try again.",
  'expired' => 'Voice mode reached its time limit.',
  _ => "Voice mode can't start right now.",
};

/// The composer control that starts voice mode. Sized and shaped like the
/// dictation microphone beside it.
class VoiceModeButton extends StatelessWidget {
  const VoiceModeButton({super.key, required this.onPressed});

  static const double dimension = 32;

  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) => _RoundIconButton(
    key: const ValueKey('composer-voice-mode'),
    glyph: CanopyGlyph.voiceMode,
    tooltip: 'Voice mode',
    onPressed: onPressed,
  );
}

/// Voice mode in the composer while it runs: the words being heard (or
/// where voice mode stands), a proposed handoff to answer, and its
/// controls. Stop takes Send's place.
class VoiceModeRow extends StatelessWidget {
  const VoiceModeRow({super.key, required this.controller});

  final VoiceModeController controller;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final state = controller.state;
      final colors = AppColors.of(context);
      final error = Theme.of(context).colorScheme.error;
      final muted = state.phase == VoiceModePhase.muted;
      final heard = state.liveText.trim();
      return Column(
        key: const ValueKey('voice-mode-row'),
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (state.proposal case final proposal?)
            _ProposalCard(
              proposal: proposal,
              onAnswer: (send) =>
                  unawaited(controller.answerProposal(send: send)),
            ),
          ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 48, maxHeight: 128),
            child: SingleChildScrollView(
              reverse: true,
              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 8),
              child: Row(
                spacing: 8,
                children: [
                  if (state.phase == VoiceModePhase.preparing)
                    SizedBox.square(
                      dimension: 14,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: colors.foregroundMuted,
                      ),
                    ),
                  Expanded(
                    child: Semantics(
                      liveRegion: true,
                      child: Text(
                        heard.isNotEmpty ? heard : voiceModeStatusLabel(state),
                        key: const ValueKey('voice-mode-live-text'),
                        style: AppTypography.bodySmall.copyWith(
                          color: colors.foregroundMuted,
                          fontStyle: heard.isNotEmpty ? FontStyle.italic : null,
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          Row(
            spacing: 4,
            children: [
              if (state.phase == VoiceModePhase.speaking)
                CanopyButton(
                  key: const ValueKey('voice-mode-interrupt'),
                  label: 'Stop talking',
                  variant: CanopyButtonVariant.inline,
                  onPressed: () => unawaited(controller.stopSpeaking()),
                ),
              const Spacer(),
              _RoundIconButton(
                key: const ValueKey('voice-mode-route'),
                glyph: CanopyGlyph.speaker,
                tooltip: 'Audio output',
                onPressed: state.live
                    ? () => unawaited(showVoiceRouteSheet(context, controller))
                    : null,
              ),
              _RoundIconButton(
                key: const ValueKey('voice-mode-mute'),
                glyph: CanopyGlyph.microphone,
                tooltip: muted ? 'Unmute' : 'Mute',
                tint: muted ? error : null,
                background: muted ? error.withValues(alpha: 0.1) : null,
                onPressed: state.live
                    ? () => unawaited(controller.setMuted(!muted))
                    : null,
              ),
              _StopButton(onPressed: () => unawaited(controller.end())),
            ],
          ),
        ],
      );
    },
  );
}

class _RoundIconButton extends StatelessWidget {
  const _RoundIconButton({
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
    return Material(
      type: MaterialType.transparency,
      child: IconButton(
        tooltip: tooltip,
        onPressed: onPressed,
        style: IconButton.styleFrom(
          backgroundColor: background ?? Colors.transparent,
          disabledBackgroundColor: background ?? Colors.transparent,
          highlightColor: colors.foreground.withValues(alpha: 0.12),
          padding: EdgeInsets.zero,
          minimumSize: const Size.square(VoiceModeButton.dimension),
          fixedSize: const Size.square(VoiceModeButton.dimension),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadii.md),
          ),
        ),
        icon: CanopyIcon(
          glyph: glyph,
          size: 16,
          tint: onPressed == null
              ? colors.disabledTint
              : tint ?? colors.foregroundSecondary,
        ),
      ),
    );
  }
}

/// Ends voice mode, in Send's place: desktop's "Stop" with its "End voice
/// mode" tooltip.
class _StopButton extends StatelessWidget {
  const _StopButton({required this.onPressed});

  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Tooltip(
      message: 'End voice mode',
      child: Material(
        type: MaterialType.transparency,
        child: InkWell(
          key: const ValueKey('voice-mode-stop'),
          onTap: onPressed,
          borderRadius: BorderRadius.circular(AppRadii.md),
          child: Container(
            height: 32,
            padding: const EdgeInsets.symmetric(horizontal: 10),
            decoration: BoxDecoration(
              color: colors['bg-quaternary'],
              border: Border.all(color: colors.border),
              borderRadius: BorderRadius.circular(AppRadii.md),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              spacing: 6,
              children: [
                CanopyIcon(
                  glyph: CanopyGlyph.stop,
                  size: 16,
                  tint: colors.foreground,
                ),
                Text(
                  'Stop',
                  style: AppTypography.bodySmall.copyWith(
                    color: colors.foreground,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// A handoff the voice agent proposed: the person can say yes or no, or
/// tap. The voice agent sends it to the chat's agent itself.
class _ProposalCard extends StatelessWidget {
  const _ProposalCard({required this.proposal, required this.onAnswer});

  final VoiceHandoffProposal proposal;
  final ValueChanged<bool> onAnswer;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Container(
      key: ValueKey('voice-handoff-${proposal.id}'),
      margin: const EdgeInsets.all(4),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: colors['bg-secondary'],
        border: Border.all(color: colors.border),
        borderRadius: BorderRadius.circular(AppRadii.lg),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 8,
        children: [
          Text(
            'Send this to the agent?',
            style: AppTypography.bodySmall.copyWith(
              color: colors.foregroundSecondary,
            ),
          ),
          ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 120),
            child: SingleChildScrollView(
              child: Text(
                proposal.request ?? proposal.title,
                style: AppTypography.body.copyWith(color: colors.foreground),
              ),
            ),
          ),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              CanopyButton(
                key: ValueKey('voice-handoff-send-${proposal.id}'),
                label: 'Send',
                onPressed: () => onAnswer(true),
              ),
              CanopyButton(
                key: ValueKey('voice-handoff-decline-${proposal.id}'),
                label: "Don't send",
                variant: CanopyButtonVariant.inline,
                onPressed: () => onAnswer(false),
              ),
            ],
          ),
        ],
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

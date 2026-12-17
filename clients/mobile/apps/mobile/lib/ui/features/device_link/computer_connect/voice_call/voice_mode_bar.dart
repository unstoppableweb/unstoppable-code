import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';

import 'voice_mode_controller.dart';
import 'voice_mode_controls.dart';
import 'voice_mode_elapsed.dart';
import 'voice_mode_focal.dart';
import 'voice_mode_state.dart';
import 'voice_mode_turn_line.dart';

/// Voice mode in the composer's place while minimized, and the
/// presentation on wide screens: who is talking, the words being heard or
/// spoken (or whose turn it is), the timer, a proposed handoff to answer,
/// and Mute, Audio, Expand and End.
class VoiceModeBar extends StatelessWidget {
  const VoiceModeBar({
    super.key,
    required this.controller,
    required this.identity,
    required this.agentName,
    required this.onExpand,
  });

  final VoiceModeController controller;

  /// The chat's glyph, small.
  final Widget identity;

  /// Who the phone calls, named while the call is placed.
  final String agentName;
  final VoidCallback onExpand;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final state = controller.state;
      final colors = AppColors.of(context);
      final muted = state.phase == VoiceModePhase.muted;
      final heard = state.liveText.trim();
      final spoken = state.phase == VoiceModePhase.speaking
          ? state.agentText.trim()
          : '';
      final line = heard.isNotEmpty
          ? heard
          : spoken.isNotEmpty
          ? spoken
          : voiceModeTurnLine(
              state,
              computerName: controller.computerName,
              agentName: agentName,
            );
      return Column(
        key: const ValueKey('voice-mode-bar'),
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (state.proposal case final proposal?)
            VoiceProposalCard(
              proposal: proposal,
              answering: controller.answeringProposal,
              onAnswer: (send) =>
                  unawaited(controller.answerProposal(send: send)),
            ),
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 4, 4, 0),
            child: Row(
              spacing: 8,
              children: [
                KeyedSubtree(
                  key: const ValueKey('voice-mode-level'),
                  child: VoiceModeFocal(
                    controller: controller,
                    identity: identity,
                    // The composer's surface.
                    backdrop: colors.surfaceRaised,
                    size: 26,
                  ),
                ),
                Expanded(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 96),
                    child: SingleChildScrollView(
                      reverse: true,
                      physics: const NeverScrollableScrollPhysics(),
                      child: Text(
                        line,
                        key: const ValueKey('voice-mode-live-text'),
                        style: AppTypography.body.copyWith(
                          color: heard.isNotEmpty
                              ? colors.foregroundSecondary
                              : colors.foreground,
                          fontStyle: heard.isNotEmpty ? FontStyle.italic : null,
                        ),
                      ),
                    ),
                  ),
                ),
                VoiceModeElapsed(startedAt: state.startedAt),
              ],
            ),
          ),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              VoiceModeIconButton(
                key: const ValueKey('voice-mode-mute'),
                glyph: muted
                    ? CanopyGlyph.microphoneOff
                    : CanopyGlyph.microphone,
                tooltip: muted ? 'Unmute' : 'Mute',
                // Filled while on, as in the view.
                tint: muted ? colors.background : null,
                background: muted ? colors.foreground : null,
                onPressed: state.live
                    ? () {
                        unawaited(AppHaptic.selection.play());
                        unawaited(controller.setMuted(!muted));
                      }
                    : null,
              ),
              VoiceModeIconButton(
                key: const ValueKey('voice-mode-route'),
                glyph: CanopyGlyph.speaker,
                tooltip: 'Audio output',
                onPressed: state.live
                    ? () {
                        unawaited(AppHaptic.selection.play());
                        unawaited(showVoiceRouteSheet(context, controller));
                      }
                    : null,
              ),
              VoiceModeIconButton(
                key: const ValueKey('voice-mode-expand'),
                glyph: CanopyGlyph.expand45,
                tooltip: 'Expand',
                onPressed: onExpand,
              ),
              const SizedBox(width: 4),
              _EndButton(
                onPressed: () {
                  unawaited(AppHaptic.medium.play());
                  unawaited(controller.end());
                },
              ),
            ],
          ),
        ],
      );
    },
  );
}

/// Ends voice mode, in Send's place: "End", as on desktop and web.
class _EndButton extends StatelessWidget {
  const _EndButton({required this.onPressed});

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
          customBorder: const StadiumBorder(),
          child: ConstrainedBox(
            // A 48px touch target around the 40px capsule.
            constraints: const BoxConstraints(minHeight: 48),
            child: Center(
              widthFactor: 1,
              child: Container(
                height: VoiceModeButton.dimension,
                padding: const EdgeInsets.symmetric(horizontal: 16),
                decoration: ShapeDecoration(
                  color: colors['bg-destructive'],
                  shape: const StadiumBorder(),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  spacing: 6,
                  children: [
                    CanopyIcon(
                      glyph: CanopyGlyph.stop,
                      size: VoiceModeButton.iconSize,
                      tint: colors['fg-emphasis'],
                    ),
                    Text(
                      'End',
                      style: AppTypography.sectionLabel.copyWith(
                        color: colors['fg-emphasis'],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

import 'voice_mode_controller.dart';
import 'voice_mode_controls.dart';
import 'voice_mode_elapsed.dart';
import 'voice_mode_focal.dart';
import 'voice_mode_state.dart';
import 'voice_mode_turn_line.dart';

/// Voice mode over the whole chat on a phone: a header with Minimize, the
/// chat's title and the timer; who is talking; what the agent says and the
/// person's live words; whose turn it is; a proposed handoff; and the dock
/// with Mute, End and Audio. A labelled region that covers the chat.
class VoiceModeView extends StatelessWidget {
  const VoiceModeView({
    super.key,
    required this.controller,
    required this.title,
    required this.identity,
    required this.onMinimize,
  });

  final VoiceModeController controller;
  final String title;

  /// The chat's glyph, large.
  final Widget identity;
  final VoidCallback onMinimize;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final insets = CanopyScaffold.contentPaddingOf(context);
    final bottom = math.max(
      insets.bottom,
      MediaQuery.paddingOf(context).bottom,
    );
    return Semantics(
      key: const ValueKey('voice-mode-view'),
      container: true,
      scopesRoute: true,
      explicitChildNodes: true,
      label: 'Voice mode',
      child: Material(
        color: colors.background,
        child: Padding(
          padding: EdgeInsets.fromLTRB(
            insets.left + 8,
            insets.top,
            insets.right + 8,
            bottom + 12,
          ),
          child: ListenableBuilder(
            listenable: controller,
            builder: (context, _) {
              final state = controller.state;
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _Header(
                    title: title,
                    startedAt: state.startedAt,
                    onMinimize: onMinimize,
                  ),
                  // Everything between the header and the dock scrolls when
                  // large text leaves too little room.
                  Expanded(
                    child: LayoutBuilder(
                      builder: (context, constraints) => SingleChildScrollView(
                        child: ConstrainedBox(
                          constraints: BoxConstraints(
                            minHeight: constraints.maxHeight,
                          ),
                          child: Column(
                            mainAxisAlignment: MainAxisAlignment.spaceBetween,
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              const SizedBox.shrink(),
                              Column(
                                spacing: 24,
                                children: [
                                  VoiceModeFocal(
                                    controller: controller,
                                    identity: identity,
                                    size: math.min(
                                      168,
                                      math.max(96, constraints.maxHeight * 0.4),
                                    ),
                                  ),
                                  _Captions(state: state),
                                ],
                              ),
                              Column(
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: [
                                  Padding(
                                    padding: const EdgeInsets.symmetric(
                                      vertical: 12,
                                    ),
                                    child: Semantics(
                                      liveRegion: true,
                                      child: Text(
                                        voiceModeTurnLine(
                                          state,
                                          computerName: controller.computerName,
                                        ),
                                        key: const ValueKey(
                                          'voice-mode-turn-line',
                                        ),
                                        textAlign: TextAlign.center,
                                        style: AppTypography.title.copyWith(
                                          color: colors.foreground,
                                        ),
                                      ),
                                    ),
                                  ),
                                  if (state.proposal case final proposal?)
                                    VoiceProposalCard(
                                      proposal: proposal,
                                      answering: controller.answeringProposal,
                                      onAnswer: (send) => unawaited(
                                        controller.answerProposal(send: send),
                                      ),
                                    ),
                                ],
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                  _Dock(controller: controller, state: state),
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}

class _Header extends StatelessWidget {
  const _Header({
    required this.title,
    required this.startedAt,
    required this.onMinimize,
  });

  final String title;
  final int? startedAt;
  final VoidCallback onMinimize;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Row(
      spacing: 8,
      children: [
        VoiceModeIconButton(
          key: const ValueKey('voice-mode-minimize'),
          glyph: CanopyGlyph.minimize45,
          tooltip: 'Minimize',
          background: Colors.transparent,
          onPressed: onMinimize,
        ),
        Expanded(
          child: Text(
            title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: AppTypography.sectionLabel.copyWith(
              color: colors.foregroundSecondary,
            ),
          ),
        ),
        // Balances the Minimize button so the title stays centered.
        ConstrainedBox(
          constraints: const BoxConstraints(minWidth: 48),
          child: Center(
            widthFactor: 1,
            child: VoiceModeElapsed(startedAt: startedAt),
          ),
        ),
      ],
    );
  }
}

/// What the agent is saying in the larger type, and the person's live words
/// in italic below it, each at most three lines with the newest in view.
class _Captions extends StatelessWidget {
  const _Captions({required this.state});

  final VoiceModeState state;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final agent = state.agentText.trim();
    final heard = state.liveText.trim();
    if (agent.isEmpty && heard.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16),
      child: Column(
        spacing: 8,
        children: [
          if (agent.isNotEmpty)
            _NewestLines(
              key: const ValueKey('voice-mode-agent-text'),
              text: agent,
              style: AppTypography.bodyLarge.copyWith(color: colors.foreground),
            ),
          if (heard.isNotEmpty)
            _NewestLines(
              key: const ValueKey('voice-mode-live-text'),
              text: heard,
              style: AppTypography.bodyLarge.copyWith(
                color: colors.foregroundSecondary,
                fontStyle: FontStyle.italic,
              ),
            ),
        ],
      ),
    );
  }
}

/// [text] clipped to its last three lines.
class _NewestLines extends StatelessWidget {
  const _NewestLines({super.key, required this.text, required this.style});

  final String text;
  final TextStyle style;

  @override
  Widget build(BuildContext context) {
    final line = MediaQuery.textScalerOf(
      context,
    ).scale(style.fontSize! * (style.height ?? 1.2));
    return ConstrainedBox(
      constraints: BoxConstraints(maxHeight: line * 3),
      child: SingleChildScrollView(
        reverse: true,
        physics: const NeverScrollableScrollPhysics(),
        child: Text(text, textAlign: TextAlign.center, style: style),
      ),
    );
  }
}

/// Mute, End and Audio: large labelled controls with End, the way out, in
/// the middle.
class _Dock extends StatelessWidget {
  const _Dock({required this.controller, required this.state});

  final VoiceModeController controller;
  final VoiceModeState state;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final muted = state.phase == VoiceModePhase.muted;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _DockButton(
          key: const ValueKey('voice-mode-view-mute'),
          glyph: muted ? CanopyGlyph.microphoneOff : CanopyGlyph.microphone,
          label: muted ? 'Unmute' : 'Mute',
          fill: muted ? colors['bg-destructive-muted'] : colors['bg-muted'],
          tint: muted ? colors['fg-destructive'] : colors.foreground,
          onPressed: state.live
              ? () {
                  unawaited(HapticFeedback.selectionClick());
                  unawaited(controller.setMuted(!muted));
                }
              : null,
        ),
        _DockButton(
          key: const ValueKey('voice-mode-view-end'),
          glyph: CanopyGlyph.stop,
          label: 'End',
          fill: colors['bg-destructive'],
          tint: colors['fg-emphasis'],
          onPressed: () {
            unawaited(HapticFeedback.mediumImpact());
            unawaited(controller.end());
          },
        ),
        _DockButton(
          key: const ValueKey('voice-mode-view-route'),
          glyph: CanopyGlyph.speaker,
          label: 'Audio',
          fill: colors['bg-muted'],
          tint: colors.foreground,
          onPressed: state.live
              ? () => unawaited(showVoiceRouteSheet(context, controller))
              : null,
        ),
      ],
    );
  }
}

class _DockButton extends StatelessWidget {
  const _DockButton({
    super.key,
    required this.glyph,
    required this.label,
    required this.fill,
    required this.tint,
    required this.onPressed,
  });

  static const double _size = 64;

  final CanopyGlyph glyph;
  final String label;
  final Color fill;
  final Color tint;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final enabled = onPressed != null;
    return Expanded(
      child: Semantics(
        button: true,
        enabled: enabled,
        label: label,
        excludeSemantics: true,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          spacing: 6,
          children: [
            Material(
              color: fill,
              shape: const CircleBorder(),
              child: InkWell(
                customBorder: const CircleBorder(),
                onTap: onPressed,
                child: SizedBox.square(
                  dimension: _size,
                  child: Center(
                    child: CanopyIcon(
                      glyph: glyph,
                      size: 20,
                      tint: enabled ? tint : colors.disabledTint,
                    ),
                  ),
                ),
              ),
            ),
            Text(
              label,
              textAlign: TextAlign.center,
              style: AppTypography.bodySmall.copyWith(
                color: enabled
                    ? colors.foregroundSecondary
                    : colors.disabledTint,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

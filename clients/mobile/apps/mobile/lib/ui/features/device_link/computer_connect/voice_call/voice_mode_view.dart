import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/core/typography.dart';

import 'voice_mode_calling.dart';
import 'voice_mode_controller.dart';
import 'voice_mode_controls.dart';
import 'voice_mode_elapsed.dart';
import 'voice_mode_focal.dart';
import 'voice_mode_presentation.dart';
import 'voice_mode_state.dart';
import 'voice_mode_turn_line.dart';

class VoiceModeView extends StatefulWidget {
  const VoiceModeView({
    super.key,
    required this.controller,
    required this.title,
    required this.agentName,
    required this.identity,
    required this.onMinimize,
  });

  final VoiceModeController controller;
  final String title;

  final String agentName;

  final Widget identity;
  final VoidCallback onMinimize;

  @override
  State<VoiceModeView> createState() => _VoiceModeViewState();
}

class _VoiceModeViewState extends State<VoiceModeView> {
  final _portal = OverlayPortalController();

  static final _dark = AppTheme.dark;

  @override
  void initState() {
    super.initState();
    _portal.show();
  }

  @override
  Widget build(BuildContext context) => OverlayPortal(
    controller: _portal,
    overlayChildBuilder: (context) => Positioned.fill(
      child: BlockSemantics(
        child: Theme(
          data: _dark,
          child: _Immersive(
            controller: widget.controller,
            title: widget.title,
            agentName: widget.agentName,
            identity: widget.identity,
            onMinimize: widget.onMinimize,
          ),
        ),
      ),
    ),
    child: const SizedBox.expand(),
  );
}

class _Immersive extends StatelessWidget {
  const _Immersive({
    required this.controller,
    required this.title,
    required this.agentName,
    required this.identity,
    required this.onMinimize,
  });

  final VoiceModeController controller;
  final String title;
  final String agentName;
  final Widget identity;
  final VoidCallback onMinimize;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final system = MediaQuery.paddingOf(context);
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light.copyWith(
        statusBarColor: Colors.transparent,
        systemStatusBarContrastEnforced: false,
        systemNavigationBarColor: colors.background,
        systemNavigationBarDividerColor: Colors.transparent,
        systemNavigationBarIconBrightness: Brightness.light,
        systemNavigationBarContrastEnforced: false,
      ),
      child: Semantics(
        key: const ValueKey('voice-mode-view'),
        container: true,
        scopesRoute: true,
        explicitChildNodes: true,
        label: 'Voice mode',
        child: Material(
          color: colors.background,
          child: Padding(
            padding: EdgeInsets.fromLTRB(
              system.left + 12,
              system.top + 4,
              system.right + 12,
              math.max(system.bottom, 12) + 12,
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
                      computerName: controller.computerName,
                      onMinimize: onMinimize,
                    ),
                    Expanded(
                      child: LayoutBuilder(
                        builder: (context, constraints) =>
                            SingleChildScrollView(
                              child: ConstrainedBox(
                                constraints: BoxConstraints(
                                  minHeight: constraints.maxHeight,
                                ),
                                child: Column(
                                  mainAxisAlignment:
                                      MainAxisAlignment.spaceBetween,
                                  crossAxisAlignment:
                                      CrossAxisAlignment.stretch,
                                  children: [
                                    Column(
                                      children: [
                                        SizedBox(
                                          height: constraints.maxHeight * 0.07,
                                        ),
                                        VoiceModeFocal(
                                          controller: controller,
                                          identity: identity,
                                          backdrop: colors.background,
                                          size: state.proposal == null
                                              ? (constraints.maxHeight * 0.24)
                                                    .clamp(72.0, 132.0)
                                              : (constraints.maxHeight * 0.14)
                                                    .clamp(56.0, 88.0),
                                        ),
                                        _Talker(
                                          state: state,
                                          agentName: agentName,
                                        ),
                                        const SizedBox(height: 12),
                                        _Captions(
                                          state: state,
                                          agentName: agentName,
                                        ),
                                      ],
                                    ),
                                    _Prompt(
                                      controller: controller,
                                      state: state,
                                    ),
                                  ],
                                ),
                              ),
                            ),
                      ),
                    ),
                    const SizedBox(height: 12),
                    _Dock(controller: controller, state: state),
                  ],
                );
              },
            ),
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
    required this.computerName,
    required this.onMinimize,
  });

  final String title;
  final int? startedAt;
  final String? computerName;
  final VoidCallback onMinimize;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final computer = computerName?.trim() ?? '';
    final meta = AppTypography.bodySmall.copyWith(
      color: colors.foregroundMuted,
    );
    return Row(
      children: [
        VoiceModeIconButton(
          key: const ValueKey('voice-mode-minimize'),
          glyph: CanopyGlyph.chevronDownMedium,
          tooltip: 'Minimize',
          tint: colors.foreground,
          onPressed: onMinimize,
        ),
        Expanded(
          child: Column(
            spacing: 2,
            children: [
              Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.center,
                style: AppTypography.strongTitle.copyWith(
                  color: colors.foreground,
                ),
              ),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                spacing: 6,
                children: [
                  if (startedAt != null) ...[
                    Container(
                      width: 6,
                      height: 6,
                      decoration: BoxDecoration(
                        color: colors['fg-positive'],
                        shape: BoxShape.circle,
                      ),
                    ),
                    VoiceModeElapsed(startedAt: startedAt),
                  ],
                  if (computer.isNotEmpty)
                    Flexible(
                      child: Text(
                        startedAt == null ? computer : '· $computer',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: meta,
                      ),
                    ),
                ],
              ),
            ],
          ),
        ),
        const SizedBox(width: 48),
      ],
    );
  }
}

class _Talker extends StatelessWidget {
  const _Talker({required this.state, required this.agentName});

  final VoiceModeState state;
  final String agentName;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final (label, color) = switch (voiceModeTalker(state)) {
      VoiceModeTalker.agent => (agentName, colors['fg-special']),
      VoiceModeTalker.person => ('You', colors['fg-info']),
      VoiceModeTalker.none => ('', colors.foregroundMuted),
    };
    return Text(
      label.toUpperCase(),
      key: const ValueKey('voice-mode-talker'),
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      textAlign: TextAlign.center,
      style: AppTypography.overline.copyWith(color: color),
    );
  }
}

class _Captions extends StatelessWidget {
  const _Captions({required this.state, required this.agentName});

  final VoiceModeState state;

  final String agentName;

  static const _liveLines = 3;
  static const _previousLines = 2;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final scaler = MediaQuery.textScalerOf(context);
    double lineOf(TextStyle style) =>
        scaler.scale(style.fontSize! * (style.height ?? 1.2));
    final liveStyle = AppTypography.captionDisplay;
    final previousStyle = AppTypography.body;
    final captions = voiceModeCaptions(state);
    Key keyOf({required bool agent}) =>
        ValueKey(agent ? 'voice-mode-agent-text' : 'voice-mode-live-text');
    return ConstrainedBox(
      constraints: BoxConstraints(
        minHeight: state.proposal == null ? lineOf(liveStyle) * _liveLines : 0,
      ),
      child: state.outgoing
          ? VoiceCallingTitle(state: state, agentName: agentName)
          : Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                spacing: 8,
                children: [
                  if (captions.previous case final previous?)
                    _NewestLines(
                      key: keyOf(agent: !captions.liveIsAgent),
                      text: previous,
                      lines: _previousLines,
                      style: previousStyle.copyWith(
                        color: colors.foregroundMuted,
                      ),
                    ),
                  if (captions.live case final live?)
                    _NewestLines(
                      key: keyOf(agent: captions.liveIsAgent),
                      text: live,
                      lines: _liveLines,
                      style: liveStyle.copyWith(
                        color: captions.liveIsAgent
                            ? colors.foreground
                            : colors.foregroundSecondary,
                      ),
                    ),
                ],
              ),
            ),
    );
  }
}

class _NewestLines extends StatelessWidget {
  const _NewestLines({
    super.key,
    required this.text,
    required this.lines,
    required this.style,
  });

  final String text;
  final int lines;
  final TextStyle style;

  @override
  Widget build(BuildContext context) {
    final scaler = MediaQuery.textScalerOf(context);
    final line = scaler.scale(style.fontSize! * (style.height ?? 1.2));
    return LayoutBuilder(
      builder: (context, constraints) {
        final painter = TextPainter(
          text: TextSpan(text: text, style: style),
          textScaler: scaler,
          textDirection: Directionality.of(context),
          textAlign: TextAlign.center,
        )..layout(maxWidth: constraints.maxWidth);
        final clipped = painter.computeLineMetrics().length > lines;
        painter.dispose();
        final newest = ConstrainedBox(
          constraints: BoxConstraints(maxHeight: line * lines),
          child: SingleChildScrollView(
            reverse: true,
            physics: const NeverScrollableScrollPhysics(),
            child: Text(text, textAlign: TextAlign.center, style: style),
          ),
        );
        if (!clipped) return newest;
        return ShaderMask(
          blendMode: BlendMode.dstIn,
          shaderCallback: (bounds) => LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [
              style.color!.withValues(alpha: 0),
              style.color!.withValues(alpha: 1),
            ],
            stops: [0, 1 / lines],
          ).createShader(bounds),
          child: newest,
        );
      },
    );
  }
}

class _Prompt extends StatelessWidget {
  const _Prompt({required this.controller, required this.state});

  final VoiceModeController controller;
  final VoiceModeState state;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 12),
          child: Semantics(
            liveRegion: true,
            child: Text(
              state.outgoing
                  ? ''
                  : voiceModeTurnLine(
                      state,
                      computerName: controller.computerName,
                    ),
              key: const ValueKey('voice-mode-turn-line'),
              textAlign: TextAlign.center,
              style: AppTypography.body.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
          ),
        ),
        if (state.proposal case final proposal?)
          VoiceProposalCard(
            proposal: proposal,
            answering: controller.answeringProposal,
            onAnswer: (send) =>
                unawaited(controller.answerProposal(send: send)),
          ),
      ],
    );
  }
}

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
          fill: muted ? colors.foreground : colors['bg-muted'],
          tint: muted ? colors.background : colors.foreground,
          haptic: AppHaptic.selection,
          onPressed: state.live
              ? () => unawaited(controller.setMuted(!muted))
              : null,
        ),
        _DockButton(
          key: const ValueKey('voice-mode-view-end'),
          glyph: CanopyGlyph.stop,
          label: 'End',
          width: 84,
          fill: colors['bg-destructive'],
          tint: colors['fg-emphasis'],
          haptic: AppHaptic.medium,
          onPressed: () => unawaited(controller.end()),
        ),
        _DockButton(
          key: const ValueKey('voice-mode-view-route'),
          glyph: CanopyGlyph.speaker,
          label: 'Audio',
          fill: colors['bg-muted'],
          tint: colors.foreground,
          haptic: AppHaptic.selection,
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
    required this.haptic,
    required this.onPressed,
    this.width = _height,
  });

  static const double _height = 62;

  final CanopyGlyph glyph;
  final String label;
  final Color fill;
  final Color tint;
  final AppHaptic haptic;
  final double width;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final enabled = onPressed != null;
    final radius = BorderRadius.circular(_height / 2);
    return Expanded(
      child: Semantics(
        button: true,
        enabled: enabled,
        label: label,
        excludeSemantics: true,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          spacing: 8,
          children: [
            DecoratedBox(
              decoration: BoxDecoration(
                color: enabled ? fill : fill.withValues(alpha: 0.5),
                borderRadius: radius,
              ),
              child: CanopyPressable(
                onTap: onPressed,
                haptic: haptic,
                pressedScale: 0.94,
                borderRadius: radius,
                child: SizedBox(
                  width: width,
                  height: _height,
                  child: Center(
                    child: CanopyIcon(
                      glyph: glyph,
                      size: 24,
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

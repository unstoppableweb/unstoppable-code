import 'dart:math' as math;

import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView, BotIdentityView;
import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';
import 'package:mobile/core/design-system/bot/bot_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/launch_view.dart';
import 'package:mobile/ui/core/typography.dart';

import 'voice_mode_controller.dart';
import 'voice_mode_state.dart';

/// The Orchestrator's project, whose chats show its default glyph when the
/// computer predates sending the chat's Bot.
const _orchestratorProjectId = 'app-advisor';

/// Who the person is talking to in a [size] square: the chat's Bot glyph;
/// for an Orchestrator chat from a computer that sends none, the
/// Orchestrator's default glyph; otherwise the product mark.
class VoiceModeIdentity extends StatelessWidget {
  const VoiceModeIdentity({
    super.key,
    required this.bot,
    required this.projectId,
    required this.size,
  });

  final BotIdentityView? bot;
  final String? projectId;
  final double size;

  @override
  Widget build(BuildContext context) {
    final bot = this.bot;
    if (bot != null) return BotGlyph(value: bot.glyph, size: size);
    if (projectId == _orchestratorProjectId) {
      return BotGlyph(value: const BotGlyphView.default_(), size: size);
    }
    return ExcludeSemantics(
      child: ClipRRect(
        borderRadius: BorderRadius.circular(size / 4),
        child: Image.asset(
          LaunchView.markAsset,
          width: size,
          height: size,
          fit: BoxFit.cover,
        ),
      ),
    );
  }
}

/// The voice view's focal point: [identity] inside a ring that swells with
/// the microphone's level while the person talks and with the computer's
/// while it speaks. Dashed while the agent thinks or handed-off work runs, a
/// progress ring while the speech models download, and still with a muted
/// badge while muted. It animates between level samples with a ticker, and
/// holds still with animations off, while muted and while the app is paused
/// (no frames are drawn then).
class VoiceModeFocal extends StatefulWidget {
  const VoiceModeFocal({
    super.key,
    required this.controller,
    required this.identity,
    this.size = 168,
  });

  final VoiceModeController controller;
  final Widget identity;
  final double size;

  @override
  State<VoiceModeFocal> createState() => _VoiceModeFocalState();
}

class _VoiceModeFocalState extends State<VoiceModeFocal>
    with SingleTickerProviderStateMixin {
  late final Ticker _ticker = createTicker(_tick);
  final _level = ValueNotifier<double>(0);
  bool _animationsOff = false;

  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_sync);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _animationsOff = MediaQuery.disableAnimationsOf(context);
    _sync();
  }

  @override
  void didUpdateWidget(VoiceModeFocal old) {
    super.didUpdateWidget(old);
    if (!identical(old.controller, widget.controller)) {
      old.controller.removeListener(_sync);
      widget.controller.addListener(_sync);
    }
    _sync();
  }

  /// Which level drives the ring now, or null while it rests.
  double Function()? get _source {
    if (_animationsOff) return null;
    final controller = widget.controller;
    return switch (controller.state.phase) {
      VoiceModePhase.listening => () => controller.inputLevel,
      VoiceModePhase.speaking => () => controller.outputLevel,
      _ => null,
    };
  }

  void _sync() {
    if (!mounted) return;
    final moving = _source != null;
    if (moving && !_ticker.isActive) {
      _ticker.start();
    } else if (!moving && _ticker.isActive) {
      _ticker.stop();
      _level.value = 0;
    }
  }

  void _tick(Duration _) {
    final source = _source;
    if (source == null) return;
    // Ease toward the latest sample: levels arrive about every 100 ms.
    final target = source().clamp(0.0, 1.0);
    final next = _level.value + (target - _level.value) * 0.3;
    if ((next - _level.value).abs() > 0.001) _level.value = next;
  }

  @override
  void dispose() {
    widget.controller.removeListener(_sync);
    _ticker.dispose();
    _level.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final state = widget.controller.state;
    final size = widget.size;
    final ring = colors.accent;
    final dashed =
        state.phase == VoiceModePhase.thinking ||
        (state.phase == VoiceModePhase.listening && state.handoffWorking);
    final muted = state.phase == VoiceModePhase.muted;
    final percent = state.downloadPercent;
    final Widget outline = switch (state.phase) {
      VoiceModePhase.preparing || VoiceModePhase.connecting => SizedBox.square(
        dimension: size,
        child: CircularProgressIndicator(
          key: const ValueKey('voice-mode-focal-progress'),
          value: percent == null ? (_animationsOff ? 0 : null) : percent / 100,
          strokeWidth: 3,
          color: ring,
          backgroundColor: colors.border,
        ),
      ),
      _ when dashed => CustomPaint(
        size: Size.square(size),
        painter: _DashedRing(color: ring),
      ),
      _ => ValueListenableBuilder<double>(
        valueListenable: _level,
        builder: (context, level, child) => Transform.scale(
          scale: 1 + level * 0.18,
          child: Opacity(
            opacity: muted ? 0.4 : 0.5 + level * 0.5,
            child: child,
          ),
        ),
        child: Container(
          width: size,
          height: size,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            border: Border.all(color: muted ? colors.border : ring, width: 3),
          ),
        ),
      ),
    };
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: 8,
      children: [
        SizedBox.square(
          key: const ValueKey('voice-mode-focal'),
          dimension: size * 1.2,
          child: Stack(
            alignment: Alignment.center,
            children: [
              outline,
              widget.identity,
              if (muted)
                Positioned(
                  // On the ring, down and to the right.
                  right: math.max(0, size * 0.25 - 16),
                  bottom: math.max(0, size * 0.25 - 16),
                  child: Container(
                    key: const ValueKey('voice-mode-focal-muted'),
                    padding: EdgeInsets.all(size >= 96 ? 6 : 1),
                    decoration: BoxDecoration(
                      color: colors['bg-destructive'],
                      shape: BoxShape.circle,
                      border: Border.all(color: colors.background, width: 2),
                    ),
                    child: CanopyIcon(
                      glyph: CanopyGlyph.microphoneOff,
                      size: size >= 96 ? 20 : 14,
                      tint: colors['fg-emphasis'],
                    ),
                  ),
                ),
            ],
          ),
        ),
        if (state.phase == VoiceModePhase.preparing && percent != null)
          Text(
            '$percent%',
            style: AppTypography.bodySmall.copyWith(
              color: colors.foregroundMuted,
            ),
          ),
      ],
    );
  }
}

class _DashedRing extends CustomPainter {
  const _DashedRing({required this.color});

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3
      ..strokeCap = StrokeCap.round;
    final rect = Offset.zero & size;
    const dashes = 24;
    const sweep = 2 * math.pi / dashes;
    for (var i = 0; i < dashes; i++) {
      canvas.drawArc(rect.deflate(1.5), i * sweep, sweep * 0.55, false, paint);
    }
  }

  @override
  bool shouldRepaint(_DashedRing old) => old.color != color;
}

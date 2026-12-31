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

import 'voice_mode_calling.dart';
import 'voice_mode_controller.dart';
import 'voice_mode_presentation.dart';
import 'voice_mode_state.dart';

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
    if (projectId == voiceOrchestratorProjectId) {
      return BotGlyph(value: const BotGlyphView.default_(), size: size);
    }
    return ExcludeSemantics(
      child: ClipOval(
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

class VoiceModeFocal extends StatefulWidget {
  const VoiceModeFocal({
    super.key,
    required this.controller,
    required this.identity,
    required this.backdrop,
    this.size = 132,
  });

  final VoiceModeController controller;
  final Widget identity;

  final Color backdrop;

  final double size;

  @override
  State<VoiceModeFocal> createState() => _VoiceModeFocalState();
}

class _VoiceModeFocalState extends State<VoiceModeFocal>
    with SingleTickerProviderStateMixin {
  late final Ticker _ticker = createTicker(_tick);
  final _level = ValueNotifier<double>(0);
  final _turn = ValueNotifier<double>(0);
  bool _animationsOff = false;

  static const _turnPeriod = Duration(seconds: 12);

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

  bool get _dashed {
    final state = widget.controller.state;
    return state.phase == VoiceModePhase.thinking ||
        (state.phase == VoiceModePhase.listening && state.handoffWorking);
  }

  double Function()? get _source {
    if (_animationsOff || _dashed) return null;
    final controller = widget.controller;
    return switch (controller.state.phase) {
      VoiceModePhase.listening => () => controller.inputLevel,
      VoiceModePhase.speaking => () => controller.outputLevel,
      _ => null,
    };
  }

  void _sync() {
    if (!mounted) return;
    final moving = _source != null || (_dashed && !_animationsOff);
    if (moving && !_ticker.isActive) {
      _ticker.start();
    } else if (!moving && _ticker.isActive) {
      _ticker.stop();
    }
    if (_source == null) _level.value = 0;
  }

  void _tick(Duration elapsed) {
    if (_dashed) {
      _turn.value =
          elapsed.inMilliseconds %
          _turnPeriod.inMilliseconds /
          _turnPeriod.inMilliseconds;
    }
    final source = _source;
    if (source == null) return;
    final target = source().clamp(0.0, 1.0);
    final next = _level.value + (target - _level.value) * 0.3;
    if ((next - _level.value).abs() > 0.001) _level.value = next;
  }

  @override
  void dispose() {
    widget.controller.removeListener(_sync);
    _ticker.dispose();
    _level.dispose();
    _turn.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final state = widget.controller.state;
    final size = widget.size;
    final compact = size < 64;
    final box = size * (compact ? 1.5 : 1.8);
    final muted = state.phase == VoiceModePhase.muted;
    final percent = state.downloadPercent;
    final tint = voiceModeTalker(state) == VoiceModeTalker.person && !_dashed
        ? colors['fg-info']
        : colors['fg-special'];
    final halo = compact ? _Aura.compactHalo : _Aura.halo;
    final stroke = compact ? 2.0 : 3.0;
    final Widget aura = switch (state.phase) {
      VoiceModePhase.preparing || VoiceModePhase.calling
          when state.speechModels == null =>
        VoiceCallingHalo(
          diameter: size,
          halo: halo,
          box: box,
          color: colors['fg-special'],
          ringingSince: widget.controller.ringingSince,
        ),
      VoiceModePhase.preparing ||
      VoiceModePhase.calling ||
      VoiceModePhase.connecting => SizedBox.square(
        dimension: size * halo + stroke,
        child: CircularProgressIndicator(
          key: const ValueKey('voice-mode-focal-progress'),
          value: percent == null ? (_animationsOff ? 0 : null) : percent / 100,
          strokeWidth: stroke,
          strokeCap: StrokeCap.round,
          color: colors.foreground,
          backgroundColor: colors.border,
        ),
      ),
      _ when _dashed => ValueListenableBuilder<double>(
        valueListenable: _turn,
        builder: (context, turn, ring) =>
            Transform.rotate(angle: turn * 2 * math.pi, child: ring),
        child: RepaintBoundary(
          child: CustomPaint(
            size: Size.square(box),
            painter: _Aura(
              diameter: size,
              color: tint,
              level: 0,
              compact: compact,
              dashedTurn: 0,
            ),
          ),
        ),
      ),
      _ when muted => CustomPaint(
        size: Size.square(box),
        painter: _Aura(
          diameter: size,
          color: colors.border,
          level: 0,
          compact: compact,
          glow: false,
        ),
      ),
      _ => ValueListenableBuilder<double>(
        valueListenable: _level,
        builder: (context, level, _) => CustomPaint(
          size: Size.square(box),
          painter: _Aura(
            diameter: size,
            color: tint,
            level: level,
            compact: compact,
          ),
        ),
      ),
    };
    final badge = compact ? 16.0 : 32.0;
    final badgeInset = box / 2 - size / 2 * math.sqrt1_2 - badge / 2;
    return SizedBox.square(
      key: const ValueKey('voice-mode-focal'),
      dimension: box,
      child: Stack(
        alignment: Alignment.center,
        clipBehavior: Clip.none,
        children: [
          aura,
          DecoratedBox(
            decoration: BoxDecoration(
              color: widget.backdrop,
              shape: BoxShape.circle,
            ),
            child: SizedBox.square(
              dimension: size,
              child: FittedBox(child: widget.identity),
            ),
          ),
          if (muted)
            Positioned(
              right: badgeInset,
              bottom: badgeInset,
              child: Container(
                key: const ValueKey('voice-mode-focal-muted'),
                width: badge,
                height: badge,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: colors['bg-destructive'],
                  shape: BoxShape.circle,
                  border: Border.all(color: widget.backdrop, width: 2),
                ),
                child: CanopyIcon(
                  glyph: CanopyGlyph.microphoneOff,
                  size: compact ? 10 : 16,
                  tint: colors['fg-emphasis'],
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _Aura extends CustomPainter {
  const _Aura({
    required this.diameter,
    required this.color,
    required this.level,
    required this.compact,
    this.glow = true,
    this.dashedTurn,
  });

  static const halo = 1.2;
  static const compactHalo = 1.22;

  final double diameter;
  final Color color;
  final double level;
  final bool compact;
  final bool glow;
  final double? dashedTurn;

  @override
  void paint(Canvas canvas, Size size) {
    final center = size.center(Offset.zero);
    final half = diameter / 2;
    if (glow) {
      final radius = half * (compact ? 1.4 : 1.5 + 0.35 * level);
      canvas.drawCircle(
        center,
        radius,
        Paint()
          ..shader = RadialGradient(
            colors: [
              color.withValues(alpha: (compact ? 0.22 : 0.26) + 0.3 * level),
              color.withValues(alpha: 0),
            ],
            stops: const [0.45, 1],
          ).createShader(Rect.fromCircle(center: center, radius: radius)),
      );
    }
    final turn = dashedTurn;
    if (turn != null) {
      _dashes(canvas, center, half * (compact ? compactHalo : halo), turn);
      return;
    }
    final stroke = compact ? 2.0 : 1.5;
    final rings = compact ? 1 : 2;
    for (var i = 0; i < rings; i++) {
      final radius = compact
          ? half * (compactHalo + 0.12 * level)
          : half * (halo + 0.2 * i) + half * (0.08 + 0.12 * i) * level;
      final alpha = compact
          ? 0.7 + 0.3 * level
          : (0.6 - 0.25 * i) * (0.55 + 0.45 * level);
      canvas.drawCircle(
        center,
        radius,
        Paint()
          ..color = color.withValues(alpha: alpha)
          ..style = PaintingStyle.stroke
          ..strokeWidth = stroke,
      );
    }
  }

  void _dashes(Canvas canvas, Offset center, double radius, double turn) {
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = compact ? 2 : 3
      ..strokeCap = StrokeCap.round;
    final rect = Rect.fromCircle(center: center, radius: radius);
    final dashes = compact ? 12 : 28;
    final sweep = 2 * math.pi / dashes;
    final start = turn * 2 * math.pi;
    for (var i = 0; i < dashes; i++) {
      canvas.drawArc(rect, start + i * sweep, sweep * 0.5, false, paint);
    }
  }

  @override
  bool shouldRepaint(_Aura old) =>
      old.diameter != diameter ||
      old.color != color ||
      old.level != level ||
      old.compact != compact ||
      old.glow != glow ||
      old.dashedTurn != dashedTurn;
}

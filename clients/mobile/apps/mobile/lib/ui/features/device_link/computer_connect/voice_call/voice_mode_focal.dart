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

/// Who the person is talking to in a [size] circle: the chat's Bot glyph;
/// for an Orchestrator chat from a computer that sends none, the
/// Orchestrator's default glyph; otherwise the product mark, cropped round
/// like the Bot glyphs so it sits evenly inside the rings.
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

/// The voice view's focal point: [identity] as a [size] circle inside an aura
/// that is the call's level meter. Its rings and glow swell with the
/// microphone's level while the person talks (in the info blue) and with the
/// computer's while it speaks (in the special purple). A slowly turning
/// dashed ring while the agent thinks or handed-off work runs, the calling
/// halo ([VoiceCallingHalo]) while the call is placed and rings, a progress
/// ring while reconnecting or downloading the speech models, and still with
/// a muted badge while muted. Below 64px it draws a compact single ring for
/// the bar. It animates with a ticker only while a level or the dashed ring
/// moves, holds still with animations off (still colored by who talks), and
/// draws nothing while the app is paused (no frames are drawn then).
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

  /// The surface the focal sits on, which backs the identity and rims the
  /// muted badge.
  final Color backdrop;

  /// The identity circle's diameter; the aura spreads around it.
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

  /// One turn of the dashed ring takes this long.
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

  /// Which level drives the aura now, or null while it rests.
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
    // The person in the info blue; the agent, and its thinking or
    // handed-off work, in the special purple.
    final tint = voiceModeTalker(state) == VoiceModeTalker.person && !_dashed
        ? colors['fg-info']
        : colors['fg-special'];
    // Every ring, the progress ring's included, starts at this radius, in
    // halves of [size]: just outside the identity, as its halo.
    final halo = compact ? _Aura.compactHalo : _Aura.halo;
    final stroke = compact ? 2.0 : 3.0;
    final Widget aura = switch (state.phase) {
      // Placing the call, and ringing: the calling halo, unless the
      // computer must first download its speech models.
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
        // The indicator strokes inside its box.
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
      // The dashes are painted once and turned as a layer, so the slow turn
      // composites each frame instead of repainting the ring.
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
    // The badge's center sits on the circle at 45°, down and to the right.
    final badgeInset = box / 2 - size / 2 * math.sqrt1_2 - badge / 2;
    // The download's percentage is in the status line beside or under it.
    return SizedBox.square(
      key: const ValueKey('voice-mode-focal'),
      dimension: box,
      child: Stack(
        alignment: Alignment.center,
        clipBehavior: Clip.none,
        children: [
          aura,
          // An opaque disc of the surface under the identity, so the glow
          // never shows through a translucent disc and its edge stays
          // crisp.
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

/// The aura around an identity of [diameter]: a soft glow and concentric
/// rings in [color] that grow and brighten with [level], or a dashed ring
/// turned by [dashedTurn] (a fraction of a full turn).
class _Aura extends CustomPainter {
  const _Aura({
    required this.diameter,
    required this.color,
    required this.level,
    required this.compact,
    this.glow = true,
    this.dashedTurn,
  });

  /// The first ring's radius, in halves of the identity's diameter: just
  /// outside its circle, as its halo.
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

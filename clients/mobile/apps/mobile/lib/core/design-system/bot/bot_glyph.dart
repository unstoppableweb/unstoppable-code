import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:computer_connect_core/computer_connect_core.dart'
    show
        BotColorView,
        BotColorView_Custom,
        BotColorView_Theme,
        BotGlyphView,
        BotGlyphView_Default,
        BotGlyphView_Emoji,
        BotGlyphView_Icon,
        BotGlyphView_Image,
        BotGlyphView_ImageUrl;
import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:mobile/ui/core/design_tokens.dart';

import '../icon/canopy_glyph.dart';
import 'bot_picture.dart';

/// The glyph for each icon a Bot can pick, by its manifest name, as
/// `BOT_ICON_OPTIONS` in `packages/ui-shared/src/components/bots/bot-icons.ts`
/// draws them.
const Map<String, CanopyGlyph> botIconGlyphs = {
  'rocket': CanopyGlyph.rocket,
  'bug': CanopyGlyph.bug,
  'code': CanopyGlyph.codeBrackets,
  'boxes': CanopyGlyph.buildingBlocks,
  'file-search': CanopyGlyph.pageSearch,
  'chart': CanopyGlyph.chart4,
  'line-chart': CanopyGlyph.lineChart1,
  'calendar-clock': CanopyGlyph.calendarClock,
  'clock': CanopyGlyph.clock,
  'mail': CanopyGlyph.email1,
  'bell': CanopyGlyph.bell,
  'laptop': CanopyGlyph.macbook,
  'bot': CanopyGlyph.robot,
  'brain': CanopyGlyph.brain1,
  'sparkles': CanopyGlyph.sparkle,
  'eye': CanopyGlyph.eyeOpen,
  'shield': CanopyGlyph.shield,
  'shield-check': CanopyGlyph.shieldCheck,
  'lock': CanopyGlyph.lock,
  'globe': CanopyGlyph.globe,
  'cloud': CanopyGlyph.cloud,
  'sun': CanopyGlyph.sun,
  'moon': CanopyGlyph.moon,
  'star': CanopyGlyph.star,
  'camera': CanopyGlyph.camera1,
};

/// A Bot icon's glyph; an icon this build doesn't know draws the robot.
CanopyGlyph botIconGlyph(String name) =>
    botIconGlyphs[name] ?? CanopyGlyph.robot;

/// The default Bot mark (the Orchestrator's), as desktop's `AppAdvisorIcon`.
const CanopyGlyph botDefaultGlyph = CanopyGlyph.orbit;

/// An icon's or emoji's side in a [BotGlyph] of [size]: about half the
/// circle, which keeps a square glyph's corners well inside it, plus a
/// little so it still reads at list sizes (12 of 20, 68 of 132).
double _glyphSide(double size) => size / 2 + 2;

/// Resolved semantic colors of the surface a glyph sits on, as
/// `BotColorTheme` in `bot-colors.ts`.
final class BotColorTheme {
  const BotColorTheme({
    required this.surface,
    required this.backdrops,
    required this.neutral,
    required this.palette,
  });

  /// The same tokens desktop's `useBotColorTheme` reads.
  factory BotColorTheme.of(AppColors colors) {
    final neutral = colors['fg-secondary'];
    return BotColorTheme(
      surface: colors['bg-secondary'],
      backdrops: [colors['bg-base'], colors['bg-quaternary']],
      neutral: neutral,
      palette: {
        'neutral': neutral,
        for (var i = 1; i <= 6; i++)
          'categorical-$i': colors.values['categorical-$i'] ?? neutral,
      },
    );
  }

  final Color surface;
  final List<Color> backdrops;
  final Color neutral;
  final Map<String, Color> palette;
}

/// A Bot color resolved against a surface, as `BotColors` in `bot-colors.ts`.
typedef BotColors = ({
  String ink,
  String tile,
  String bubble,
  String bubbleInk,
  String swatch,
  String swatchInk,
  bool adjusted,
  bool valid,
});

typedef _Rgb = (int, int, int);

/// Accepts user color data as `#rgb` or `#rrggbb`, never anything else.
String? normalizeBotHex(String value) {
  final match = RegExp(
    r'^#?([a-f\d]{3}|[a-f\d]{6})$',
    caseSensitive: false,
  ).firstMatch(value.trim());
  final digits = match?.group(1);
  if (digits == null) return null;
  final full = digits.length == 3
      ? digits.split('').map((c) => '$c$c').join()
      : digits;
  return '#${full.toLowerCase()}';
}

_Rgb _rgbOfHex(String hex) {
  final normalized = normalizeBotHex(hex)!;
  return (
    int.parse(normalized.substring(1, 3), radix: 16),
    int.parse(normalized.substring(3, 5), radix: 16),
    int.parse(normalized.substring(5, 7), radix: 16),
  );
}

_Rgb _rgbOf(Color color) =>
    ((color.r * 255).round(), (color.g * 255).round(), (color.b * 255).round());

String _hex(_Rgb color) =>
    '#${[color.$1, color.$2, color.$3].map((c) => c.toRadixString(16).padLeft(2, '0')).join()}';

// JavaScript's Math.round: halves round up, also for negatives.
int _jsRound(double value) => (value + 0.5).floor();

_Rgb _mix(_Rgb a, _Rgb b, double amount) => (
  _jsRound(a.$1 + (b.$1 - a.$1) * amount),
  _jsRound(a.$2 + (b.$2 - a.$2) * amount),
  _jsRound(a.$3 + (b.$3 - a.$3) * amount),
);

double _luminance(_Rgb color) {
  double linear(int value) {
    final c = value / 255;
    return c <= 0.04045
        ? c / 12.92
        : math.pow((c + 0.055) / 1.055, 2.4).toDouble();
  }

  return 0.2126 * linear(color.$1) +
      0.7152 * linear(color.$2) +
      0.0722 * linear(color.$3);
}

double _contrast(_Rgb a, _Rgb b) {
  final left = _luminance(a);
  final right = _luminance(b);
  return (math.max(left, right) + 0.05) / (math.min(left, right) + 0.05);
}

const _Rgb _black = (0, 0, 0);
const _Rgb _white = (255, 255, 255);

/// A Bot's color tinted onto [theme]'s surface, with ink solved for 4.5:1
/// contrast on every resulting fill. A port of `deriveBotColors` in
/// `packages/ui-shared/src/lib/bot-colors.ts`; keep the two in step.
BotColors deriveBotColors(BotColorView color, BotColorTheme theme) {
  final normalized = switch (color) {
    BotColorView_Custom(:final hex) => normalizeBotHex(hex),
    BotColorView_Theme() => null,
  };
  final source = switch (color) {
    BotColorView_Custom() when normalized != null => _rgbOfHex(normalized),
    BotColorView_Custom() => _rgbOf(theme.neutral),
    BotColorView_Theme(:final key) => _rgbOf(
      theme.palette[key] ?? theme.neutral,
    ),
  };
  final surface = _rgbOf(theme.surface);
  final tile = _mix(surface, source, 0.16);
  final bubble = _mix(surface, source, 0.08);
  final backgrounds = [surface, tile, bubble, ...theme.backdrops.map(_rgbOf)];
  final target = backgrounds.every((bg) => _contrast(_black, bg) >= 4.5)
      ? _black
      : _white;
  var ink = source;
  for (var step = 0; step <= 100; step += 1) {
    ink = _mix(source, target, step / 100);
    if (backgrounds.every((bg) => _contrast(ink, bg) >= 4.5)) break;
  }
  final swatchInk = _contrast(_black, ink) >= _contrast(_white, ink)
      ? _black
      : _white;
  return (
    ink: _hex(ink),
    tile: _hex(tile),
    bubble: _hex(bubble),
    bubbleInk: _hex(ink),
    swatch: _hex(ink),
    swatchInk: _hex(swatchInk),
    adjusted: _hex(ink) != _hex(source),
    valid: color is! BotColorView_Custom || normalized != null,
  );
}

Color _colorOfHex(String hex) =>
    Color(int.parse('ff${hex.substring(1)}', radix: 16));

/// A Bot's glyph in a [size] circle, like a contact's avatar, so every kind
/// keeps one silhouette and sits evenly inside voice mode's round rings: its
/// icon on a disc tinted with its color, its emoji on a muted disc, or its
/// image cropped to fill the circle, from its bytes or the cloud URL the
/// computer sent ([BotPicture]). The default glyph, and an image that
/// doesn't load or decode, draw [botDefaultGlyph] on a muted disc.
/// Decorative: the Bot's name sits beside it or in the surrounding label.
class BotGlyph extends StatefulWidget {
  const BotGlyph({super.key, required this.value, this.size = 32});

  final BotGlyphView value;
  final double size;

  @override
  State<BotGlyph> createState() => _BotGlyphState();
}

class _BotGlyphState extends State<BotGlyph> {
  /// The image's base64 and its bytes, decoded once so a rebuild never
  /// decodes them again or hands [Image.memory] new bytes.
  String? _imageData;
  Uint8List? _imageBytes;

  Uint8List? _bytesOf(String data) {
    if (identical(data, _imageData) || data == _imageData) return _imageBytes;
    _imageData = data;
    try {
      _imageBytes = base64Decode(data);
    } on FormatException {
      _imageBytes = null;
    }
    return _imageBytes;
  }

  @override
  Widget build(BuildContext context) {
    final size = widget.size;
    final colors = AppColors.of(context);
    Widget disc({required Color background, required Widget child}) =>
        ExcludeSemantics(
          child: Container(
            width: size,
            height: size,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: background,
              shape: BoxShape.circle,
            ),
            child: child,
          ),
        );
    Widget glyph(CanopyGlyph glyph, Color tint) => SvgPicture.asset(
      glyph.assetPath,
      width: _glyphSide(size),
      height: _glyphSide(size),
      colorFilter: ColorFilter.mode(tint, BlendMode.srcIn),
    );
    final fallback = disc(
      background: colors['bg-muted'],
      child: glyph(botDefaultGlyph, colors.foregroundSecondary),
    );
    switch (widget.value) {
      case BotGlyphView_Default():
        return fallback;
      case BotGlyphView_Icon(:final name, :final color):
        final derived = deriveBotColors(color, BotColorTheme.of(colors));
        return disc(
          background: _colorOfHex(derived.tile),
          child: glyph(botIconGlyph(name), _colorOfHex(derived.ink)),
        );
      case BotGlyphView_Emoji(:final emoji):
        return disc(
          background: colors['bg-muted'],
          child: Text(
            emoji,
            maxLines: 1,
            textScaler: TextScaler.noScaling,
            style: TextStyle(fontSize: _glyphSide(size), height: 1),
          ),
        );
      case BotGlyphView_ImageUrl(:final url):
        return BotPicture(url: url, size: size, fallback: fallback);
      case BotGlyphView_Image(:final data):
        final bytes = _bytesOf(data);
        if (bytes == null) return fallback;
        return ExcludeSemantics(
          child: ClipOval(
            child: Image.memory(
              bytes,
              width: size,
              height: size,
              fit: BoxFit.cover,
              gaplessPlayback: true,
              errorBuilder: (_, _, _) => fallback,
            ),
          ),
        );
    }
  }
}

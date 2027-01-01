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

CanopyGlyph botIconGlyph(String name) =>
    botIconGlyphs[name] ?? CanopyGlyph.robot;

const CanopyGlyph botDefaultGlyph = CanopyGlyph.orbit;

double _glyphSide(double size) => size / 2 + 2;

final class BotColorTheme {
  const BotColorTheme({
    required this.surface,
    required this.backdrops,
    required this.neutral,
    required this.palette,
  });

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

int _jsRound(double value) => (value + 0.5).floor();

_Rgb _mix(_Rgb a, _Rgb b, double amount) => (
  _jsRound(a.$1 + (b.$1 - a.$1) * amount),
  _jsRound(a.$2 + (b.$2 - a.$2) * amount),
  _jsRound(a.$3 + (b.$3 - a.$3) * amount),
);

double _linear(int value) {
  final c = value / 255;
  return c <= 0.04045
      ? c / 12.92
      : math.pow((c + 0.055) / 1.055, 2.4).toDouble();
}

double _luminance(_Rgb color) {
  return 0.2126 * _linear(color.$1) +
      0.7152 * _linear(color.$2) +
      0.0722 * _linear(color.$3);
}

double _contrast(_Rgb a, _Rgb b) {
  final left = _luminance(a);
  final right = _luminance(b);
  return (math.max(left, right) + 0.05) / (math.min(left, right) + 0.05);
}

const _Rgb _black = (0, 0, 0);
const _Rgb _white = (255, 255, 255);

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

Color _avatarBackground(BotColorView color, BotColorTheme theme) =>
    switch (color) {
      BotColorView_Custom(:final hex) => _customSwatch(hex, theme.neutral),
      BotColorView_Theme(:final key) => _avatarSwatch(
        theme.palette[key] ?? theme.neutral,
      ),
    };

Color _customSwatch(String value, Color neutral) {
  final normalized = normalizeBotHex(value);
  if (normalized == null) return _avatarSwatch(neutral);
  final source = _rgbOfHex(normalized);
  var adjusted = source;
  for (var step = 1; _contrast(_white, adjusted) < 3; step++) {
    adjusted = _mix(source, _black, step / 100);
  }
  return Color.fromARGB(255, adjusted.$1, adjusted.$2, adjusted.$3);
}

Color _avatarSwatch(Color source) {
  final (red, green, blue) = _rgbOf(source);
  final r = _linear(red);
  final g = _linear(green);
  final b = _linear(blue);
  double root(double x) => math.pow(x, 1 / 3).toDouble();
  final l = root(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  final m = root(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  final s = root(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  final a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  final bAxis = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  final chroma = math.sqrt(a * a + bAxis * bAxis);
  final hue = math.atan2(bAxis, a);
  final lightness = chroma < 0.04 ? 0.62 : 0.64 + 0.02 * math.cos(hue);
  final c = chroma < 0.04 ? 0.0 : 0.18;
  final x = c * math.cos(hue);
  final y = c * math.sin(hue);
  double cube(double v) => v * v * v;
  final ll = cube(lightness + 0.3963377774 * x + 0.2158037573 * y);
  final mm = cube(lightness - 0.1055613458 * x - 0.0638541728 * y);
  final ss = cube(lightness - 0.0894841775 * x - 1.291485548 * y);
  int srgb(double v) {
    final value = v <= 0.0031308
        ? 12.92 * v
        : 1.055 * math.pow(v, 1 / 2.4) - 0.055;
    return (value.clamp(0, 1) * 255).round();
  }

  return Color.fromARGB(
    255,
    srgb(4.0767416621 * ll - 3.3077115913 * mm + 0.2309699292 * ss),
    srgb(-1.2684380046 * ll + 2.6097574011 * mm - 0.3413193965 * ss),
    srgb(-0.0041960863 * ll - 0.7034186147 * mm + 1.707614701 * ss),
  );
}

Future<Map<String, Uint8List>> _decodePortraits(String json) async {
  final entries = jsonDecode(json);
  if (entries is! List) throw const FormatException('Invalid Bot portraits');
  return {
    for (final entry in entries)
      if (entry case {'id': final String id, 'data': final String data})
        id: base64Decode(data),
  };
}

class BotGlyph extends StatefulWidget {
  const BotGlyph({super.key, required this.value, this.size = 32});

  final BotGlyphView value;
  final double size;

  @override
  State<BotGlyph> createState() => _BotGlyphState();
}

class _BotGlyphState extends State<BotGlyph> {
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
        final background = _avatarBackground(color, BotColorTheme.of(colors));
        if (name.startsWith('avatar-')) {
          return FutureBuilder(
            future: DefaultAssetBundle.of(context).loadStructuredData(
              'assets/bitmap-avatars.json',
              _decodePortraits,
            ),
            builder: (context, snapshot) {
              final bytes = snapshot.data?[name];
              if (bytes == null) return fallback;
              return disc(
                background: background,
                child: ClipOval(
                  child: Image.memory(
                    bytes,
                    width: size,
                    height: size,
                    filterQuality: FilterQuality.none,
                    errorBuilder: (_, _, _) => fallback,
                  ),
                ),
              );
            },
          );
        }
        return disc(
          background: background,
          child: glyph(botIconGlyph(name), colors['fg-emphasis']),
        );
      case BotGlyphView_Emoji(:final emoji, :final color):
        return disc(
          background: _avatarBackground(color, BotColorTheme.of(colors)),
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

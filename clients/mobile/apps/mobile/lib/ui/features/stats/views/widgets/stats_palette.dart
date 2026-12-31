import 'package:flutter/material.dart';
import 'package:mobile/brand/brand.g.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';

List<Color> statsPalette(Brightness brightness) =>
    _palettes.putIfAbsent(brightness, () => _buildPalette(brightness));

final Map<Brightness, List<Color>> _palettes = {};

List<Color> _buildPalette(Brightness brightness) {
  final semantic = brightness == Brightness.dark
      ? Brand.darkSemanticColors
      : Brand.lightSemanticColors;
  final primitives = brightness == Brightness.dark
      ? Brand.darkPrimitives
      : Brand.lightPrimitives;
  final tier = brightness == Brightness.dark ? '300' : '600';
  return List.unmodifiable([
    for (var i = 1; i <= 6; i++)
      semantic['categorical-$i'] ?? primitives['blue-$tier'] ?? Colors.grey,
    primitives['cyan-$tier'] ?? Colors.grey,
    primitives['pink-$tier'] ?? Colors.grey,
  ]);
}

Color statsSeriesColor(int index, Brightness brightness) {
  final palette = statsPalette(brightness);
  return palette[index % palette.length];
}

Color statsKeyColor(
  PivotedSeries series,
  String key,
  Brightness brightness, {
  required Color fallback,
  String othersKey = 'Others',
}) {
  var index = series.keys.indexOf(key);
  if (index < 0) index = series.keys.indexOf(othersKey);
  return index < 0 ? fallback : statsSeriesColor(index, brightness);
}

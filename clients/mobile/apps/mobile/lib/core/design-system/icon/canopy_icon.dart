import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';

import 'canopy_glyph.dart';

class CanopyIcon extends StatelessWidget {
  const CanopyIcon({super.key, required this.glyph, this.size = 24, this.tint});

  final CanopyGlyph glyph;

  final double size;

  final Color? tint;

  @override
  Widget build(BuildContext context) {
    final resolvedSize = glyph.isBrandMark ? size : (size <= 16 ? 14.0 : 20.0);
    return SvgPicture.asset(
      glyph.assetPath,
      width: resolvedSize,
      height: resolvedSize,
      colorFilter: tint == null
          ? null
          : ColorFilter.mode(tint!, BlendMode.srcIn),
    );
  }
}

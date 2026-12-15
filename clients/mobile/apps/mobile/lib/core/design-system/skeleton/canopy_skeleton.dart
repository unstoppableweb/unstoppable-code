import 'dart:math' as math;

import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/design_tokens.dart';

/// A measured loading state: [child] is the real component with sample data,
/// laid out but never painted. One bar is drawn per line of its text and one
/// block per [CanopySkeletonBlock], so the skeleton has the loaded layout and
/// nothing moves when the content arrives. Fills, small icons and controls
/// are left out on purpose, except a [CanopySkeletonSurface].
///
/// Only those bars and blocks are painted: nothing of [child] itself, so a
/// repaint boundary, platform view or animation inside it never shows.
/// Give it plain rows.
class CanopySkeleton extends StatelessWidget {
  const CanopySkeleton({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) => ExcludeSemantics(
    child: IgnorePointer(
      child: _SkeletonPaint(
        color: AppColors.of(context)['bg-muted'],
        child: child,
      ),
    ),
  );
}

/// Marks a slot that is part of a row's structure, such as its leading
/// icon, so [CanopySkeleton] draws it as a neutral block instead of leaving
/// a gap. Outside a skeleton it paints [child] as usual.
class CanopySkeletonBlock extends SingleChildRenderObjectWidget {
  const CanopySkeletonBlock({
    super.key,
    this.radius = AppRadii.sm,
    super.child,
  });

  final double radius;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      RenderCanopySkeletonBlock(radius);

  @override
  void updateRenderObject(
    BuildContext context,
    RenderCanopySkeletonBlock renderObject,
  ) => renderObject.radius = radius;
}

/// What [CanopySkeleton] finds to draw a [CanopySkeletonBlock].
class RenderCanopySkeletonBlock extends RenderProxyBox {
  RenderCanopySkeletonBlock(this._radius);

  double _radius;
  double get radius => _radius;
  set radius(double value) {
    if (_radius == value) return;
    _radius = value;
    markNeedsPaint();
  }
}

/// Marks a card behind a row's content, so [CanopySkeleton] keeps its
/// [color] fill under the bars and the card does not appear on load.
/// Outside a skeleton it paints [child] as usual.
class CanopySkeletonSurface extends SingleChildRenderObjectWidget {
  const CanopySkeletonSurface({
    super.key,
    required this.color,
    required this.radius,
    super.child,
  });

  final Color color;
  final double radius;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      RenderCanopySkeletonSurface(color, radius);

  @override
  void updateRenderObject(
    BuildContext context,
    RenderCanopySkeletonSurface renderObject,
  ) => renderObject
    ..color = color
    ..radius = radius;
}

/// What [CanopySkeleton] finds to draw a [CanopySkeletonSurface].
class RenderCanopySkeletonSurface extends RenderProxyBox {
  RenderCanopySkeletonSurface(this._color, this._radius);

  Color _color;
  Color get color => _color;
  set color(Color value) {
    if (_color == value) return;
    _color = value;
    markNeedsPaint();
  }

  double _radius;
  double get radius => _radius;
  set radius(double value) {
    if (_radius == value) return;
    _radius = value;
    markNeedsPaint();
  }
}

class _SkeletonPaint extends SingleChildRenderObjectWidget {
  const _SkeletonPaint({required this.color, super.child});

  final Color color;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderSkeleton(color);

  @override
  void updateRenderObject(BuildContext context, _RenderSkeleton renderObject) {
    if (renderObject.color == color) return;
    renderObject
      ..color = color
      ..markNeedsPaint();
  }
}

class _RenderSkeleton extends RenderProxyBox {
  _RenderSkeleton(this.color);

  Color color;

  /// A bar's share of its line's height, so lines read as text, not slabs.
  static const double _barShare = 0.62;

  @override
  void paint(PaintingContext context, Offset offset) {
    final paint = Paint()..color = color;
    final bounds = offset & size;
    final canvas = context.canvas;
    // [node]'s box within this skeleton, if any of it is.
    void fill(RenderBox node, double radius, Paint paint) {
      final rect = _rectOf(
        node,
        Offset.zero & node.size,
        offset,
      ).intersect(bounds);
      if (rect.isEmpty) return;
      canvas.drawRRect(
        RRect.fromRectAndRadius(rect, Radius.circular(radius)),
        paint,
      );
    }

    void draw(RenderObject node) {
      if (node is RenderCanopySkeletonBlock) {
        fill(node, node.radius, paint);
        return;
      }
      if (node is RenderCanopySkeletonSurface) {
        fill(node, node.radius, Paint()..color = node.color);
        node.visitChildren(draw);
        return;
      }
      if (node is RenderParagraph) {
        for (final line in _lines(node)) {
          final rect = _rectOf(node, line, offset).intersect(bounds);
          if (rect.width < 8) continue;
          final height = rect.height * _barShare;
          final bar = Rect.fromCenter(
            center: rect.center,
            width: rect.width,
            height: height,
          );
          canvas.drawRRect(
            RRect.fromRectAndRadius(bar, Radius.circular(height / 2)),
            paint,
          );
        }
        return;
      }
      node.visitChildren(draw);
    }

    if (child case final child?) draw(child);
  }

  Rect _rectOf(RenderBox node, Rect local, Offset offset) =>
      MatrixUtils.transformRect(node.getTransformTo(this), local).shift(offset);

  /// The painted extent of each line of [paragraph], one rect per line.
  static List<Rect> _lines(RenderParagraph paragraph) {
    final length = paragraph.text.toPlainText(includeSemanticsLabels: false);
    final boxes = paragraph.getBoxesForSelection(
      TextSelection(baseOffset: 0, extentOffset: length.length),
    );
    final lines = <Rect>[];
    for (final box in boxes) {
      final rect = box.toRect();
      final index = lines.indexWhere(
        (line) =>
            math.min(line.bottom, rect.bottom) - math.max(line.top, rect.top) >
            0,
      );
      if (index < 0) {
        lines.add(rect);
      } else {
        lines[index] = lines[index].expandToInclude(rect);
      }
    }
    return lines;
  }
}

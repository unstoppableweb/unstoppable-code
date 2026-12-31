import 'dart:math' as math;

import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/design_tokens.dart';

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

  static const double _barShare = 0.62;

  @override
  void paint(PaintingContext context, Offset offset) {
    final paint = Paint()..color = color;
    final bounds = offset & size;
    final canvas = context.canvas;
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

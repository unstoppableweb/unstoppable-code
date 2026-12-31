library;

import 'package:flutter/material.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_math_fork/flutter_math.dart';
import 'package:flutter_math_fork/tex.dart';

const Set<String> messageMathFenceLanguages = {'math', 'latex', 'tex'};

const int _maxMathLength = 20000;

const int _maxMathBlockLines = 200;

const int _maxMathExpressions = 1000;

final class MessageMathBudget {
  int _remaining = _maxMathExpressions;

  bool take() {
    if (_remaining == 0) return false;
    _remaining--;
    return true;
  }
}

final RegExp _inlineMathPattern = RegExp(
  r'(?<!\\)\$\$([^$\n]{1,2000}?)\$\$'
  r'|(?<!\\)\\\(([^\n]{1,2000}?)\\\)'
  r'|(?<![\\$])\$(?![\s$])([^$\n]{0,2000}?[^\s$\\])\$(?![$0-9])',
);

final RegExp _bareUrlPattern = RegExp(r'(?:https?://|www\.)[^\s)]+');

const String _maskStart = '\uE000';
const String _maskEnd = '\uE001';
final RegExp _maskPattern = RegExp('$_maskStart(\\d+)$_maskEnd');

typedef MessageMathSource = ({String source, String tex, bool display});

final class MaskedMessageMath {
  MaskedMessageMath._(this.text, this._expressions);

  final String text;
  final List<MessageMathSource> _expressions;

  bool get isEmpty => _expressions.isEmpty;

  String restore(String masked) => masked.replaceAllMapped(
    _maskPattern,
    (match) => _expressions[int.parse(match.group(1)!)].source,
  );

  List<({String text, MessageMathSource? math})> split(String masked) {
    final pieces = <({String text, MessageMathSource? math})>[];
    var cursor = 0;
    for (final match in _maskPattern.allMatches(masked)) {
      if (match.start > cursor) {
        pieces.add((text: masked.substring(cursor, match.start), math: null));
      }
      final math = _expressions[int.parse(match.group(1)!)];
      pieces.add((text: math.source, math: math));
      cursor = match.end;
    }
    if (cursor < masked.length) {
      pieces.add((text: masked.substring(cursor), math: null));
    }
    return pieces;
  }
}

MaskedMessageMath maskMessageMath(String text, MessageMathBudget budget) {
  final empty = MaskedMessageMath._(text, const []);
  if (text.contains(_maskStart) || text.contains(_maskEnd)) return empty;
  final expressions = <MessageMathSource>[];
  final masked = StringBuffer();
  var cursor = 0;
  final segments = <(int, int)>[];
  var from = 0;
  for (final url in _bareUrlPattern.allMatches(text)) {
    segments.add((from, url.start));
    from = url.end;
  }
  segments.add((from, text.length));
  search:
  for (final (start, end) in segments) {
    final segment = text.substring(start, end);
    for (final match in _inlineMathPattern.allMatches(segment)) {
      if (!budget.take()) break search;
      masked
        ..write(text.substring(cursor, start + match.start))
        ..write('$_maskStart${expressions.length}$_maskEnd');
      expressions.add((
        source: match.group(0)!,
        tex: (match.group(1) ?? match.group(2) ?? match.group(3)!).trim(),
        display: match.group(1) != null,
      ));
      cursor = start + match.end;
    }
  }
  if (expressions.isEmpty) return empty;
  masked.write(text.substring(cursor));
  return MaskedMessageMath._(masked.toString(), expressions);
}

(String, int)? parseMessageMathBlock(List<String> lines, int start) {
  final first = lines[start].trim();
  final String close;
  if (first.startsWith(r'$$')) {
    close = r'$$';
  } else if (first.startsWith(r'\[')) {
    close = r'\]';
  } else {
    return null;
  }
  final body = StringBuffer();
  var rest = first.substring(2);
  if (rest.trim().isNotEmpty && !rest.contains(close)) return null;
  var index = start;
  while (true) {
    final closeAt = rest.indexOf(close);
    if (closeAt != -1) {
      if (rest.substring(closeAt + close.length).trim().isNotEmpty) {
        return null;
      }
      body.write(rest.substring(0, closeAt));
      break;
    }
    body.writeln(rest);
    index++;
    if (index >= lines.length ||
        index - start > _maxMathBlockLines ||
        body.length > _maxMathLength) {
      return null;
    }
    rest = lines[index].trim();
  }
  final tex = body.toString().trim();
  if (tex.isEmpty || tex.length > _maxMathLength) return null;
  return (tex, index + 1);
}

SyntaxTree? _parseTex(String tex) {
  try {
    return SyntaxTree(
      greenRoot: TexParser(tex, const TexParserSettings()).parse(),
    );
  } on Object {
    return null;
  }
}

SyntaxTree? parseInlineMath(String tex) => _parseTex(tex);

const double _minInlineScale = 0.6;

class MessageInlineMath extends StatelessWidget {
  const MessageInlineMath({
    super.key,
    required this.tree,
    required this.tex,
    required this.source,
    required this.display,
    this.style,
  });

  final SyntaxTree tree;

  final String tex;
  final String source;
  final bool display;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => Semantics(
    label: tex,
    child: ExcludeSemantics(
      child: _FitMath(
        minScale: _minInlineScale,
        child: Math(
          ast: tree,
          mathStyle: display ? MathStyle.display : MathStyle.text,
          textStyle: style,
          onErrorFallback: (_) => Text(source, style: style),
        ),
      ),
    ),
  );
}

class MessageMathView extends StatefulWidget {
  const MessageMathView({
    super.key,
    required this.tex,
    required this.source,
    this.style,
  });

  final String tex;

  final String source;
  final TextStyle? style;

  @override
  State<MessageMathView> createState() => _MessageMathViewState();
}

class _MessageMathViewState extends State<MessageMathView> {
  SyntaxTree? _tree;

  @override
  void initState() {
    super.initState();
    _tree = _parseTex(widget.tex);
  }

  @override
  void didUpdateWidget(MessageMathView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.tex != widget.tex) _tree = _parseTex(widget.tex);
  }

  @override
  Widget build(BuildContext context) {
    final fallback = Text(widget.source, style: widget.style);
    final tree = _tree;
    if (tree == null) return fallback;
    return Semantics(
      label: widget.tex,
      child: ExcludeSemantics(
        child: _FitMath(
          child: Math(
            ast: tree,
            textStyle: widget.style,
            onErrorFallback: (_) => fallback,
          ),
        ),
      ),
    );
  }
}

class MessageMathBlockView extends StatelessWidget {
  const MessageMathBlockView({
    super.key,
    required this.tex,
    required this.source,
    this.style,
  });

  final String tex;

  final String source;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) {
    final math = MessageMathView(tex: tex, source: source, style: style);
    return LayoutBuilder(
      builder: (context, constraints) {
        if (!constraints.maxWidth.isFinite) return math;
        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: ConstrainedBox(
            constraints: BoxConstraints(minWidth: constraints.maxWidth),
            child: Center(child: math),
          ),
        );
      },
    );
  }
}

class _FitMath extends SingleChildRenderObjectWidget {
  const _FitMath({required super.child, this.minScale = 0});

  final double minScale;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderFitMath(minScale);

  @override
  void updateRenderObject(BuildContext context, _RenderFitMath renderObject) {
    renderObject.minScale = minScale;
  }
}

class _RenderFitMath extends RenderProxyBox {
  _RenderFitMath(this._minScale);

  double _minScale;
  set minScale(double value) {
    if (value == _minScale) return;
    _minScale = value;
    markNeedsLayout();
  }

  double _scale = 1;

  bool _pans = false;
  double _panOffset = 0;

  late final HorizontalDragGestureRecognizer _drag =
      HorizontalDragGestureRecognizer()..onUpdate = _onDrag;

  (double, bool) _fit(BoxConstraints constraints, Size natural) {
    if (!constraints.hasBoundedWidth || natural.width <= constraints.maxWidth) {
      return (1, false);
    }
    final scale = constraints.maxWidth / natural.width;
    return scale < _minScale ? (_minScale, true) : (scale, false);
  }

  Size _sizeFor(BoxConstraints constraints, Size natural) {
    final (scale, _) = _fit(constraints, natural);
    return constraints.constrain(natural * scale);
  }

  double get _maxPan {
    final child = this.child;
    if (child == null) return 0;
    final overflow = child.size.width * _scale - size.width;
    return overflow > 0 ? overflow : 0;
  }

  void _onDrag(DragUpdateDetails details) {
    final next = (_panOffset - details.delta.dx).clamp(0.0, _maxPan);
    if (next == _panOffset) return;
    _panOffset = next;
    markNeedsPaint();
  }

  @override
  void performLayout() {
    final child = this.child;
    if (child == null) {
      size = constraints.smallest;
      return;
    }
    child.layout(const BoxConstraints(), parentUsesSize: true);
    final (scale, pans) = _fit(constraints, child.size);
    _scale = scale;
    _pans = pans;
    size = _sizeFor(constraints, child.size);
    _panOffset = _pans ? _panOffset.clamp(0.0, _maxPan) : 0;
  }

  @override
  Size computeDryLayout(covariant BoxConstraints constraints) {
    final child = this.child;
    if (child == null) return constraints.smallest;
    return _sizeFor(constraints, child.getDryLayout(const BoxConstraints()));
  }

  @override
  double? computeDistanceToActualBaseline(TextBaseline baseline) {
    final distance = child?.getDistanceToActualBaseline(baseline);
    return distance == null ? null : distance * _scale;
  }

  @override
  double? computeDryBaseline(
    BoxConstraints constraints,
    TextBaseline baseline,
  ) => getDryLayout(constraints).height;

  Matrix4 get _transform =>
      Matrix4.translationValues(-_panOffset, 0, 0)
        ..scaleByDouble(_scale, _scale, 1, 1);

  @override
  void paint(PaintingContext context, Offset offset) {
    final child = this.child;
    if (child == null) return;
    if (_scale == 1) {
      layer = null;
      context.paintChild(child, offset);
      return;
    }
    void paintScaled(PaintingContext context, Offset offset) {
      context.pushTransform(
        needsCompositing,
        offset,
        _transform,
        (context, offset) => context.paintChild(child, offset),
      );
    }

    if (!_pans) {
      layer = null;
      paintScaled(context, offset);
      return;
    }
    layer = context.pushClipRect(
      needsCompositing,
      offset,
      Offset.zero & size,
      paintScaled,
      oldLayer: switch (layer) {
        final ClipRectLayer previous => previous,
        _ => null,
      },
    );
  }

  @override
  bool hitTestSelf(Offset position) => _pans;

  @override
  void handleEvent(PointerEvent event, BoxHitTestEntry entry) {
    if (_pans && event is PointerDownEvent) _drag.addPointer(event);
  }

  @override
  bool hitTestChildren(BoxHitTestResult result, {required Offset position}) {
    final child = this.child;
    if (child == null || !size.contains(position)) return false;
    return result.addWithPaintTransform(
      transform: _transform,
      position: position,
      hitTest: (result, position) => child.hitTest(result, position: position),
    );
  }

  @override
  void applyPaintTransform(RenderBox child, Matrix4 transform) {
    transform.multiply(_transform);
  }

  @override
  void dispose() {
    _drag.dispose();
    super.dispose();
  }
}

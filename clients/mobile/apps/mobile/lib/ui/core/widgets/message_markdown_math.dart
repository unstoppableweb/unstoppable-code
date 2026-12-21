/// TeX math for the transcript Markdown renderer.
///
/// Follows the delimiters desktop and web render with KaTeX
/// (`packages/ui-shared/src/components/markdown-math.ts`): `$…$`, `\(…\)`,
/// `$$…$$` and `\[…\]`, plus fenced `math`, `latex` and `tex` blocks.
/// Single-dollar math uses the same rules that keep prices as text: the
/// opening `$` is not followed by a space, and the closing `$` is not
/// preceded by a space or followed by a digit.
library;

import 'package:flutter/material.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_math_fork/flutter_math.dart';
import 'package:flutter_math_fork/tex.dart';

const Set<String> messageMathFenceLanguages = {'math', 'latex', 'tex'};

/// Longer expressions stay as written, like desktop's
/// `MAX_MATH_EXPRESSION_LENGTH`.
const int _maxMathLength = 20000;

/// A display block that hasn't closed within this many lines stays text, so
/// each unclosed `$$` costs a bounded scan on every streaming update.
const int _maxMathBlockLines = 200;

/// Desktop's `MAX_MATH_EXPRESSIONS_PER_DOCUMENT`: past it, math in the
/// message stays as written.
const int _maxMathExpressions = 1000;

/// How many more expressions one message may render as math.
final class MessageMathBudget {
  int _remaining = _maxMathExpressions;

  /// Spends one expression; false once the message has used them all.
  bool take() {
    if (_remaining == 0) return false;
    _remaining--;
    return true;
  }
}

/// Inline math. Group 1 is `$$…$$`, group 2 is `\(…\)` and group 3 is
/// `$…$`. Each body is bounded and excludes its own delimiter, so a long
/// line of unmatched delimiters scans linearly. The 2,000-character bound is
/// tighter than the 20,000 a display block allows because it is applied at
/// every candidate position of a line; longer inline math stays as written.
final RegExp _inlineMathPattern = RegExp(
  r'(?<!\\)\$\$([^$\n]{1,2000}?)\$\$'
  r'|(?<!\\)\\\(([^\n]{1,2000}?)\\\)'
  r'|(?<![\\$])\$(?![\s$])([^$\n]{0,2000}?[^\s$\\])\$(?![$0-9])',
);

// Bare links are never searched for math, as on desktop, so a `$` in a URL's
// query stays part of the URL.
// A URL ends at whitespace or `)`, so the `)` closing a link target (and
// math right after it) isn't taken into the URL.
final RegExp _bareUrlPattern = RegExp(r'(?:https?://|www\.)[^\s)]+');

// Marks one masked expression; the private-use characters never appear in
// agent output, and text that contains them is not masked at all.
const String _maskStart = '\uE000';
const String _maskEnd = '\uE001';
final RegExp _maskPattern = RegExp('$_maskStart(\\d+)$_maskEnd');

/// One inline expression found in text.
typedef MessageMathSource = ({String source, String tex, bool display});

/// Text with its inline math swapped for placeholders, so link and emphasis
/// parsing can wrap an expression without splitting it, the way desktop's
/// `prepareMarkdownMath` protects math before parsing Markdown.
final class MaskedMessageMath {
  MaskedMessageMath._(this.text, this._expressions);

  /// [text] with each expression replaced by a placeholder.
  final String text;
  final List<MessageMathSource> _expressions;

  bool get isEmpty => _expressions.isEmpty;

  /// [masked] with every placeholder turned back into its source.
  String restore(String masked) => masked.replaceAllMapped(
    _maskPattern,
    (match) => _expressions[int.parse(match.group(1)!)].source,
  );

  /// [masked] split, in order, into text runs and expressions; a piece with
  /// a `math` source is an expression.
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

/// Masks the inline math in [text], spending one [budget] unit per
/// expression.
MaskedMessageMath maskMessageMath(String text, MessageMathBudget budget) {
  final empty = MaskedMessageMath._(text, const []);
  // Text that already holds a placeholder character renders its math as
  // written rather than risk restoring the wrong text; agents never emit them.
  if (text.contains(_maskStart) || text.contains(_maskEnd)) return empty;
  final expressions = <MessageMathSource>[];
  final masked = StringBuffer();
  var cursor = 0;
  // Only the text between bare URLs is searched, so a URL can neither hold
  // math nor swallow math that follows it.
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

/// Display math on its own lines: an opening line that is just `$$` or `\[`
/// through a line ending in the closing delimiter, or one line holding the
/// whole `$$…$$` or `\[…\]`. Returns the TeX and the index of the line after
/// the closing delimiter, or null when it isn't such a block: an unclosed
/// block (a streaming message keeps it as text until it closes), text after
/// the closing delimiter (that line is inline math), or prose that merely
/// starts with `$$`.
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
  // Like flutter_math's own `Math.tex`, any parser error means "show the
  // source": malformed TeX can raise more than ParseException.
  try {
    return SyntaxTree(
      greenRoot: TexParser(tex, const TexParserSettings()).parse(),
    );
  } on Object {
    return null;
  }
}

/// Inline TeX parsed once, or null when it doesn't parse.
SyntaxTree? parseInlineMath(String tex) => _parseTex(tex);

/// An inline formula scales down to fit the line only this far; one still
/// too wide stays at this scale and pans sideways under a drag instead of
/// becoming unreadable.
const double _minInlineScale = 0.6;

/// An inline expression from [parseInlineMath]. One wider than the line
/// scales down to fit, since flutter_math can't wrap it, and pans sideways
/// past [_minInlineScale]. [source] shows if the expression fails to build.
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

  /// The expression's TeX, read by screen readers.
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

/// Renders one display expression, or [source] as written when it doesn't
/// parse. The expression is parsed once per [tex], not on every rebuild of
/// a streaming message.
class MessageMathView extends StatefulWidget {
  const MessageMathView({
    super.key,
    required this.tex,
    required this.source,
    this.style,
  });

  final String tex;

  /// Shown when [tex] can't be rendered.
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

/// A display equation, centered like desktop's KaTeX blocks. One wider than
/// the column scrolls sideways in place instead of being clipped.
class MessageMathBlockView extends StatelessWidget {
  const MessageMathBlockView({
    super.key,
    required this.tex,
    required this.source,
    this.style,
  });

  final String tex;

  /// The block as written, shown when [tex] doesn't render.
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

/// Lays an expression out once at its natural width and fits it to the
/// space it gets, since flutter_math's line renderer overflows rather than
/// wrapping. A wider expression scales down, baseline and all, to
/// [minScale]; past that it keeps [minScale], is clipped to the line, and
/// pans sideways under a horizontal drag. Everything is decided in one
/// layout from the laid-out size, so nothing switches modes between frames.
///
/// It also answers dry baseline queries, which that renderer can't. Text
/// measures inline math that way when an ancestor sizes it without laying it
/// out, such as the table grid finding its column widths; the measurement
/// treats the bottom of the expression as its baseline, and real layout
/// still uses the true baseline.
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

  /// Whether the expression is wider than the line even at [_minScale].
  bool _pans = false;
  double _panOffset = 0;

  late final HorizontalDragGestureRecognizer _drag =
      HorizontalDragGestureRecognizer()..onUpdate = _onDrag;

  /// The scale for [natural] in [constraints], and whether it pans.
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

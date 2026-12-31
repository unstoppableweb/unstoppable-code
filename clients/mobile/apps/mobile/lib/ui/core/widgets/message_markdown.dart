library;

import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_math_fork/tex.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/external_links.dart';
import 'package:mobile/ui/core/widgets/message_markdown_image.dart';
import 'package:mobile/ui/core/widgets/message_markdown_list.dart';
import 'package:mobile/ui/core/widgets/message_markdown_math.dart';
import 'package:mobile/ui/core/widgets/transcript_file_links.dart';

export 'message_markdown_image.dart'
    show MessageImageResolver, MessageImageTap, MessageImageFailure;

class MessageSpan {
  const MessageSpan(
    this.text, {
    this.bold = false,
    this.italic = false,
    this.code = false,
    this.linkHref,
  });

  final String text;
  final bool bold;
  final bool italic;
  final bool code;

  final String? linkHref;

  bool get linkNavigable {
    final href = linkHref;
    if (href == null) return false;
    final uri = Uri.tryParse(href.trim());
    if (uri == null) return false;
    return switch (uri.scheme.toLowerCase()) {
      'http' || 'https' => uri.host.isNotEmpty,
      'mailto' => uri.path.isNotEmpty,
      _ => false,
    };
  }
}

final class MessageImage extends MessageSpan {
  const MessageImage(super.text, {required this.source, this.title});

  final String source;
  final String? title;
}

final class MessageMath extends MessageSpan {
  const MessageMath(
    super.text, {
    required this.tex,
    required this.display,
    super.linkHref,
  });

  final String tex;

  final bool display;
}

sealed class MessageBlock {
  const MessageBlock();
}

final class MessageParagraph extends MessageBlock {
  const MessageParagraph(this.spans);
  final List<MessageSpan> spans;
}

final class MessageHeading extends MessageBlock {
  const MessageHeading(this.level, this.spans);
  final int level;
  final List<MessageSpan> spans;
}

final class MessageCodeBlock extends MessageBlock {
  const MessageCodeBlock(this.code, {this.language});
  final String code;
  final String? language;
}

final class MessageMathBlock extends MessageBlock {
  const MessageMathBlock(this.tex, {required this.source});
  final String tex;

  final String source;
}

final class MessageListItem extends MessageBlock {
  const MessageListItem(this.spans, {required this.marker, this.depth = 0});

  final String? marker;

  final int depth;
  final List<MessageSpan> spans;
}

final class MessageQuote extends MessageBlock {
  const MessageQuote(this.spans);
  final List<MessageSpan> spans;
}

final class MessageTable extends MessageBlock {
  const MessageTable({
    required this.header,
    required this.alignments,
    required this.rows,
  });

  final List<List<MessageSpan>> header;

  final List<TextAlign> alignments;
  final List<List<List<MessageSpan>>> rows;
}

final RegExp _headingPattern = RegExp(r'^(#{1,6})\s+(.*)$');
final RegExp _quotePattern = RegExp(r'^>\s?(.*)$');
final RegExp _fencePattern = RegExp(r'^([ \t]*)(`{3,})');
final RegExp _fenceLanguage = RegExp(r'^[A-Za-z0-9_+-]*$');
final RegExp _tableDelimiterCell = RegExp(r'^:?-+:?$');
const int _maxTableColumns = 32;
const int _maxTableCells = 512;

List<String>? _splitTableCells(String line) {
  var text = line.trim();
  if (!text.contains('|')) return null;
  if (text.startsWith('|')) text = text.substring(1);
  if (text.endsWith('|') && !text.endsWith(r'\|')) {
    text = text.substring(0, text.length - 1);
  }
  final cells = <String>[];
  final buffer = StringBuffer();
  for (var i = 0; i < text.length; i++) {
    final char = text[i];
    if (char == r'\' && i + 1 < text.length && text[i + 1] == '|') {
      buffer.write('|');
      i++;
      continue;
    }
    if (char == '|') {
      cells.add(buffer.toString().trim());
      buffer.clear();
      continue;
    }
    buffer.write(char);
  }
  cells.add(buffer.toString().trim());
  return cells;
}

TextAlign _tableAlignment(String delimiter) {
  final leading = delimiter.startsWith(':');
  final trailing = delimiter.endsWith(':');
  if (leading && trailing) return TextAlign.center;
  if (trailing) return TextAlign.right;
  return TextAlign.left;
}

final RegExp _codeSpan = RegExp(r'`([^`\n]{1,400})`');
final RegExp _linkOrImageSpan = RegExp(
  r'(!?)\[([^\[\]\n]{0,400})\]\(([^)\s]{1,1000})(?:[ \t]+"([^"\n]{0,400})")?\)',
);
final RegExp _boldSpan = RegExp(r'\*\*([^*\n]{1,400})\*\*');
final RegExp _italicSpan = RegExp(r'\*([^*\s][^*\n]{0,400}?)\*');

final RegExp _autolink = RegExp(
  r'<(https?://[^\s<>]{1,2000})>|(?<![\w/@.])((?:https?://|www\.)[^\s<>]{1,2000})',
  caseSensitive: false,
);

const _autolinkTrailing = '?!.,:;*_~\'"';

final RegExp _autolinkTarget = RegExp(
  r'^(?:https?://|www\.).',
  caseSensitive: false,
);

List<MessageBlock> parseMessageMarkdown(String text) {
  final blocks = <MessageBlock>[];
  final mathBudget = MessageMathBudget();
  List<MessageSpan> spans(String text) =>
      parseMessageSpans(text, mathBudget: mathBudget);
  final paragraph = <String>[];
  final lists = MessageListNesting();
  ({int depth, String? marker})? item;
  final itemLines = <String>[];
  var afterBlank = false;

  void flushParagraph() {
    if (item case final open?) {
      blocks.add(
        MessageListItem(
          spans(itemLines.join('\n')),
          marker: open.marker,
          depth: open.depth,
        ),
      );
      item = null;
      itemLines.clear();
    }
    if (paragraph.isEmpty) return;
    blocks.add(MessageParagraph(spans(paragraph.join('\n'))));
    paragraph.clear();
  }

  void endLists() {
    flushParagraph();
    lists.reset();
  }

  void placeBlock(String opener) {
    flushParagraph();
    if (!lists.holds(opener)) lists.reset();
    afterBlank = lists.isOpen;
  }

  final lines = text.split('\n');
  var index = 0;
  while (index < lines.length) {
    final line = lines[index];
    final fence = _fencePattern.firstMatch(line);
    final language = fence == null ? '' : line.substring(fence.end).trim();
    if (fence != null && _fenceLanguage.hasMatch(language)) {
      final fenceStart = index;
      placeBlock(line);
      final indent = fence.group(1)!.length;
      final fenceLength = fence.group(2)!.length;
      final closingFence = RegExp(
        r'^[ \t]*`{'
        '$fenceLength'
        r',}\s*$',
      );
      final code = <String>[];
      index++;
      while (index < lines.length && !closingFence.hasMatch(lines[index])) {
        final codeLine = lines[index];
        final strip = math.min(
          indent,
          codeLine.length - codeLine.trimLeft().length,
        );
        code.add(codeLine.substring(strip));
        index++;
      }
      index++;
      final body = code.join('\n');
      final lowered = language.toLowerCase();
      if (messageMathFenceLanguages.contains(lowered) &&
          body.trim().isNotEmpty &&
          mathBudget.take()) {
        blocks.add(
          MessageMathBlock(
            body.trim(),
            source: lines
                .sublist(fenceStart, math.min(index, lines.length))
                .join('\n'),
          ),
        );
      } else {
        blocks.add(
          MessageCodeBlock(body, language: language.isEmpty ? null : language),
        );
      }
      continue;
    }
    if (line.trim().isEmpty) {
      flushParagraph();
      afterBlank = true;
      index++;
      continue;
    }
    if (parseMessageMathBlock(lines, index) case (final tex, final next)?
        when mathBudget.take()) {
      placeBlock(line);
      blocks.add(
        MessageMathBlock(tex, source: lines.sublist(index, next).join('\n')),
      );
      index = next;
      continue;
    }
    if (_headingPattern.firstMatch(line) case final match?) {
      endLists();
      blocks.add(
        MessageHeading(
          match.group(1)?.length ?? 1,
          spans(match.group(2) ?? ''),
        ),
      );
      index++;
      continue;
    }
    if (_quotePattern.firstMatch(line) case final match?) {
      endLists();
      blocks.add(MessageQuote(spans(match.group(1) ?? '')));
      index++;
      continue;
    }
    if (messageListLinePattern.firstMatch(line) case final match?
        when (paragraph.isEmpty && item == null) ||
            messageListLineCanInterrupt(match) ||
            !lists.startsNewList(match)) {
      flushParagraph();
      final position = lists.add(match);
      item = (depth: position.depth, marker: position.marker);
      itemLines.add(match.group(4)!);
      afterBlank = false;
      index++;
      continue;
    }
    final headerCells = _splitTableCells(line);
    if (headerCells != null && index + 1 < lines.length) {
      final delimiter = _splitTableCells(lines[index + 1]);
      if (delimiter != null &&
          delimiter.length == headerCells.length &&
          delimiter.every(_tableDelimiterCell.hasMatch)) {
        if (headerCells.length > _maxTableColumns) {
          if (lists.isOpen) endLists();
          paragraph.add(line);
          index++;
          continue;
        }
        endLists();
        final width = headerCells.length;
        List<List<MessageSpan>> normalize(List<String> cells) => [
          for (var i = 0; i < width; i++)
            i < cells.length ? spans(cells[i]) : const <MessageSpan>[],
        ];
        final rows = <List<List<MessageSpan>>>[];
        var cellCount = width;
        index += 2;
        while (index < lines.length) {
          final cells = _splitTableCells(lines[index]);
          if (cells == null) break;
          if (cellCount + width > _maxTableCells) break;
          rows.add(normalize(cells));
          cellCount += width;
          index++;
        }
        blocks.add(
          MessageTable(
            header: normalize(headerCells),
            alignments: delimiter.map(_tableAlignment).toList(),
            rows: rows,
          ),
        );
        continue;
      }
    }
    if (item != null) {
      itemLines.add(line.trim());
      index++;
      continue;
    }
    if (afterBlank && lists.isOpen) {
      if (lists.continuationDepth(line) case final depth?) {
        flushParagraph();
        item = (depth: depth, marker: null);
        itemLines.add(line.trim());
        afterBlank = false;
        index++;
        continue;
      }
    }
    if (lists.isOpen) endLists();
    afterBlank = false;
    paragraph.add(line);
    index++;
  }
  flushParagraph();
  return blocks;
}

List<MessageSpan> parseMessageSpans(
  String text, {
  MessageMathBudget? mathBudget,
}) {
  final budget = mathBudget ?? MessageMathBudget();
  return _splitBy(
    _codeSpan,
    text,
    (match) => [MessageSpan(match.group(1) ?? '', code: true)],
    (plain) {
      final masked = maskMessageMath(plain, budget);
      if (masked.isEmpty) return _parseTextSpans(plain);
      return [
        for (final span in _parseTextSpans(masked.text))
          ..._restoreMath(span, masked),
      ];
    },
  );
}

List<MessageSpan> _restoreMath(MessageSpan span, MaskedMessageMath masked) {
  if (span is MessageImage) {
    return [
      MessageImage(
        masked.restore(span.text),
        source: masked.restore(span.source),
        title: span.title == null ? null : masked.restore(span.title!),
      ),
    ];
  }
  final href = span.linkHref == null ? null : masked.restore(span.linkHref!);
  return [
    for (final piece in masked.split(span.text))
      if (piece.math case final math?)
        MessageMath(
          math.source,
          tex: math.tex,
          display: math.display,
          linkHref: href,
        )
      else
        MessageSpan(
          piece.text,
          bold: span.bold,
          italic: span.italic,
          linkHref: href,
        ),
  ];
}

List<MessageSpan> _parseTextSpans(String plain) {
  return _splitBy(
    _linkOrImageSpan,
    plain,
    (match) => [
      if (match.group(1) == '!')
        MessageImage(
          match.group(2) ?? '',
          source: match.group(3)!,
          title: match.group(4),
        )
      else if (match.group(2)!.isNotEmpty)
        MessageSpan(match.group(2)!, linkHref: match.group(3))
      else
        MessageSpan(match.group(0)!),
    ],
    (rest) {
      return _splitBy(
        _boldSpan,
        rest,
        (match) => _autolinked(match.group(1) ?? '', bold: true),
        (rest2) {
          return _splitBy(
            _italicSpan,
            rest2,
            (match) => _autolinked(match.group(1) ?? '', italic: true),
            _autolinked,
          );
        },
      );
    },
  );
}

List<MessageSpan> _autolinked(
  String text, {
  bool bold = false,
  bool italic = false,
}) {
  if (text.isEmpty) return const [];
  final spans = <MessageSpan>[];
  var cursor = 0;
  void plain(int end) {
    if (end > cursor) {
      spans.add(
        MessageSpan(text.substring(cursor, end), bold: bold, italic: italic),
      );
    }
  }

  for (final match in _autolink.allMatches(text)) {
    final bracketed = match.group(1);
    final url = bracketed ?? _trimAutolink(match.group(2)!);
    if (!_autolinkTarget.hasMatch(url)) {
      continue;
    }
    plain(match.start);
    final href = url.toLowerCase().startsWith('www.') ? 'https://$url' : url;
    spans.add(MessageSpan(url, bold: bold, italic: italic, linkHref: href));
    cursor = bracketed == null ? match.start + url.length : match.end;
  }
  plain(text.length);
  return spans;
}

String _trimAutolink(String url) {
  var end = url.length;
  while (end > 0) {
    final last = url[end - 1];
    if (_autolinkTrailing.contains(last)) {
      end--;
      continue;
    }
    final open = switch (last) {
      ')' => '(',
      ']' => '[',
      _ => null,
    };
    if (open == null) break;
    final head = url.substring(0, end);
    final opened = open.allMatches(head).length;
    final closed = last.allMatches(head).length;
    if (closed <= opened) break;
    end--;
  }
  return url.substring(0, end);
}

List<MessageSpan> _splitBy(
  RegExp pattern,
  String text,
  List<MessageSpan> Function(RegExpMatch match) onMatch,
  List<MessageSpan> Function(String plain) onPlain,
) {
  final spans = <MessageSpan>[];
  var cursor = 0;
  for (final match in pattern.allMatches(text)) {
    if (match.start > cursor) {
      spans.addAll(onPlain(text.substring(cursor, match.start)));
    }
    spans.addAll(onMatch(match));
    cursor = match.end;
  }
  if (cursor < text.length) spans.addAll(onPlain(text.substring(cursor)));
  return spans;
}

bool messageIsPlainText(List<MessageBlock> blocks) =>
    blocks.length == 1 &&
    blocks.single is MessageParagraph &&
    (blocks.single as MessageParagraph).spans.length == 1 &&
    (blocks.single as MessageParagraph).spans.single is! MessageImage &&
    (blocks.single as MessageParagraph).spans.single is! MessageMath &&
    !(blocks.single as MessageParagraph).spans.single.bold &&
    !(blocks.single as MessageParagraph).spans.single.italic &&
    !(blocks.single as MessageParagraph).spans.single.code &&
    (blocks.single as MessageParagraph).spans.single.linkHref == null;

class MessageMarkdown extends StatefulWidget {
  const MessageMarkdown({
    super.key,
    required this.text,
    this.style,
    this.selectable = false,
    this.imageResolver,
    this.onImageTap,
    this.onLink,
  }) : block = null;

  const MessageMarkdown.block(
    MessageBlock this.block, {
    super.key,
    this.style,
    this.selectable = false,
    this.imageResolver,
    this.onImageTap,
    this.onLink,
  }) : text = '';

  static double gapAbove(MessageBlock block) =>
      block is MessageHeading ? _MessageMarkdownState._sectionGap : 8;

  final String text;
  final MessageBlock? block;

  final TextStyle? style;

  final bool selectable;

  final MessageImageResolver? imageResolver;
  final MessageImageTap? onImageTap;
  final ValueChanged<String>? onLink;

  @override
  State<MessageMarkdown> createState() => _MessageMarkdownState();
}

class _MessageMarkdownState extends State<MessageMarkdown> {
  static const double _sectionGap = 16;

  static const double _listMarkerWidth = 22;
  static const double _listMarkerGap = 6;

  static const double _listIndent = _listMarkerWidth + _listMarkerGap;

  static const int _maxListIndentDepth = 6;

  late List<MessageBlock> _blocks;

  final Map<MessageSpan, TapGestureRecognizer> _recognizers = Map.identity();

  Map<String, SyntaxTree?> _inlineMath = {};

  bool _fileLinks = false;

  TranscriptFileCheck? _codeFiles;
  bool _parsed = false;

  int _parse = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final scope = TranscriptFileLinks.maybeOf(context);
    final fileLinks = scope?.open != null;
    final codeFiles = fileLinks ? scope?.files : null;
    if (_parsed &&
        fileLinks == _fileLinks &&
        identical(codeFiles, _codeFiles)) {
      return;
    }
    _fileLinks = fileLinks;
    if (!identical(codeFiles, _codeFiles)) {
      _codeFiles?.removeListener(_recheckCode);
      codeFiles?.addListener(_recheckCode);
      _codeFiles = codeFiles;
    }
    _parsed = true;
    _reparse();
  }

  void _recheckCode() {
    if (!mounted) return;
    final linked = _recognizers.length;
    for (final block in _blocks) {
      for (final span in _spansOf(block)) {
        if (span.code &&
            !_recognizers.containsKey(span) &&
            isInlineCodeFilePath(span.text)) {
          _linkCodeOnceFound(span, _parse);
        }
      }
    }
    if (_recognizers.length != linked) setState(() {});
  }

  @override
  void didUpdateWidget(MessageMarkdown oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text != widget.text ||
        !identical(oldWidget.block, widget.block)) {
      _reparse();
    }
  }

  void _reparse() {
    final parse = ++_parse;
    _blocks = switch (widget.block) {
      final block? => [block],
      null => parseMessageMarkdown(widget.text),
    };
    for (final recognizer in _recognizers.values) {
      recognizer.dispose();
    }
    _recognizers.clear();
    final previousMath = _inlineMath;
    _inlineMath = {};
    for (final block in _blocks) {
      for (final span in _spansOf(block)) {
        if (span is MessageMath) {
          _inlineMath[span.tex] = previousMath.containsKey(span.tex)
              ? previousMath[span.tex]
              : parseInlineMath(span.tex);
        }
        if (span.linkHref case final href? when span.linkNavigable) {
          _recognizers[span] = TapGestureRecognizer()
            ..onTap = () => _openLink(href);
        } else if (span.linkHref case final href?
            when _fileLinks &&
                span is! MessageMath &&
                isFileLinkCandidate(href)) {
          _recognizers[span] = TapGestureRecognizer()
            ..onTap = () => _openFileLink(href);
        } else if (span.code && isInlineCodeFilePath(span.text)) {
          _linkCodeOnceFound(span, parse);
        }
      }
    }
  }

  void _linkCodeOnceFound(MessageSpan span, int parse) {
    final files = _codeFiles;
    if (files == null) return;
    void link() => _recognizers.putIfAbsent(
      span,
      () => TapGestureRecognizer()..onTap = () => _openFileLink(span.text),
    );
    switch (files.known(span.text)) {
      case true:
        link();
      case false:
        break;
      case null:
        files.check(span.text).then((found) {
          if (!found || !mounted || parse != _parse) return;
          setState(link);
        }).ignore();
    }
  }

  static List<MessageSpan> _spansOf(MessageBlock block) => switch (block) {
    MessageParagraph(:final spans) => spans,
    MessageHeading(:final spans) => spans,
    MessageListItem(:final spans) => spans,
    MessageQuote(:final spans) => spans,
    MessageTable(:final header, :final rows) => [
      for (final cell in header) ...cell,
      for (final row in rows)
        for (final cell in row) ...cell,
    ],
    MessageCodeBlock() || MessageMathBlock() => const [],
  };

  @override
  void dispose() {
    _codeFiles?.removeListener(_recheckCode);
    for (final recognizer in _recognizers.values) {
      recognizer.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = AppColors.of(context);
    final base = widget.style ?? theme.textTheme.bodyMedium;
    if (widget.block == null &&
        (widget.text.isEmpty || messageIsPlainText(_blocks))) {
      if (widget.selectable) {
        return SelectableText(
          widget.text,
          style: base,
          scrollPhysics: const NeverScrollableScrollPhysics(),
        );
      }
      return Text(widget.text, style: base);
    }

    final children = <Widget>[];
    for (var i = 0; i < _blocks.length; i++) {
      if (i > 0) {
        children.add(SizedBox(height: MessageMarkdown.gapAbove(_blocks[i])));
      }
      children.add(_blockWidget(theme, colors, base, _blocks[i]));
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: children,
    );
  }

  Widget _blockWidget(
    ThemeData theme,
    AppColors colors,
    TextStyle? base,
    MessageBlock block,
  ) {
    switch (block) {
      case MessageParagraph(:final spans):
        return _richText(theme, colors, base, spans);
      case MessageHeading(:final level, :final spans):
        final (scale, weight) = switch (level) {
          1 => (1.25, AppTypography.heavy),
          2 => (1.125, AppTypography.heavy),
          _ => (1.0, AppTypography.strong),
        };
        return Semantics(
          header: true,
          child: _richText(
            theme,
            colors,
            base?.copyWith(
              fontSize: (base.fontSize ?? 14) * scale,
              height: 1.3,
              letterSpacing: level <= 2 ? -0.2 : null,
              fontWeight: weight.fontWeight,
              fontVariations: weight.fontVariations,
            ),
            spans,
          ),
        );
      case MessageMathBlock(:final tex, :final source):
        return Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: MessageMathBlockView(tex: tex, source: source, style: base),
        );
      case MessageCodeBlock(:final code, :final language):
        final style = base?.copyWith(
          fontFamily: AppTypography.monoFamily,
          fontSize: AppTypography.code.fontSize,
          height: AppTypography.code.height,
          fontWeight: AppTypography.regularWeight,
          fontVariations: AppTypography.regularVariations,
          color: colors.foreground.withValues(alpha: 0.85),
        );
        return Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          decoration: BoxDecoration(
            color: colors.surfaceRaised,
            border: Border.all(color: colors.border),
            borderRadius: BorderRadius.circular(AppRadii.lg),
          ),
          child: _codeBlockBody(colors, code, style, language),
        );
      case MessageListItem(:final marker, :final depth, :final spans):
        return Padding(
          padding: EdgeInsets.only(
            left: math.min(depth, _maxListIndentDepth) * _listIndent,
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: _listMarkerWidth,
                child: marker == null
                    ? null
                    : OverflowBox(
                        maxWidth: double.infinity,
                        fit: OverflowBoxFit.deferToChild,
                        alignment: Alignment.topRight,
                        child: Text(
                          marker,
                          maxLines: 1,
                          style: base?.copyWith(
                            color: colors.foregroundSecondary,
                          ),
                        ),
                      ),
              ),
              const SizedBox(width: _listMarkerGap),
              Expanded(child: _richText(theme, colors, base, spans)),
            ],
          ),
        );
      case MessageQuote(:final spans):
        return Container(
          padding: const EdgeInsets.only(left: 10),
          decoration: BoxDecoration(
            border: Border(
              left: BorderSide(
                color: theme.colorScheme.outlineVariant,
                width: 3,
              ),
            ),
          ),
          child: _richText(
            theme,
            colors,
            base?.copyWith(color: theme.colorScheme.onSurfaceVariant),
            spans,
          ),
        );
      case MessageTable():
        return _table(theme, colors, base, block);
    }
  }

  Widget _codeBlockBody(
    AppColors colors,
    String code,
    TextStyle? style,
    String? language,
  ) {
    final text = widget.selectable
        ? SelectableText(
            code,
            style: style,
            scrollPhysics: const NeverScrollableScrollPhysics(),
          )
        : Text(code, style: style);
    if (language?.toLowerCase() != 'mermaid') return text;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          'Mermaid diagram',
          style: AppTypography.compactLabel.copyWith(
            color: colors.foregroundSecondary,
          ),
        ),
        const SizedBox(height: 8),
        text,
      ],
    );
  }

  Widget _table(
    ThemeData theme,
    AppColors colors,
    TextStyle? base,
    MessageTable table,
  ) {
    final headerStyle = base?.copyWith(
      fontWeight: AppTypography.emphasisWeight,
      fontVariations: AppTypography.emphasisVariations,
    );
    Widget cell(List<MessageSpan> spans, TextStyle? style, int column) =>
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
          child: _richText(
            theme,
            colors,
            style,
            spans,
            textAlign: table.alignments[column],
            selectable: false,
            imageWrapper: (child) =>
                MessageMarkdownImageThumbnail(child: child),
          ),
        );
    final cells = [
      for (var i = 0; i < table.header.length; i++)
        cell(table.header[i], headerStyle, i),
      for (final row in table.rows)
        for (var i = 0; i < row.length; i++) cell(row[i], base, i),
    ];
    return LayoutBuilder(
      builder: (context, constraints) {
        final grid = MessageTableGrid(
          columns: table.header.length,
          availableWidth: constraints.maxWidth,
          dividerColor: colors.border,
          children: cells,
        );
        if (!constraints.maxWidth.isFinite) return grid;
        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: grid,
        );
      },
    );
  }

  Widget _richText(
    ThemeData theme,
    AppColors colors,
    TextStyle? base,
    List<MessageSpan> spans, {
    TextAlign? textAlign,
    bool? selectable,
    Widget Function(Widget)? imageWrapper,
  }) {
    if (spans.length == 1 &&
        spans.single is MessageImage &&
        widget.imageResolver != null) {
      return _imageWidget(spans.single as MessageImage, base, imageWrapper);
    }
    final textSpan = TextSpan(
      children: [
        for (final span in spans)
          _inline(theme, colors, base, span, imageWrapper: imageWrapper),
      ],
    );
    if (spans.any(
      (span) =>
          span is MessageMath ||
          (span is MessageImage && widget.imageResolver != null),
    )) {
      final text = Text.rich(textSpan, style: base, textAlign: textAlign);
      return (selectable ?? widget.selectable)
          ? SelectionArea(child: text)
          : text;
    }
    if (selectable ?? widget.selectable) {
      return SelectableText.rich(
        textSpan,
        style: base,
        textAlign: textAlign,
        scrollPhysics: const NeverScrollableScrollPhysics(),
      );
    }
    return Text.rich(textSpan, style: base, textAlign: textAlign);
  }

  InlineSpan _inline(
    ThemeData theme,
    AppColors colors,
    TextStyle? base,
    MessageSpan span, {
    Widget Function(Widget)? imageWrapper,
  }) {
    if (span is MessageMath) {
      final href = span.linkNavigable ? span.linkHref : null;
      final accent = colors['fg-accent'];
      final style = href == null ? base : base?.copyWith(color: accent);
      final tree = _inlineMath[span.tex];
      if (tree == null) {
        final recognizer = _recognizers[span];
        return TextSpan(
          text: span.text,
          recognizer: recognizer,
          style: recognizer == null
              ? style
              : style?.copyWith(
                  decoration: TextDecoration.underline,
                  decorationColor: accent,
                ),
        );
      }
      return WidgetSpan(
        alignment: PlaceholderAlignment.baseline,
        baseline: TextBaseline.alphabetic,
        child: _linkedMath(
          href,
          accent,
          MessageInlineMath(
            tree: tree,
            tex: span.tex,
            source: span.text,
            display: span.display,
            style: style,
          ),
        ),
      );
    }
    if (span is MessageImage) {
      if (widget.imageResolver == null) {
        return TextSpan(text: span.text.isEmpty ? 'Image' : span.text);
      }
      return WidgetSpan(child: _imageWidget(span, base, imageWrapper));
    }
    if (span.code) {
      final recognizer = _recognizers[span];
      return TextSpan(
        text: span.text,
        recognizer: recognizer,
        style: base?.copyWith(
          fontFamily: AppTypography.monoFamily,
          fontSize: (base.fontSize ?? 14) - 1,
          color: colors['fg-accent'],
          decoration: recognizer == null ? null : TextDecoration.underline,
          decorationColor: colors['fg-accent'],
        ),
      );
    }
    if (span.linkHref != null) {
      final recognizer = _recognizers[span];
      if (recognizer != null) {
        return TextSpan(
          text: span.text,
          recognizer: recognizer,
          style: base?.copyWith(
            color: colors['fg-accent'],
            decoration: TextDecoration.underline,
            decorationColor: colors['fg-accent'],
          ),
        );
      }
      return TextSpan(
        text: span.text,
        style: base?.copyWith(
          decoration: TextDecoration.underline,
          decorationStyle: TextDecorationStyle.dotted,
        ),
      );
    }
    return TextSpan(
      text: span.text,
      style: base?.copyWith(
        fontWeight: span.bold ? AppTypography.emphasisWeight : null,
        fontVariations: span.bold ? AppTypography.emphasisVariations : null,
        fontStyle: span.italic ? FontStyle.italic : null,
      ),
    );
  }

  Widget _linkedMath(String? href, Color accent, Widget math) {
    if (href == null) return math;
    return Semantics(
      link: true,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: () => _openLink(href),
        child: DecoratedBox(
          decoration: BoxDecoration(
            border: Border(bottom: BorderSide(color: accent)),
          ),
          child: math,
        ),
      ),
    );
  }

  Widget _imageWidget(
    MessageImage image,
    TextStyle? style,
    Widget Function(Widget)? imageWrapper,
  ) {
    final child = MessageMarkdownImage(
      source: image.source,
      alt: image.text,
      resolver: widget.imageResolver!,
      onTap: widget.onImageTap,
      style: style,
    );
    return imageWrapper?.call(child) ?? child;
  }

  void _openFileLink(String href) => context
      .getInheritedWidgetOfExactType<TranscriptFileLinks>()
      ?.open
      ?.call(href);

  void _openLink(String href) {
    if (widget.onLink case final onLink?) return onLink(href);
    final artifacts = ArtifactsScope.maybeRead(context);
    final artifact = artifacts?.linkedArtifact(href);
    if (artifacts != null && artifact != null) {
      return artifacts.openArtifact(context, artifact);
    }
    openExternalUrl(href).ignore();
  }
}

class MessageTableGrid extends MultiChildRenderObjectWidget {
  const MessageTableGrid({
    super.key,
    required this.columns,
    required this.availableWidth,
    required this.dividerColor,
    required super.children,
  });

  final int columns;

  final double availableWidth;

  final Color dividerColor;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      RenderMessageTableGrid(
        columns: columns,
        availableWidth: availableWidth,
        dividerColor: dividerColor,
      );

  @override
  void updateRenderObject(
    BuildContext context,
    RenderMessageTableGrid renderObject,
  ) {
    renderObject
      ..columns = columns
      ..availableWidth = availableWidth
      ..dividerColor = dividerColor;
  }
}

class _TableCellParentData extends ContainerBoxParentData<RenderBox> {}

class RenderMessageTableGrid extends RenderBox
    with
        ContainerRenderObjectMixin<RenderBox, _TableCellParentData>,
        RenderBoxContainerDefaultsMixin<RenderBox, _TableCellParentData> {
  RenderMessageTableGrid({
    required int columns,
    required double availableWidth,
    required Color dividerColor,
  }) : this._(columns, availableWidth, dividerColor);

  RenderMessageTableGrid._(
    this._columns,
    this._availableWidth,
    this._dividerColor,
  );

  int _columns;
  set columns(int value) {
    if (value == _columns) return;
    _columns = value;
    markNeedsLayout();
  }

  double _availableWidth;
  set availableWidth(double value) {
    if (value == _availableWidth) return;
    _availableWidth = value;
    markNeedsLayout();
  }

  Color _dividerColor;
  set dividerColor(Color value) {
    if (value == _dividerColor) return;
    _dividerColor = value;
    markNeedsPaint();
  }

  List<double> _rowBottoms = const [];

  @override
  void setupParentData(RenderBox child) {
    if (child.parentData is! _TableCellParentData) {
      child.parentData = _TableCellParentData();
    }
  }

  (List<double>, List<double>) _measureColumns(List<RenderBox> cells) {
    final minWidths = List<double>.filled(_columns, 0);
    final maxWidths = List<double>.filled(_columns, 0);
    for (var i = 0; i < cells.length; i++) {
      final column = i % _columns;
      minWidths[column] = math.max(
        minWidths[column],
        cells[i].getMinIntrinsicWidth(double.infinity),
      );
      maxWidths[column] = math.max(
        maxWidths[column],
        cells[i].getMaxIntrinsicWidth(double.infinity),
      );
    }
    return (minWidths, maxWidths);
  }

  static double _sum(List<double> values) =>
      values.fold(0.0, (total, value) => total + value);

  List<double> _columnWidths(List<RenderBox> cells) {
    final (minWidths, maxWidths) = _measureColumns(cells);
    final minTotal = _sum(minWidths);
    final maxTotal = _sum(maxWidths);
    final target = _availableWidth.isFinite ? _availableWidth : maxTotal;
    if (maxTotal <= target) {
      final extra = target - maxTotal;
      return [
        for (var c = 0; c < _columns; c++)
          maxWidths[c] +
              (maxTotal > 0
                  ? extra * maxWidths[c] / maxTotal
                  : extra / _columns),
      ];
    }
    if (minTotal >= target) {
      return [
        for (var c = 0; c < _columns; c++)
          math.max(minWidths[c], math.min(maxWidths[c], target)),
      ];
    }
    final ratio = (target - minTotal) / (maxTotal - minTotal);
    return [
      for (var c = 0; c < _columns; c++)
        minWidths[c] + (maxWidths[c] - minWidths[c]) * ratio,
    ];
  }

  @override
  double computeMinIntrinsicWidth(double height) =>
      _sum(_measureColumns(getChildrenAsList()).$1);

  @override
  double computeMaxIntrinsicWidth(double height) =>
      _sum(_measureColumns(getChildrenAsList()).$2);

  @override
  double computeMinIntrinsicHeight(double width) =>
      computeMaxIntrinsicHeight(width);

  @override
  double computeMaxIntrinsicHeight(double width) {
    final cells = getChildrenAsList();
    final widths = _columnWidths(cells);
    var height = 0.0;
    for (var start = 0; start < cells.length; start += _columns) {
      var rowHeight = 0.0;
      for (var c = 0; c < _columns && start + c < cells.length; c++) {
        rowHeight = math.max(
          rowHeight,
          cells[start + c].getMaxIntrinsicHeight(widths[c]),
        );
      }
      height += rowHeight;
    }
    return height;
  }

  @override
  Size computeDryLayout(covariant BoxConstraints constraints) {
    final cells = getChildrenAsList();
    final widths = _columnWidths(cells);
    var height = 0.0;
    for (var start = 0; start < cells.length; start += _columns) {
      var rowHeight = 0.0;
      for (var c = 0; c < _columns && start + c < cells.length; c++) {
        rowHeight = math.max(
          rowHeight,
          cells[start + c]
              .getDryLayout(BoxConstraints.tightFor(width: widths[c]))
              .height,
        );
      }
      height += rowHeight;
    }
    return constraints.constrain(Size(_sum(widths), height));
  }

  @override
  void performLayout() {
    final cells = getChildrenAsList();
    final widths = _columnWidths(cells);
    final rowBottoms = <double>[];
    var top = 0.0;
    for (var start = 0; start < cells.length; start += _columns) {
      var rowHeight = 0.0;
      var left = 0.0;
      for (var c = 0; c < _columns && start + c < cells.length; c++) {
        final cell = cells[start + c];
        cell.layout(
          BoxConstraints.tightFor(width: widths[c]),
          parentUsesSize: true,
        );
        (cell.parentData as _TableCellParentData).offset = Offset(left, top);
        rowHeight = math.max(rowHeight, cell.size.height);
        left += widths[c];
      }
      top += rowHeight;
      rowBottoms.add(top);
    }
    _rowBottoms = rowBottoms;
    size = constraints.constrain(Size(_sum(widths), top));
  }

  @override
  bool hitTestChildren(BoxHitTestResult result, {required Offset position}) =>
      defaultHitTestChildren(result, position: position);

  @override
  void paint(PaintingContext context, Offset offset) {
    defaultPaint(context, offset);
    if (_rowBottoms.length < 2) return;
    final paint = Paint()
      ..color = _dividerColor
      ..strokeWidth = 1;
    for (final bottom in _rowBottoms.take(_rowBottoms.length - 1)) {
      final y = offset.dy + bottom - 0.5;
      context.canvas.drawLine(
        Offset(offset.dx, y),
        Offset(offset.dx + size.width, y),
        paint,
      );
    }
  }
}

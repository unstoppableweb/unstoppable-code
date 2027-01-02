import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/data/models/chat_content.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/chat/content/chat_content_scope.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

class ChatOutputText extends StatefulWidget {
  const ChatOutputText({
    super.key,
    required this.text,
    required this.style,
    this.full,
  });

  final String text;
  final TextStyle style;
  final ChatOutputRef? full;

  @override
  State<ChatOutputText> createState() => _ChatOutputTextState();
}

class _ChatOutputTextState extends State<ChatOutputText> {
  static const int _collapsedMaxLines = 16;

  bool _showAll = false;
  final _pages = <String>[];
  String _carry = '';
  bool _midLine = false;
  int? _nextOffset = 0;
  ChatContentProblem? _problem;
  Object? _reading;

  @override
  void didUpdateWidget(ChatOutputText oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text == widget.text && oldWidget.full == widget.full) return;
    _showAll = false;
    _pages.clear();
    _carry = '';
    _midLine = false;
    _nextOffset = 0;
    _problem = null;
    _reading = null;
  }

  bool get _overflows =>
      widget.text.length > 1200 ||
      '\n'.allMatches(widget.text).length + 1 > _collapsedMaxLines;

  Future<void> _read(ChatContentSource source, ChatOutputRef full) async {
    final offset = _nextOffset;
    if (_reading != null || offset == null) return;
    final reading = _reading = Object();
    setState(() => _problem = null);
    ChatOutputPage? page;
    ChatContentProblem? problem;
    try {
      page = await source.output(full, offset: offset);
    } on ChatContentException catch (error) {
      problem = error.problem;
    }
    if (!mounted || _reading != reading) return;
    setState(() {
      _reading = null;
      _problem = problem;
      if (page != null) _add(page);
    });
  }

  void _add(ChatOutputPage page) {
    final text = (_midLine ? _pages.removeLast() : _carry) + page.text;
    final end = page.nextOffset == null ? -1 : text.lastIndexOf('\n');
    _pages.add(end < 0 ? text : text.substring(0, end));
    _carry = end < 0 ? '' : text.substring(end + 1);
    _midLine = end < 0;
    _nextOffset = page.nextOffset;
  }

  @override
  Widget build(BuildContext context) {
    final source = ChatContentScope.maybeOf(context);
    final full = source == null ? null : widget.full;
    final more = full == null ? _overflows && !_showAll : _nextOffset != null;
    final problem = _problem;
    final colors = AppColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (_pages.isEmpty)
          SizedBox(
            width: double.infinity,
            child: Text(
              widget.text,
              maxLines: more && !_showAll ? _collapsedMaxLines : null,
              overflow: more && !_showAll ? TextOverflow.ellipsis : null,
              style: widget.style,
            ),
          ),
        for (final page in [..._pages, if (_carry.isNotEmpty) _carry])
          SizedBox(
            width: double.infinity,
            child: Text(page, style: widget.style),
          ),
        if (problem != null)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(
              chatContentProblemText(problem, 'output'),
              key: const ValueKey('chat-output-problem'),
              style: AppTypography.bodySmall.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
          ),
        if (_reading != null)
          _status(context, 'Loading…')
        else if (more)
          Semantics(
            button: true,
            child: InkWell(
              onTap: () {
                setState(() => _showAll = true);
                if (source != null && full != null) {
                  unawaited(_read(source, full));
                }
              },
              child: _status(
                context,
                problem == null ? 'Show more' : 'Try again',
                color: Theme.of(context).colorScheme.primary,
                key: const ValueKey('tool-call-show-more'),
              ),
            ),
          ),
      ],
    );
  }

  Widget _status(BuildContext context, String text, {Color? color, Key? key}) =>
      ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 44),
        child: Align(
          alignment: Alignment.centerLeft,
          child: Text(
            text,
            key: key,
            style: Theme.of(context).textTheme.labelSmall?.copyWith(
              color: color ?? AppColors.of(context).foregroundMuted,
              fontWeight: AppTypography.emphasisWeight,
              fontVariations: AppTypography.emphasisVariations,
            ),
          ),
        ),
      );
}

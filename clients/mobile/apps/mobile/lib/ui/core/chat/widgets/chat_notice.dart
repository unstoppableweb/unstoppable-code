import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/chat/view_models/chat_notice_copy.dart';
import 'package:mobile/ui/core/chat/widgets/step_chevron.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/message_markdown.dart';

class ChatNotice extends StatelessWidget {
  const ChatNotice({super.key, required this.part});

  final ChatPart part;

  @override
  Widget build(BuildContext context) {
    final data = part.data ?? const {};
    String time(int epochMs) =>
        MaterialLocalizations.of(context).formatTimeOfDay(
          TimeOfDay.fromDateTime(DateTime.fromMillisecondsSinceEpoch(epochMs)),
          alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
        );
    if (data['type'] == 'live_share_comment') {
      return _SharedComment(data: data, time: time);
    }
    final copy = chatNoticeCopy(data, time: time);
    if (copy == null) return const SizedBox.shrink();
    return copy.attention
        ? _Attention(copy: copy)
        : _Line(copy: copy, markdown: data['type'] == 'compaction_info');
  }
}

class _Line extends StatefulWidget {
  const _Line({required this.copy, required this.markdown});

  final ChatNoticeCopy copy;
  final bool markdown;

  @override
  State<_Line> createState() => _LineState();
}

class _LineState extends State<_Line> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final copy = widget.copy;
    final ink = AppColors.of(context).foregroundSecondary;
    final style = AppTypography.bodySmall.copyWith(color: ink);
    final line = Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: CanopyIcon(glyph: copy.glyph, size: 14, tint: ink),
          ),
          const SizedBox(width: 6),
          Flexible(child: Text(copy.title, style: style)),
          if (copy.folded) ...[
            const SizedBox(width: 4),
            StepChevron(open: _open),
          ],
        ],
      ),
    );
    if (!copy.folded) return line;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Semantics(
          button: true,
          expanded: _open,
          child: InkWell(
            key: const ValueKey('chat-notice-toggle'),
            borderRadius: BorderRadius.circular(AppRadii.sm),
            onTap: () {
              unawaited(AppHaptic.selection.play());
              setState(() => _open = !_open);
            },
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 44),
              child: Align(alignment: Alignment.centerLeft, child: line),
            ),
          ),
        ),
        if (_open)
          Padding(
            padding: const EdgeInsets.only(left: 20, bottom: 4),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              spacing: 4,
              children: [
                for (final detail in copy.details)
                  widget.markdown
                      ? MessageMarkdown(
                          text: detail,
                          style: style,
                          selectable: true,
                        )
                      : SelectableText(detail, style: style),
              ],
            ),
          ),
      ],
    );
  }
}

class _Attention extends StatelessWidget {
  const _Attention({required this.copy});

  final ChatNoticeCopy copy;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final small = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
    );
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: colors['bg-attention-muted'],
          borderRadius: BorderRadius.circular(AppRadii.lg),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: CanopyIcon(
                  glyph: copy.glyph,
                  size: 16,
                  tint: colors['fg-attention'],
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  spacing: 4,
                  children: [
                    Text(
                      copy.title,
                      style: AppTypography.compactLabel.copyWith(
                        color: colors.foreground,
                      ),
                    ),
                    if (copy.message case final message?)
                      Text(message, style: small),
                    if (copy.code case final code?)
                      SelectableText(
                        code,
                        style: AppTypography.code.copyWith(
                          color: colors.foreground,
                        ),
                      ),
                    for (final detail in copy.details)
                      Text(detail, style: small),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SharedComment extends StatelessWidget {
  const _SharedComment({required this.data, required this.time});

  final Map<String, dynamic> data;
  final ChatNoticeTime time;

  String? _words(String key) => switch (data[key]) {
    final String value when value.trim().isNotEmpty => value.trim(),
    _ => null,
  };

  @override
  Widget build(BuildContext context) {
    final body = _words('body');
    if (body == null) return const SizedBox.shrink();
    final mine = data['own'] == true || data['byOwner'] == true;
    final colors = AppColors.of(context);
    final small = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
    );
    final at = data['timestamp'];
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        spacing: 2,
        children: [
          Text.rich(
            TextSpan(
              children: [
                TextSpan(
                  text: mine ? 'You' : _words('authorName') ?? 'Someone',
                  style: AppTypography.compactLabel.copyWith(
                    color: colors.foreground,
                  ),
                ),
                if (at is num) TextSpan(text: ' · ${time(at.toInt())}'),
                if (!mine && data['authorRemoved'] == true)
                  const TextSpan(text: ' · No longer has access'),
              ],
            ),
            style: small,
          ),
          if (_words('replyExcerpt') case final excerpt?)
            Text(
              'Replying to: $excerpt',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: small,
            ),
          SelectableText(
            body,
            style: AppTypography.bodyLarge.copyWith(color: colors.foreground),
          ),
        ],
      ),
    );
  }
}

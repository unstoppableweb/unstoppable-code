import 'package:flutter/material.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/data/models/turn_timer.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/message_markdown.dart';
import 'package:mobile/ui/core/chat/view_models/transcript_projection.dart';
import 'package:mobile/ui/core/chat/view_models/turn_grouping.dart';
import 'package:mobile/ui/core/chat/view_models/response_action_target.dart';
import 'package:mobile/ui/core/chat/visuals/chat_visual_row.dart';
import 'package:mobile/ui/core/chat/widgets/response_actions.dart';
import 'package:mobile/ui/core/chat/widgets/attachment_thumbnail_scope.dart';
import 'package:mobile/ui/core/chat/content/chat_image.dart';
import 'package:mobile/ui/core/chat/widgets/chat_notice.dart';
import 'package:mobile/ui/core/chat/widgets/chat_silent_turn_note.dart';
import 'package:mobile/ui/core/chat/widgets/chat_voice_turn.dart';
import 'package:mobile/ui/core/chat/widgets/delivery_footer.dart';
import 'package:mobile/ui/core/chat/widgets/transcript_inset.dart';
import 'package:mobile/ui/core/chat/widgets/retained_message_attribution.dart';
import 'package:mobile/ui/core/chat/widgets/step_chevron.dart';
import 'package:mobile/ui/core/chat/widgets/step_run_row.dart';
import 'package:mobile/ui/core/chat/widgets/tool_call_row.dart';
import 'package:mobile/ui/core/chat/widgets/user_message_bubble.dart';
import 'package:mobile/ui/core/chat/widgets/watcher_message_bubble.dart';
import 'package:mobile/ui/core/chat/widgets/working_indicator.dart';

class ChatTranscriptRow extends StatelessWidget {
  const ChatTranscriptRow({
    super.key,
    required this.row,
    this.onToggle,
    this.onResend,
    this.onDiscard,
    this.onFork,
    this.forkEnabled = false,
  });

  final TranscriptRow row;
  final ValueChanged<String>? onToggle;
  final ValueChanged<String>? onResend;
  final ValueChanged<String>? onDiscard;
  final ForkResponse? onFork;
  final bool forkEnabled;

  @override
  Widget build(BuildContext context) => switch (row) {
    TranscriptResponseActionsRow(:final message, :final target) => Padding(
      padding: const EdgeInsets.symmetric(horizontal: TranscriptInset.text),
      child: ResponseActions(
        text: message.text,
        target: target,
        occurredAt: message.occurredAt,
        forkEnabled: forkEnabled,
        onFork: onFork,
      ),
    ),
    TranscriptMessageRow(
      :final message,
      :final toolResults,
      :final streamingSpinner,
      :final parts,
      :final words,
    ) =>
      _MessageBubble(
        key: ValueKey('message-content-${message.messageId}'),
        message: message,
        toolResults: toolResults,
        streamingSpinner: streamingSpinner,
        showParts: parts,
        showWords: words,
        onResend: onResend,
        onDiscard: onDiscard,
      ),
    TranscriptStepsRow(
      :final turnKey,
      :final counts,
      :final expanded,
      :final timer,
    ) =>
      _TurnWorkHeader(
        turnKey: turnKey,
        counts: counts,
        expanded: expanded,
        timer: timer,
        onTap: () => onToggle?.call(turnKey),
      ),
    TranscriptRunRow(
      :final runKey,
      :final steps,
      :final shownFrom,
      :final expanded,
      :final toolResults,
    ) =>
      StepRunRow(
        steps: steps,
        shownFrom: shownFrom,
        expanded: expanded,
        toolResults: toolResults,
        onToggle: () => onToggle?.call(runKey),
      ),
    TranscriptTimerRow(:final timer) => _TurnStatusRow(timer: timer),
    TranscriptTurnFooterRow() => const SizedBox.shrink(),
    TranscriptVisualRow(:final visual) => ChatVisualRow(visual: visual),
  };
}

class _TurnWorkHeader extends StatelessWidget {
  const _TurnWorkHeader({
    required this.turnKey,
    required this.counts,
    required this.expanded,
    required this.timer,
    required this.onTap,
  });

  final String turnKey;
  final List<TurnStepCount> counts;
  final bool expanded;
  final TurnTimer? timer;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final label = turnWorkLabel(timer);
    final opens = counts.isNotEmpty;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        TranscriptInset.text,
        8,
        TranscriptInset.text,
        4,
      ),
      child: Semantics(
        button: opens,
        expanded: opens ? expanded : null,
        label: opens ? 'Agent steps: ${describeTurnStepCounts(counts)}' : label,
        value: opens ? label : null,
        child: Container(
          decoration: BoxDecoration(
            border: Border(bottom: BorderSide(color: colors.border)),
          ),
          padding: const EdgeInsets.only(bottom: 4),
          child: InkWell(
            key: ValueKey('turn-steps-$turnKey'),
            onTap: opens ? onTap : null,
            borderRadius: BorderRadius.circular(AppRadii.sm),
            child: ExcludeSemantics(
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(
                  children: [
                    Flexible(
                      child: Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.bodySmall.copyWith(
                          color: colors.foregroundSecondary,
                        ),
                      ),
                    ),
                    if (opens) ...[
                      const SizedBox(width: 4),
                      StepChevron(open: expanded),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _TurnStatusRow extends StatelessWidget {
  const _TurnStatusRow({required this.timer});

  final TurnTimer? timer;

  @override
  Widget build(BuildContext context) {
    final style = AppTypography.bodySmall;
    final waiting = timer?.isPaused ?? false;
    return Padding(
      key: const ValueKey('remote-chat-working-indicator'),
      padding: const EdgeInsets.symmetric(
        horizontal: TranscriptInset.text,
        vertical: 4,
      ),
      child: Align(
        alignment: Alignment.centerLeft,
        child: waiting
            ? SizedBox(
                height: WorkingIndicator.height,
                child: Align(
                  alignment: AlignmentDirectional.centerStart,
                  child: Text(
                    'Waiting for you',
                    style: style.copyWith(
                      color: AppColors.of(context)['fg-attention'],
                    ),
                  ),
                ),
              )
            : const WorkingIndicator(),
      ),
    );
  }
}

class _MessageBubble extends StatelessWidget {
  const _MessageBubble({
    super.key,
    required this.message,
    this.toolResults = const {},
    this.streamingSpinner = true,
    this.showParts = true,
    this.showWords = true,
    this.onResend,
    this.onDiscard,
  });

  static const double _textInset = TranscriptInset.text;

  final ChatMessage message;

  final Map<String, ToolCallResult> toolResults;

  final bool streamingSpinner;

  final bool showParts;

  final bool showWords;

  final ValueChanged<String>? onResend;

  final ValueChanged<String>? onDiscard;

  @override
  Widget build(BuildContext context) {
    if (voiceTurnOf(message) case final turn?) {
      return Padding(
        padding: EdgeInsets.only(top: turn.agent ? 4 : 12, bottom: 4),
        child: ChatVoiceTurn(messageId: message.messageId, turn: turn),
      );
    }
    final colors = AppColors.of(context);
    final status = StatusColors.of(context);
    final isUser = message.role == ChatRole.user;
    final failed =
        message.status == ChatMessageStatus.failed ||
        message.status == ChatMessageStatus.cancelled;

    final partRows = _partRows();
    final text = showWords ? message.text.trim() : '';
    final silent = showWords ? silentTurnOf(message) : null;
    final spinner = message.isStreaming && streamingSpinner;
    final showContent =
        text.isNotEmpty ||
        silent != null ||
        message.attachments.isNotEmpty ||
        message.delivery != null ||
        failed ||
        (spinner && partRows.isEmpty);

    final content = !showContent
        ? null
        : Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              RetainedMessageAttribution(message: message),
              if (silent != null) ChatSilentTurnNote(input: silent),
              if (text.isNotEmpty)
                MessageMarkdown(
                  text: text,
                  style: AppTypography.bodyLarge.copyWith(
                    color: colors.foreground,
                  ),
                  selectable: true,
                ),
              if (message.attachments.isNotEmpty) ...[
                if (text.isNotEmpty) const SizedBox(height: 6),
                Wrap(
                  spacing: 4,
                  runSpacing: 4,
                  children: [
                    for (final attachment in message.attachments)
                      _MessageAttachmentChip(
                        key: ValueKey(
                          'message-attachment-${attachment.attachmentId}',
                        ),
                        attachment: attachment,
                      ),
                  ],
                ),
              ],
              if (spinner) ...[
                if (text.isNotEmpty) const SizedBox(height: 6),
                const WorkingIndicator(),
              ],
              if (message.delivery case final delivery?) ...[
                const SizedBox(height: 4),
                DeliveryFooter(
                  key: ValueKey('message-delivery-${message.messageId}'),
                  messageId: message.messageId,
                  delivery: delivery,
                  note: message.deliveryNote,
                  onResend: onResend,
                  onDiscard: onDiscard,
                ),
              ] else if (failed) ...[
                const SizedBox(height: 4),
                Text(
                  message.status == ChatMessageStatus.cancelled
                      ? 'Cancelled'
                      : 'Failed',
                  style: AppTypography.bodySmall.copyWith(color: status.failed),
                ),
              ],
            ],
          );

    final Widget? body;
    if (message.watcherFired case final watcherFired? when isUser) {
      body = WatcherMessageBubble(
        messageId: message.messageId,
        watcherFired: watcherFired,
        child: content,
      );
    } else if (content == null) {
      body = null;
    } else if (isUser) {
      body = UserMessageBubble(
        key: ValueKey('user-bubble-${message.messageId}'),
        child: content,
      );
    } else {
      body = Padding(
        padding: const EdgeInsets.symmetric(horizontal: _textInset),
        child: content,
      );
    }
    final notices = _exhibits('notice', (part) => ChatNotice(part: part));
    final images = _exhibits('image', (part) => ChatImage(part: part));
    if (body == null && partRows.isEmpty && notices.isEmpty && images.isEmpty) {
      return const SizedBox.shrink();
    }

    return Padding(
      padding: EdgeInsets.only(top: isUser ? 12 : 4, bottom: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final rows in [partRows, notices])
            if (rows.isNotEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: _textInset),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: rows,
                ),
              ),
          if (body != null)
            Padding(
              padding: EdgeInsets.only(top: partRows.isEmpty ? 0 : 4),
              child: body,
            ),
          if (images.isNotEmpty)
            Align(
              alignment: isUser
                  ? AlignmentDirectional.centerEnd
                  : AlignmentDirectional.centerStart,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: _textInset),
                child: Column(
                  crossAxisAlignment: isUser
                      ? CrossAxisAlignment.end
                      : CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: images,
                ),
              ),
            ),
        ],
      ),
    );
  }

  List<Widget> _exhibits(String kind, Widget Function(ChatPart part) build) => [
    if (showWords)
      for (final (index, part) in message.parts.indexed)
        if (part.kind == kind)
          KeyedSubtree(
            key: ValueKey('$kind-${message.messageId}-$index'),
            child: build(part),
          ),
  ];

  List<Widget> _partRows() {
    if (!showParts) return const [];
    const renderedKinds = {'tool_use', 'thinking', 'agent'};
    return [
      for (var index = 0; index < message.parts.length; index++)
        if (renderedKinds.contains(message.parts[index].kind))
          stepPartRow(message, index, toolResults),
    ];
  }
}

class _MessageAttachmentChip extends StatelessWidget {
  const _MessageAttachmentChip({super.key, required this.attachment});

  static const double _thumbnailSize = 32;

  final ChatMessageAttachment attachment;

  bool get _isImage => attachment.mediaType.startsWith('image/');

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final thumbnail = _isImage
        ? AttachmentThumbnailScope.maybeOf(
            context,
          )?.thumbnailFor(attachment.attachmentId)
        : null;
    final glyph = CanopyIcon(
      glyph: _isImage ? CanopyGlyph.images1 : CanopyGlyph.pageAttachment,
      size: 14,
      tint: colors.foregroundSecondary,
    );
    return Container(
      padding: EdgeInsets.fromLTRB(thumbnail == null ? 8 : 4, 4, 8, 4),
      decoration: BoxDecoration(
        color: colors.surface,
        border: Border.all(color: colors.border),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (thumbnail == null)
            glyph
          else
            ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: Image.memory(
                thumbnail,
                width: _thumbnailSize,
                height: _thumbnailSize,
                fit: BoxFit.cover,
                gaplessPlayback: true,
                errorBuilder: (context, error, stackTrace) => SizedBox.square(
                  dimension: _thumbnailSize,
                  child: Center(child: glyph),
                ),
              ),
            ),
          const SizedBox(width: 4),
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 200),
            child: Text(
              attachment.filename,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: AppTypography.bodySmall.copyWith(color: colors.foreground),
            ),
          ),
        ],
      ),
    );
  }
}

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/overlay-action/canopy_overlay_action.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/data/models/chat_tab_item.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/chat/widgets/pending_question_indicator.dart';

class ChatTabsFab extends StatelessWidget {
  const ChatTabsFab({
    super.key,
    required this.hasUnread,
    required this.needsAnswer,
    required this.onPressed,
  });

  final bool hasUnread;

  final bool needsAnswer;

  final VoidCallback onPressed;

  CanopyOverlayActionBadge? _badge(StatusColors status) {
    if (needsAnswer) {
      return CanopyOverlayActionBadge(
        color: status.warning,
        label: PendingQuestionIndicator.message,
        dotKey: const ValueKey('chat-tabs-question'),
      );
    }
    if (hasUnread) {
      return CanopyOverlayActionBadge(
        color: status.unread,
        label: 'Unread',
        dotKey: const ValueKey('chat-tabs-unread'),
      );
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    return CanopyOverlayAction(
      key: const ValueKey('chat-tabs-fab'),
      glyph: CanopyGlyph.listBullets,
      label: 'Chats',
      onPressed: onPressed,
      badge: _badge(StatusColors.of(context)),
    );
  }
}

@immutable
class ChatTabsLiveState {
  const ChatTabsLiveState({
    this.working = const {},
    this.unread = const {},
    this.needsAnswer = const {},
  });

  final Set<String> working;

  final Set<String> unread;

  final Set<String> needsAnswer;
}

Future<void> showChatTabsSheet(
  BuildContext context, {
  required List<ChatTabItem> summaries,
  required String? selectedChatId,
  required ValueChanged<String> onSelect,
  required VoidCallback? onNewChat,
  required Listenable chatState,
  required ChatTabsLiveState Function() resolveLiveState,
  ValueChanged<String>? onClose,
  List<ChatFileTabItem> files = const [],
  ValueChanged<String>? onOpenFile,
  Widget? more,
}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: true,
    builder: (sheetContext) => _ChatTabsSheetBody(
      summaries: summaries,
      selectedChatId: selectedChatId,
      chatState: chatState,
      resolveLiveState: resolveLiveState,
      onSelect: onSelect,
      onNewChat: onNewChat,
      onClose: onClose,
      files: onOpenFile == null ? const [] : files,
      onOpenFile: onOpenFile,
      more: more,
    ),
  );
}

class _ChatTabsSheetBody extends StatelessWidget {
  const _ChatTabsSheetBody({
    required this.summaries,
    required this.selectedChatId,
    required this.chatState,
    required this.resolveLiveState,
    required this.onSelect,
    required this.onNewChat,
    required this.onClose,
    required this.files,
    required this.onOpenFile,
    required this.more,
  });

  static const double _trailingSlotWidth = 48;

  static const double _progressSize = 20;

  final List<ChatTabItem> summaries;
  final String? selectedChatId;
  final Listenable chatState;
  final ChatTabsLiveState Function() resolveLiveState;
  final ValueChanged<String> onSelect;
  final VoidCallback? onNewChat;
  final ValueChanged<String>? onClose;
  final List<ChatFileTabItem> files;
  final ValueChanged<String>? onOpenFile;
  final Widget? more;

  Widget? _status(BuildContext context, ChatTabsLiveState live, String chatId) {
    if (live.needsAnswer.contains(chatId)) {
      return PendingQuestionIndicator.dot(
        key: ValueKey('chat-question-$chatId'),
      );
    }
    if (live.working.contains(chatId)) {
      return null;
    }
    if (live.unread.contains(chatId)) {
      return Semantics(
        label: 'Unread',
        child: Container(
          key: ValueKey('chat-unread-$chatId'),
          width: 8,
          height: 8,
          decoration: BoxDecoration(
            color: StatusColors.of(context).unread,
            shape: BoxShape.circle,
          ),
        ),
      );
    }
    return null;
  }

  Widget _filesHeading(BuildContext context) => Padding(
    key: const ValueKey('chat-tabs-files-heading'),
    padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
    child: Semantics(
      header: true,
      child: Text(
        'Files',
        style: AppTypography.sectionHeading.copyWith(
          color: AppColors.of(context).foreground,
        ),
      ),
    ),
  );

  Widget _fileRow(BuildContext context, ChatFileTabItem file) {
    final colors = AppColors.of(context);
    final theme = Theme.of(context);
    final folder = file.displayFolder;
    return ListTile(
      key: ValueKey('chat-file-tab-${file.fileTabId}'),
      titleTextStyle: theme.textTheme.bodyMedium,
      contentPadding: const EdgeInsets.fromLTRB(16, 4, 0, 4),
      minLeadingWidth: 0,
      horizontalTitleGap: 12,
      leading: CanopyIcon(
        glyph: CanopyGlyph.fileText,
        size: 16,
        tint: colors.foregroundSecondary,
      ),
      title: Text(
        file.displayTitle,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      subtitle: folder == null
          ? null
          : Text(
              folder,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall?.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
      onTap: () {
        Navigator.of(context).pop();
        onOpenFile?.call(file.fileTabId);
      },
      trailing: const SizedBox(width: _trailingSlotWidth),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final theme = Theme.of(context);
    final onClose = this.onClose;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
          child: Align(
            alignment: Alignment.centerLeft,
            child: Semantics(
              header: true,
              child: Text(
                'Chats',
                style: AppTypography.sectionHeading.copyWith(
                  color: colors.foreground,
                ),
              ),
            ),
          ),
        ),
        Flexible(
          child: ListenableBuilder(
            listenable: chatState,
            builder: (context, _) {
              final live = resolveLiveState();
              final rows =
                  summaries.length + (files.isEmpty ? 0 : files.length + 1);
              return ListView.builder(
                shrinkWrap: true,
                padding: EdgeInsets.zero,
                itemCount: rows + (more == null ? 0 : 1),
                itemBuilder: (context, index) {
                  if (index == rows) return more;
                  if (index >= summaries.length) {
                    final fileIndex = index - summaries.length - 1;
                    return fileIndex < 0
                        ? _filesHeading(context)
                        : _fileRow(context, files[fileIndex]);
                  }
                  final summary = summaries[index];
                  final chatId = summary.chatId;
                  final Widget? trailingControl = live.working.contains(chatId)
                      ? const ThinkingSpinner(size: _progressSize)
                      : onClose == null
                      ? null
                      : CanopyIconButton(
                          key: ValueKey('chat-tab-close-$chatId'),
                          glyph: CanopyGlyph.crossMedium,
                          size: CanopyIconButtonSize.small,
                          tooltip: 'Close ${summary.displayTitle}',
                          tint: colors.foregroundSecondary,
                          onPressed: () {
                            Navigator.of(context).pop();
                            onClose(chatId);
                          },
                        );
                  return Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: ListTile(
                      key: ValueKey('chat-tab-$chatId'),
                      selected: chatId == selectedChatId,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(AppRadii.lg + 2),
                      ),
                      selectedTileColor: colors['bg-accent-muted'],
                      selectedColor: colors['fg-accent'],
                      titleTextStyle: theme.textTheme.bodyMedium,
                      contentPadding: const EdgeInsets.fromLTRB(8, 8, 0, 8),
                      minVerticalPadding: 8,
                      title: Row(
                        children: [
                          Flexible(
                            child: Text(
                              summary.displayTitle,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (_status(context, live, chatId)
                              case final status?) ...[
                            const SizedBox(width: 8),
                            status,
                          ],
                        ],
                      ),
                      onTap: () {
                        unawaited(AppHaptic.selection.play());
                        Navigator.of(context).pop();
                        onSelect(chatId);
                      },
                      trailing: SizedBox(
                        width: _trailingSlotWidth,
                        child: trailingControl == null
                            ? null
                            : Center(child: trailingControl),
                      ),
                    ),
                  );
                },
              );
            },
          ),
        ),
        Padding(
          padding: EdgeInsets.fromLTRB(
            16,
            12,
            16,
            16 + MediaQuery.paddingOf(context).bottom,
          ),
          child: CanopyButton(
            key: const ValueKey('new-chat-button'),
            glyph: CanopyGlyph.plusSmall,
            label: 'New chat',
            expand: true,
            onPressed: onNewChat == null
                ? null
                : () {
                    Navigator.of(context).pop();
                    onNewChat!();
                  },
          ),
        ),
      ],
    );
  }
}

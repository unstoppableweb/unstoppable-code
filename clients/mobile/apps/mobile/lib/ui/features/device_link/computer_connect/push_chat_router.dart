import 'dart:async';

import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/device_link/chats/recent_chat.dart';
import 'package:mobile/device_link/desktop/saved_computer.dart';
import 'package:mobile/ui/core/navigation/home_chat_open_request.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'account_model.dart';
import 'account_wait.dart';
import 'computer_chat_row.dart';

final class ComputerPushChatRouter implements PushChatRouter {
  ComputerPushChatRouter({
    required this.account,
    required this.rows,
    this.timeout = const Duration(seconds: 8),
    this.createTimer = Timer.new,
  });

  final ComputerAccountModel account;
  final ComputerChatRows rows;

  final Duration timeout;
  final Timer Function(Duration, void Function()) createTimer;

  @override
  Future<HomeRecentChat?> resolve({
    required String computerId,
    required String clientChatId,
    required WorkspaceContext? workspaceContext,
  }) async {
    final expired = Completer<void>();
    final timer = createTimer(timeout, () {
      if (!expired.isCompleted) expired.complete();
    });
    try {
      if (!await untilAccount(account, () => account.ready, expired.future)) {
        return null;
      }
      if (_saved(computerId) == null) return null;
      unawaited(account.select(computerId));
      if (!await untilAccount(
        account,
        () => _ready(computerId),
        expired.future,
      )) {
        return null;
      }
      final found = _find(computerId, clientChatId, workspaceContext);
      if (found != null) return found;
      final controller = account.sessions.sessions[computerId];
      if (controller == null || expired.isCompleted) return null;
      await Future.any<void>([
        controller.overview.refresh().catchError((Object _) {}),
        expired.future,
      ]);
      return _find(computerId, clientChatId, workspaceContext);
    } catch (_) {
      return null;
    } finally {
      timer.cancel();
    }
  }

  SavedComputer? _saved(String computerId) =>
      account.computers.where((c) => c.id == computerId).firstOrNull;

  bool _ready(String computerId) {
    final controller = account.sessions.sessions[computerId];
    return controller != null &&
        controller.chats.online &&
        (controller.overview.hasRecents || !controller.scopePending);
  }

  HomeRecentChat? _find(
    String computerId,
    String chatId,
    WorkspaceContext? workspaceContext,
  ) {
    final controller = account.sessions.sessions[computerId];
    final computer = _saved(computerId);
    if (controller == null || computer == null) return null;
    DeviceRecentChat? chat;
    if (workspaceContext != null) {
      chat = controller.overview
          .recents(workspaceContext)
          .where((chat) => chat.ref.id == chatId)
          .firstOrNull;
    }
    chat ??= switch (controller.overview.catalog
        .where((ref) => ref.id == chatId)
        .firstOrNull) {
      final ref? => DeviceRecentChat(
        ref: ref,
        kind: controller.overview.codeProjectIds.contains(ref.projectId)
            ? DeviceRecentKind.worktree
            : DeviceRecentKind.cowork,
        worktreeName: null,
        activityAt: null,
        attention: DeviceRecentAttention.none,
      ),
      null => null,
    };
    return chat == null ? null : rows.row(computerId, computer.name, chat);
  }
}

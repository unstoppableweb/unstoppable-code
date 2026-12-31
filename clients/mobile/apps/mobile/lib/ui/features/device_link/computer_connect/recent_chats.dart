import 'package:flutter/widgets.dart';
import 'package:mobile/data/models/computer_recent_order.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/device_link/chats/recent_chat.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'account_model.dart';
import 'computer_chat_row.dart';
import 'controller.dart';

final class ComputerRecentChats implements HomeRecentChatsSource {
  ComputerRecentChats(this.account, {required this.order})
    : rows = ComputerChatRows(account);
  final ComputerAccountModel account;
  final ComputerRecentOrder order;

  final ComputerChatRows rows;

  @override
  void addListener(VoidCallback listener) => account.addListener(listener);
  @override
  void removeListener(VoidCallback listener) =>
      account.removeListener(listener);

  @override
  Future<void> refresh() async {
    await Future.wait([
      for (final computer in account.connectedComputers)
        if (account.sessions.sessions[computer.id] case final controller?)
          controller.refresh(),
    ]);
  }

  @override
  HomeRecentChatsSnapshot read(WorkspaceContext context) => _read([
    for (final computer in account.computers)
      if (account.sessions.sessions[computer.id] case final controller?
          when account.connectedComputers.any((c) => c.id == computer.id) ||
              controller.overview.showingSaved)
        (id: computer.id, name: computer.name, controller: controller),
  ], context);

  HomeRecentChatsSnapshot readComputer(
    String computerId,
    WorkspaceContext context,
  ) {
    return _read([
      for (final computer in account.computers)
        if (computer.id == computerId)
          if (account.sessions.sessions[computer.id] case final controller?
              when account.connectedComputers.any((c) => c.id == computer.id) ||
                  controller.overview.showingSaved)
            (id: computer.id, name: computer.name, controller: controller),
    ], context);
  }

  HomeRecentChatsSnapshot _read(
    List<({String id, String name, ComputerConnectController controller})>
    computers,
    WorkspaceContext context,
  ) {
    final connected = {for (final c in account.connectedComputers) c.id};
    final groups = [
      for (final computer in computers)
        computer.controller.overview.recents(context),
    ];
    final flat = [
      for (final (index, computer) in computers.indexed)
        for (final chat in groups[index])
          rows.row(computer.id, computer.name, chat),
    ];
    return (
      chats: flat.isEmpty
          ? const []
          : List.unmodifiable([
              for (final index in order(
                computers: [
                  for (final group in groups)
                    [
                      for (final chat in group)
                        (
                          activityAt: chat.activityAt?.microsecondsSinceEpoch,
                          needsYou:
                              chat.attention ==
                              DeviceRecentAttention.awaitingAnswer,
                        ),
                    ],
                ],
                limit: recentChatsLimit,
              ))
                flat[index],
            ]),
      loading: computers.any(
        (computer) =>
            !computer.controller.overview.hasRecents &&
            (computer.controller.loading || computer.controller.scopePending),
      ),
      connected: computers.any((c) => connected.contains(c.id)),
    );
  }
}

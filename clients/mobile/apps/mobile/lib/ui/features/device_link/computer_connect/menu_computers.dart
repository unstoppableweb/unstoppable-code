import 'package:flutter/foundation.dart';
import 'package:mobile/ui/core/navigation/home_computers.dart';
import 'account_model.dart';
import 'computer_status_dot.dart';

/// The menu's computers over the account: the computers the header's
/// switcher offers, each with its connection.
final class ComputerMenuComputers implements HomeComputersSource {
  ComputerMenuComputers(this.account);
  final ComputerAccountModel account;

  @override
  void addListener(VoidCallback listener) => account.addListener(listener);
  @override
  void removeListener(VoidCallback listener) =>
      account.removeListener(listener);

  @override
  List<HomeComputer> get computers {
    final selectedId = account.sessions.selectedId;
    return [
      for (final computer in account.selectableComputers)
        if (account.switcherRow(computer) case final row)
          (
            id: computer.id,
            name: row.name,
            detail: row.status,
            status: computerLinkStatus(
              phase: account
                  .sessions
                  .sessions[computer.id]
                  ?.chats
                  .connection
                  .phase,
              // The offline grace is the selected computer's.
              offline: computer.id == selectedId && account.offline,
            ),
            selected: computer.id == selectedId,
          ),
    ];
  }

  @override
  Future<void> select(String id) async {
    if (id != account.sessions.selectedId) await account.select(id);
  }
}

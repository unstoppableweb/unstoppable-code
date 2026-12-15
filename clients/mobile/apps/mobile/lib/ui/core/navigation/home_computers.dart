import 'package:flutter/foundation.dart';
import 'package:mobile/ui/core/widgets/computer_status_dot.dart';

/// One saved computer as the menu lists it.
typedef HomeComputer = ({
  String id,
  String name,

  /// What it is doing, such as "Connected · 3 running".
  String detail,
  ComputerLinkStatus status,
  bool selected,
});

/// App composition supplies the menu's computers, so the shell switches
/// Home's computer without reaching a computer connection itself.
abstract interface class HomeComputersSource implements Listenable {
  /// Saved computers in saved order.
  List<HomeComputer> get computers;

  /// Makes [id] the computer Home shows.
  Future<void> select(String id);
}

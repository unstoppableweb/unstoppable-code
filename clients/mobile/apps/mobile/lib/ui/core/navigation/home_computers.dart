import 'package:flutter/foundation.dart';
import 'package:mobile/ui/core/widgets/computer_status_dot.dart';

typedef HomeComputer = ({
  String id,
  String name,

  String detail,
  ComputerLinkStatus status,
  bool selected,
});

abstract interface class HomeComputersSource implements Listenable {
  List<HomeComputer> get computers;

  Future<void> select(String id);
}

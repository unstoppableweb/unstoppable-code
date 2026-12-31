import 'package:flutter/widgets.dart';
import 'package:mobile/core/design-system/entrance/canopy_entrance.dart';

final class HomeEntranceGate {
  bool _open = true;
  bool _closing = false;

  bool get open => _open;

  void closeAfterFrame() {
    if (!_open || _closing) return;
    _closing = true;
    WidgetsBinding.instance.addPostFrameCallback((_) => _open = false);
  }
}

class HomeEntrance extends StatefulWidget {
  const HomeEntrance({
    super.key,
    required this.gate,
    required this.index,
    required this.child,
  });

  final HomeEntranceGate gate;
  final int index;
  final Widget child;

  @override
  State<HomeEntrance> createState() => _HomeEntranceState();
}

class _HomeEntranceState extends State<HomeEntrance> {
  late final bool _enters = widget.gate.open;

  @override
  Widget build(BuildContext context) => _enters
      ? CanopyEntrance(index: widget.index, child: widget.child)
      : widget.child;
}

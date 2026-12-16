import 'package:flutter/widgets.dart';
import 'package:mobile/core/design-system/entrance/canopy_entrance.dart';

/// Opens for the first frame that shows Home's loaded content and closes
/// after it, so only that first appearance animates: never a refresh, a row
/// arriving later, or a row scrolled back into a lazy list.
final class HomeEntranceGate {
  bool _open = true;
  bool _closing = false;

  /// Whether content mounting now should enter.
  bool get open => _open;

  /// Call from a build that shows loaded content. Schedules one close.
  void closeAfterFrame() {
    if (!_open || _closing) return;
    _closing = true;
    WidgetsBinding.instance.addPostFrameCallback((_) => _open = false);
  }
}

/// [CanopyEntrance] for a Home item, decided once when the item mounts:
/// the item keeps its subtree whether or not it entered.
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

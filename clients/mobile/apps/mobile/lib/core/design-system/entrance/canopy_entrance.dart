import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/motion.dart';

/// Fades [child] in and lifts it 8px into place once, when it first mounts,
/// after [index] stagger steps. It never replays on rebuild and draws the
/// child in place immediately under Reduce Motion.
class CanopyEntrance extends StatefulWidget {
  const CanopyEntrance({super.key, required this.child, this.index = 0});

  final Widget child;

  /// Position among siblings entering together; capped so long lists do
  /// not keep the last rows waiting.
  final int index;

  @override
  State<CanopyEntrance> createState() => _CanopyEntranceState();
}

class _CanopyEntranceState extends State<CanopyEntrance>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: AppMotion.emphasized,
  );
  late final CurvedAnimation _curved = CurvedAnimation(
    parent: _controller,
    curve: AppMotion.ease,
  );
  late final Animation<Offset> _offset = Tween(
    begin: const Offset(0, 0.04),
    end: Offset.zero,
  ).animate(_curved);
  Timer? _delay;
  bool _started = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_started) return;
    _started = true;
    if (AppMotion.reduced(context)) {
      _controller.value = 1;
      return;
    }
    final steps = widget.index.clamp(0, 8);
    if (steps == 0) {
      unawaited(_controller.forward());
    } else {
      _delay = Timer(AppMotion.stagger * steps, () {
        if (mounted) unawaited(_controller.forward());
      });
    }
  }

  @override
  void dispose() {
    _delay?.cancel();
    _curved.dispose();
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FadeTransition(
    opacity: _curved,
    child: SlideTransition(position: _offset, child: widget.child),
  );
}

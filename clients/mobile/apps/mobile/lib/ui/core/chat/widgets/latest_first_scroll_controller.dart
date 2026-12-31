import 'package:flutter/widgets.dart';

final class LatestFirstScrollController extends ScrollController {
  LatestFirstScrollController({required this.landedSlack});

  final double landedSlack;

  bool _landOnLatestPending = false;

  void landOnLatestInNextLayout() {
    if (!hasClients) {
      _landOnLatestPending = true;
      return;
    }
    for (final position in positions) {
      if (position is _LatestFirstScrollPosition) {
        position.landOnLatestInNextLayout();
      }
    }
  }

  @override
  ScrollPosition createScrollPosition(
    ScrollPhysics physics,
    ScrollContext context,
    ScrollPosition? oldPosition,
  ) {
    final position = _LatestFirstScrollPosition(
      physics: physics,
      context: context,
      initialPixels: initialScrollOffset,
      keepScrollOffset: keepScrollOffset,
      oldPosition: oldPosition,
      debugLabel: debugLabel,
      landedSlack: landedSlack,
    );
    if (_landOnLatestPending) {
      _landOnLatestPending = false;
      position.landOnLatestInNextLayout();
    }
    return position;
  }
}

final class _LatestFirstScrollPosition extends ScrollPositionWithSingleContext {
  _LatestFirstScrollPosition({
    required super.physics,
    required super.context,
    super.initialPixels,
    super.keepScrollOffset,
    super.oldPosition,
    super.debugLabel,
    required this.landedSlack,
  });

  final double landedSlack;

  static const int _maxCorrections = 4;

  int _correctionsLeft = 0;

  int _restingCorrections = 0;

  void landOnLatestInNextLayout() => _correctionsLeft = _maxCorrections;

  @override
  bool correctForNewDimensions(
    ScrollMetrics oldPosition,
    ScrollMetrics newPosition,
  ) {
    final restingOnNewest =
        _restingCorrections > 0 ||
        ((oldPosition.maxScrollExtent - oldPosition.pixels).abs() <=
                landedSlack &&
            (newPosition.pixels - oldPosition.pixels).abs() <= landedSlack);
    if (!restingOnNewest ||
        activity!.isScrolling ||
        _restingCorrections >= _maxCorrections) {
      return super.correctForNewDimensions(oldPosition, newPosition);
    }
    final newest = newPosition.maxScrollExtent;
    if (newPosition.pixels == newest) return true;
    _restingCorrections += 1;
    correctPixels(newest);
    return false;
  }

  @override
  bool applyContentDimensions(double minScrollExtent, double maxScrollExtent) {
    if (!super.applyContentDimensions(minScrollExtent, maxScrollExtent)) {
      return false;
    }
    _restingCorrections = 0;
    if (_correctionsLeft <= 0) return true;
    if ((pixels - maxScrollExtent).abs() <= landedSlack) {
      _correctionsLeft = 0;
      return true;
    }
    _correctionsLeft -= 1;
    correctBy(maxScrollExtent - pixels);
    return false;
  }
}

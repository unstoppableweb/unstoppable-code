import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/design_tokens.dart';

/// Home's lists with its composer floating over their bottom edge on a
/// fade, so content scrolls under the dock. The dock is measured each layout
/// and [HomeDockInset] tells the lists how much room to leave below their
/// last item. The dock is bounded by the space it has, as the keyboard grows.
class HomeDockLayout extends StatefulWidget {
  const HomeDockLayout({super.key, required this.content, required this.dock});

  final Widget content;
  final Widget dock;

  /// How far the fade reaches above the dock.
  static const double fadeExtent = 24;

  @override
  State<HomeDockLayout> createState() => _HomeDockLayoutState();
}

class _HomeDockLayoutState extends State<HomeDockLayout> {
  double _dockHeight = 0;

  void _measured(double height) {
    if (height == _dockHeight) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && height != _dockHeight) {
        setState(() => _dockHeight = height);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final background = AppColors.of(context).background;
    return LayoutBuilder(
      builder: (context, constraints) => Stack(
        children: [
          Positioned.fill(
            child: HomeDockInset(height: _dockHeight, child: widget.content),
          ),
          if (_dockHeight > 0)
            Positioned(
              left: 0,
              right: 0,
              bottom: 0,
              height: _dockHeight + HomeDockLayout.fadeExtent,
              child: IgnorePointer(
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      begin: Alignment.topCenter,
                      end: Alignment.bottomCenter,
                      colors: [
                        background.withValues(alpha: 0),
                        background.withValues(alpha: 0.92),
                        background.withValues(alpha: 0.92),
                      ],
                      stops: [
                        0,
                        HomeDockLayout.fadeExtent /
                            (_dockHeight + HomeDockLayout.fadeExtent),
                        1,
                      ],
                    ),
                  ),
                ),
              ),
            ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: ConstrainedBox(
              constraints: BoxConstraints(maxHeight: constraints.maxHeight),
              child: _HeightReporter(onHeight: _measured, child: widget.dock),
            ),
          ),
        ],
      ),
    );
  }
}

/// The room Home's dock takes over the bottom of its lists.
class HomeDockInset extends InheritedWidget {
  const HomeDockInset({super.key, required this.height, required super.child});

  final double height;

  /// Zero outside a [HomeDockLayout].
  static double of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<HomeDockInset>()?.height ?? 0;

  @override
  bool updateShouldNotify(HomeDockInset oldWidget) =>
      height != oldWidget.height;
}

class _HeightReporter extends SingleChildRenderObjectWidget {
  const _HeightReporter({required this.onHeight, super.child});

  final ValueChanged<double> onHeight;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderHeightReporter(onHeight);

  @override
  void updateRenderObject(
    BuildContext context,
    _RenderHeightReporter renderObject,
  ) => renderObject.onHeight = onHeight;
}

class _RenderHeightReporter extends RenderProxyBox {
  _RenderHeightReporter(this.onHeight);

  ValueChanged<double> onHeight;

  @override
  void performLayout() {
    super.performLayout();
    onHeight(size.height);
  }
}

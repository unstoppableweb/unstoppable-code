import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:provider/provider.dart';
import 'package:mobile/ui/features/home/home_tab.dart';

class HomeTabController extends ValueNotifier<HomeTab> {
  HomeTabController({required this.tabs, HomeTab? initialTab})
    : assert(tabs.isNotEmpty, 'the shell needs at least one tab'),
      assert(
        initialTab == null || tabs.contains(initialTab),
        'the landing tab must be one this shell shows',
      ),
      initialTab = _resolveInitialTab(tabs, initialTab),
      super(_resolveInitialTab(tabs, initialTab));

  static HomeTab _resolveInitialTab(List<HomeTab> tabs, HomeTab? requested) =>
      requested != null && tabs.contains(requested) ? requested : tabs.first;

  final List<HomeTab> tabs;

  final HomeTab initialTab;

  int get selectedIndex => tabs.indexOf(value);

  void select(HomeTab tab) {
    if (!tabs.contains(tab)) return;
    if (tab == value) {
      notifyListeners();
      return;
    }
    value = tab;
  }

  @override
  set value(HomeTab tab) {
    if (!tabs.contains(tab)) return;
    super.value = tab;
  }
}

class HomeTabControllerProvider extends StatefulWidget {
  const HomeTabControllerProvider({
    required this.tabs,
    required this.child,
    this.initialTab,
    super.key,
  });

  final List<HomeTab> tabs;

  final HomeTab? initialTab;

  final Widget child;

  @override
  State<HomeTabControllerProvider> createState() =>
      _HomeTabControllerProviderState();
}

class _HomeTabControllerProviderState extends State<HomeTabControllerProvider> {
  late HomeTabController _controller = HomeTabController(
    tabs: widget.tabs,
    initialTab: widget.initialTab,
  );

  @override
  void didUpdateWidget(HomeTabControllerProvider oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (listEquals(oldWidget.tabs, widget.tabs) &&
        oldWidget.initialTab == widget.initialTab) {
      return;
    }
    final previous = _controller.value;
    _controller.dispose();
    _controller = HomeTabController(
      tabs: widget.tabs,
      initialTab: widget.initialTab,
    )..select(previous);
    if (!widget.tabs.contains(previous) &&
        (contextHomeTabs.contains(previous) ||
            settingsHomeTabs.contains(previous))) {
      _controller.select(HomeTab.activity);
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      ChangeNotifierProvider<HomeTabController>.value(
        value: _controller,
        child: widget.child,
      );
}

import 'package:flutter/widgets.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/home_tab_controller.dart';
import 'package:provider/provider.dart';

class ActivityRefreshBinding extends StatefulWidget {
  const ActivityRefreshBinding({
    super.key,
    required this.refresh,
    required this.child,
  });

  final void Function(BuildContext context) refresh;

  final Widget child;

  @override
  State<ActivityRefreshBinding> createState() => _ActivityRefreshBindingState();
}

class _ActivityRefreshBindingState extends State<ActivityRefreshBinding>
    with WidgetsBindingObserver {
  HomeTabController? _tabs;

  bool get _activityVisible =>
      _tabs == null || _tabs!.value == HomeTab.activity;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final tabs = Provider.of<HomeTabController?>(context);
    if (identical(tabs, _tabs)) return;
    _tabs?.removeListener(_onTabSelected);
    _tabs = tabs?..addListener(_onTabSelected);
  }

  void _onTabSelected() {
    if (_tabs?.value == HomeTab.activity) _refresh();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && _activityVisible) _refresh();
  }

  void _refresh() => widget.refresh(context);

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _tabs?.removeListener(_onTabSelected);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

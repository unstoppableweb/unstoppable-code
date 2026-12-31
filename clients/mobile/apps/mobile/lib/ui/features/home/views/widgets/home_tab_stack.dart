import 'package:flutter/widgets.dart';
import 'package:mobile/ui/features/home/home_tab.dart';

class HomeTabStack extends StatelessWidget {
  const HomeTabStack({
    super.key,
    required this.tabs,
    required this.selected,
    required this.contentFor,
    this.recentChat,
  });

  final List<HomeTab> tabs;
  final HomeTab selected;
  final Widget Function(HomeTab tab) contentFor;
  final Widget? recentChat;

  @override
  Widget build(BuildContext context) => IndexedStack(
    index: recentChat == null ? selected.index : HomeTab.values.length,
    children: [
      for (final tab in HomeTab.values)
        if (tabs.contains(tab)) contentFor(tab) else const SizedBox.shrink(),
      if (recentChat case final page?)
        KeyedSubtree(key: ObjectKey(page), child: page),
    ],
  );
}

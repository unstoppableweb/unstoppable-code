library;

import 'package:computer_connect_core/computer_connect_core.dart';

export 'package:computer_connect_core/computer_connect_core.dart'
    show
        WorkAction,
        WorkActionLabelView,
        WorkDetailView,
        WorkDrawerView,
        WorkGroup,
        WorkGroupCountView,
        WorkItemView,
        WorkKind,
        WorkTone;

extension WorkGroupLabel on WorkGroup {
  String get label => switch (this) {
    WorkGroup.needsYou => 'Needs you',
    WorkGroup.queued => 'Queued',
    WorkGroup.running => 'Running',
    WorkGroup.pullRequests => 'Pull requests',
    WorkGroup.watching => 'Watching',
  };
}

extension WorkDrawerCounts on WorkDrawerView {
  int count(WorkGroup group) =>
      counts.where((c) => c.group == group).firstOrNull?.count ?? 0;
}

extension WorkItemActionLabel on WorkItemView {
  String? actionLabel(WorkAction action) =>
      actionLabels.where((l) => l.action == action).firstOrNull?.label;
}

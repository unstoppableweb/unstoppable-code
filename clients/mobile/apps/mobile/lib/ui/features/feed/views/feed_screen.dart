import 'dart:async';
import 'dart:math' as math;

import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:flutter/foundation.dart' show precisionErrorTolerance;
import 'package:flutter/material.dart';
import 'package:flutter/physics.dart' show nearEqual;
import 'package:flutter/rendering.dart';
import 'package:mobile/data/protocol/generated/feed.dart';
import 'package:provider/provider.dart';
import 'package:mobile/ui/features/feed/view_models/feed_sharing_guidance.dart';
import 'package:mobile/ui/features/feed/view_models/feed_view_model.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/ui/features/feed/view_models/feed_timeline_layout.dart';
import 'package:mobile/ui/features/feed/views/feed_timeline_row.dart';
import 'package:mobile/ui/features/feed/views/widgets/timeline_header.dart';
import 'package:mobile/ui/features/feed/views/feed_reader_anchor_policy.dart';
import 'package:mobile/ui/features/feed/views/widgets/feed_filter_sheet.dart';
import 'package:mobile/ui/features/feed/views/widgets/feed_sharing_notice.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/features/members/view_models/members_view_model.dart';

class FeedScreen extends StatefulWidget {
  const FeedScreen({
    super.key,
    this.notice,
    this.organizationName,
    this.onViewPersonal,
  });

  final Widget? notice;

  final String? organizationName;

  final VoidCallback? onViewPersonal;

  @override
  State<FeedScreen> createState() => _FeedScreenState();
}

class _FeedScreenState extends State<FeedScreen> {
  final _scroll = _ListEndController();

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final viewModel = context.read<FeedViewModel>();
    final membersViewModel = context.read<MembersViewModel?>();

    final scaffold = CanopyScaffold(
      appBar: CanopyAppBar(
        leading: Align(
          alignment: Alignment.centerLeft,
          child: HomeMenuButton.maybeOf(context, designSystem: true),
        ),
        actionExtent: 96,
        content: const SizedBox.shrink(),
        trailing: Row(
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            ListenableBuilder(
              listenable: viewModel,
              builder: (context, _) => Semantics(
                toggled: viewModel.hasActiveFilters,
                child: Badge(
                  key: const ValueKey('activity-filter-indicator'),
                  isLabelVisible: viewModel.hasActiveFilters,
                  child: CanopyIconButton(
                    glyph: CanopyGlyph.filter1,
                    tooltip: 'Filter activity',
                    onPressed: () => showFeedFilterSheet(
                      context,
                      viewModel,
                      membersViewModel,
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
      body: ListenableBuilder(
        listenable: viewModel,
        builder: (context, _) {
          final items = viewModel.items;
          if (items.isEmpty && viewModel.error != null) {
            return StateMessageView(
              glyph: CanopyGlyph.warningSign,
              title: 'Could not load activity',
              message: viewModel.errorMessage,
              onRetry: viewModel.loadFeed,
            );
          }

          final header = <Widget>[
            ?widget.notice,
            TimelineHeader(
              viewModel: viewModel,
              subtitle: widget.organizationName,
              onEditFilters: () =>
                  showFeedFilterSheet(context, viewModel, membersViewModel),
            ),
            if (viewModel.error != null)
              _gap(
                InlineNotice(
                  key: const ValueKey('feed-refresh-failed'),
                  glyph: CanopyGlyph.warningSign,
                  state: 'Could not refresh activity.',
                  explanation: viewModel.errorMessage,
                  actions: [
                    (
                      label: 'Retry',
                      glyph: CanopyGlyph.arrowRotateClockwise,
                      onPressed: viewModel.loadFeed,
                    ),
                  ],
                ),
              ),
            if (viewModel.sharingGuidance case final guidance
                when guidance != FeedSharingGuidance.none)
              _gap(
                FeedSharingNotice(
                  guidance: guidance,
                  organizationName: widget.organizationName,
                  onViewPersonal: widget.onViewPersonal,
                ),
              ),
          ];
          return _FeedList(
            viewModel: viewModel,
            header: header,
            controller: _scroll,
          );
        },
      ),
    );
    return PrimaryScrollController(controller: _scroll, child: scaffold);
  }
}

Widget _gap(Widget child) =>
    Padding(padding: const EdgeInsets.only(bottom: 8), child: child);

class _FeedList extends StatefulWidget {
  const _FeedList({
    required this.viewModel,
    required this.header,
    required this.controller,
  });

  final FeedViewModel viewModel;
  final List<Widget> header;
  final _ListEndController controller;

  @override
  State<_FeedList> createState() => _FeedListState();
}

class _FeedListState extends State<_FeedList> {
  static const _headerKey = ValueKey('feed-header');
  static const _rowsKey = ValueKey('feed-rows');

  final _rowKeys = <String, GlobalKey>{};
  List<FeedItem> _shown = const [];

  Timer? _nextDay;

  @override
  void initState() {
    super.initState();
    _scheduleNextDay();
  }

  void _scheduleNextDay() {
    _nextDay = Timer(untilNextDay(DateTime.now()), () {
      if (!mounted) return;
      setState(() {});
      _scheduleNextDay();
    });
  }

  @override
  void dispose() {
    _nextDay?.cancel();
    super.dispose();
  }

  String? _start;

  void _startAtReader() {
    final scroll = widget.controller;
    if (!scroll.hasClients) return;
    final position = scroll.position;
    if (!position.hasContentDimensions) return;
    final anchor = feedReaderAnchor(
      shown: _shown,
      current: widget.viewModel.items,
      start: _start,
      pixels: position.pixels,
      minScrollExtent: position.minScrollExtent,
      top: CanopyScaffold.contentPaddingOf(context).top,
      revealOffsetOf: _revealOffsetOf,
    );
    if (anchor == null) return;
    position.correctBy(anchor.correction);
    _start = anchor.start;
  }

  double? _revealOffsetOf(String id) {
    final box = _rowKeys[id]?.currentContext?.findRenderObject();
    if (box is! RenderBox || !box.hasSize) return null;
    return RenderAbstractViewport.of(box).getOffsetToReveal(box, 0).offset;
  }

  Widget _row(FeedItem item, Map<String, FeedRowPlacement> placements) {
    final placement = placements[item.id];
    return KeyedSubtree(
      key: _rowKeys.putIfAbsent(item.id, GlobalKey.new),
      child: FeedTimelineRow(
        item: item,
        continues: placement?.continues ?? false,
        headingAfter: placement?.headingAfter,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    _startAtReader();
    final viewModel = widget.viewModel;
    final items = _shown = viewModel.items;
    final ids = {for (final item in items) item.id};
    final layout = layoutFeedTimeline(items, now: DateTime.now());
    final placements = layout.rows;
    final leadingHeading = layout.leadingHeading;
    _rowKeys.removeWhere((id, _) => !ids.contains(id));
    final start = items.indexWhere((item) => item.id == _start);
    final above = start < 0 ? const <FeedItem>[] : items.sublist(0, start);
    final rows = start < 0 ? items : items.sublist(start);
    final inset = CanopyScaffold.contentPaddingOf(context);
    final sides = EdgeInsets.only(
      left: inset.left + 16,
      right: inset.right + 16,
    );
    return NotificationListener<ScrollEndNotification>(
      onNotification: (notification) {
        if (notification.depth == 0) setState(() {});
        return false;
      },
      child: RefreshIndicator(
        edgeOffset: inset.top,
        onRefresh: viewModel.loadFeed,
        child: CustomScrollView(
          controller: widget.controller,
          physics: const AlwaysScrollableScrollPhysics(),
          center: start < 0 ? _headerKey : _rowsKey,
          slivers: [
            SliverPadding(
              key: _headerKey,
              padding: sides.copyWith(top: inset.top + 8),
              sliver: SliverToBoxAdapter(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    ...widget.header,
                    if (leadingHeading != null)
                      FeedDayHeading(label: leadingHeading),
                  ],
                ),
              ),
            ),
            SliverPadding(
              padding: sides,
              sliver: SliverList.builder(
                itemCount: above.length,
                itemBuilder: (context, i) =>
                    _row(above[above.length - 1 - i], placements),
              ),
            ),
            SliverPadding(
              key: _rowsKey,
              padding: sides,
              sliver: SliverList.builder(
                itemCount: rows.length,
                itemBuilder: (context, i) => _row(rows[i], placements),
              ),
            ),
            SliverPadding(
              key: widget.controller.endKey,
              padding: sides.copyWith(bottom: inset.bottom + 8),
              sliver: SliverList.list(
                children: [
                  if (items.isEmpty && !viewModel.hasLoaded)
                    const _TimelineSkeleton()
                  else if (items.isEmpty)
                    StateMessageView(
                      glyph: CanopyGlyph.arrowInbox,
                      title: viewModel.hasActiveFilters
                          ? 'Nothing matches these filters'
                          : 'No activity yet',
                      scrollable: false,
                    ),
                  if (viewModel.hasMore) _LoadMoreFooter(viewModel: viewModel),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

final class _ListEndController extends ScrollController {
  final endKey = GlobalKey();

  double? _contentEnd() {
    final viewport = endKey.currentContext?.findRenderObject()?.parent;
    if (viewport is! RenderViewport) return null;
    var end = 0.0;
    for (
      var sliver = viewport.center;
      sliver != null;
      sliver = viewport.childAfter(sliver)
    ) {
      final geometry = sliver.geometry;
      if (geometry == null) return null;
      end += geometry.scrollExtent;
    }
    return end;
  }

  @override
  double get offset => position.pixels - position.minScrollExtent;

  @override
  void jumpTo(double value) {
    for (final position in positions) {
      position.jumpTo(position.minScrollExtent + value);
    }
  }

  @override
  Future<void> animateTo(
    double offset, {
    required Duration duration,
    required Curve curve,
  }) async {
    await Future.wait([
      for (final position in positions.whereType<_ListEndPosition>())
        position.animateFromTop(offset, duration: duration, curve: curve),
    ]);
  }

  @override
  ScrollPosition createScrollPosition(
    ScrollPhysics physics,
    ScrollContext context,
    ScrollPosition? oldPosition,
  ) => _ListEndPosition(
    physics: physics,
    context: context,
    oldPosition: oldPosition,
    contentEnd: _contentEnd,
  );
}

final class _ListEndPosition extends ScrollPositionWithSingleContext {
  _ListEndPosition({
    required super.physics,
    required super.context,
    super.oldPosition,
    required this.contentEnd,
  }) : super(keepScrollOffset: false);

  final double? Function() contentEnd;

  @override
  bool applyContentDimensions(double minScrollExtent, double maxScrollExtent) {
    final end = contentEnd();
    return super.applyContentDimensions(
      minScrollExtent,
      end == null
          ? maxScrollExtent
          : math.max(minScrollExtent, end - viewportDimension),
    );
  }

  @override
  bool correctForNewDimensions(
    ScrollMetrics oldPosition,
    ScrollMetrics newPosition,
  ) {
    if (activity!.velocity == 0 &&
        !oldPosition.outOfRange &&
        newPosition.outOfRange) {
      correctPixels(
        newPosition.pixels.clamp(
          newPosition.minScrollExtent,
          newPosition.maxScrollExtent,
        ),
      );
      return false;
    }
    return super.correctForNewDimensions(oldPosition, newPosition);
  }

  @override
  double setPixels(double newPixels) {
    final overscroll = super.setPixels(newPixels);
    if ((pixels - minScrollExtent).abs() < precisionErrorTolerance) {
      correctPixels(minScrollExtent);
    }
    return overscroll;
  }

  Future<void> animateFromTop(
    double offset, {
    required Duration duration,
    required Curve curve,
  }) {
    final from = pixels - minScrollExtent;
    if ((offset - from).abs() <= physics.toleranceFor(this).distance) {
      jumpTo(minScrollExtent + offset);
      return Future<void>.value();
    }
    final activity = _StartRowScrollActivity(
      this,
      from: from,
      to: offset,
      end: (position) => position.minScrollExtent + offset,
      duration: duration,
      curve: curve,
      vsync: context.vsync,
    );
    beginActivity(activity);
    return activity.done;
  }

  @override
  Future<void> animateTo(
    double to, {
    required Duration duration,
    required Curve curve,
  }) {
    if (nearEqual(to, pixels, physics.toleranceFor(this).distance)) {
      jumpTo(to);
      return Future<void>.value();
    }
    final activity = _StartRowScrollActivity(
      this,
      from: pixels,
      to: to,
      duration: duration,
      curve: curve,
      vsync: context.vsync,
    );
    beginActivity(activity);
    return activity.done;
  }
}

final class _StartRowScrollActivity extends DrivenScrollActivity {
  _StartRowScrollActivity(
    this._position, {
    required double from,
    required double to,
    double Function(ScrollMetrics position)? end,
    required super.duration,
    required super.curve,
    required super.vsync,
  }) : _to = to,
       _followEnd = end,
       _value = from,
       _pixels = _position.pixels,
       _end = end?.call(_position) ?? to,
       super(_position, from: from, to: to);

  ScrollPositionWithSingleContext _position;
  final double _to;
  final double Function(ScrollMetrics position)? _followEnd;

  double _value;

  double _pixels;

  double _end;

  double _scale = 1;

  @override
  double get velocity => super.velocity * _scale;

  @override
  void updateDelegate(ScrollActivityDelegate value) {
    super.updateDelegate(value);
    if (value is ScrollPositionWithSingleContext) _position = value;
  }

  @override
  bool applyMoveTo(double value) {
    final pixels = _position.pixels;
    final end = _followEnd?.call(_position) ?? _end + pixels - _pixels;
    final rest = _value - _to;
    if ((pixels - end - (_pixels - _end)).abs() >= precisionErrorTolerance &&
        rest.abs() >= precisionErrorTolerance) {
      _scale = (pixels - end) / rest;
    }
    _end = end;
    _value = value;
    final applied = super.applyMoveTo(end + (value - _to) * _scale);
    _pixels = _position.pixels;
    return applied;
  }
}

class _TimelineSkeleton extends StatelessWidget {
  const _TimelineSkeleton();

  static final _actor = FeedActor(displayName: 'Alex Rivera', userId: '');

  @override
  Widget build(BuildContext context) {
    final now = DateTime.now().toIso8601String();
    final samples = <FeedItem>[
      PrMergedFeedItem(
        actor: _actor,
        id: 'sample-1',
        occurredAt: now,
        branchName: 'feat/sample',
        prNumber: 128,
        prUrl: '',
        repoName: 'example/repo',
        title: 'Add the activity feed screen',
        additions: 134,
        deletions: 23,
        models: const [],
      ),
      PipelineRunFeedItem(
        actor: _actor,
        id: 'sample-2',
        occurredAt: now,
        pipelineId: '',
        pipelineName: 'CI and tests',
        startedAt: now,
        status: 'success',
        stepCount: 8,
      ),
      WorktreeStartedFeedItem(
        actor: _actor,
        id: 'sample-3',
        occurredAt: now,
        branchName: 'fix/sign-in-gate',
        workspaceName: 'canopy',
      ),
    ];
    return Semantics(
      label: 'Loading activity',
      child: ExcludeSemantics(
        child: CanopySkeleton(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const FeedDayHeading(label: 'Today'),
              for (final (index, item) in samples.indexed)
                FeedTimelineRow(
                  item: item,
                  continues: index < samples.length - 1,
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class _LoadMoreFooter extends StatelessWidget {
  const _LoadMoreFooter({required this.viewModel});

  final FeedViewModel viewModel;

  @override
  Widget build(BuildContext context) {
    final Widget child;
    if (viewModel.isLoadingMore) {
      child = const Padding(
        padding: EdgeInsets.all(12),
        child: SizedBox.square(
          dimension: 24,
          child: CircularProgressIndicator(
            strokeWidth: 2,
            semanticsLabel: 'Loading more activity',
          ),
        ),
      );
    } else if (viewModel.loadMoreError != null) {
      child = InlineNotice(
        key: const ValueKey('feed-load-more-failed'),
        glyph: CanopyGlyph.warningSign,
        state: 'Could not load more activity.',
        actions: [
          (
            label: 'Retry',
            glyph: CanopyGlyph.arrowRotateClockwise,
            onPressed: viewModel.loadMore,
          ),
        ],
      );
    } else {
      child = CanopyButton(
        key: const ValueKey('feed-load-more'),
        label: 'Load more',
        glyph: CanopyGlyph.chevronDownMedium,
        variant: CanopyButtonVariant.inline,
        onPressed: viewModel.loadMore,
      );
    }
    return Center(child: child);
  }
}

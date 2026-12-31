import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/entrance/canopy_entrance.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/segmented-control/canopy_segmented_control.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/data/models/shared_artifact.dart';
import 'package:mobile/ui/core/artifacts/artifact_link.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';
import 'package:mobile/ui/features/artifacts/artifact_card.dart';
import 'package:mobile/ui/features/artifacts/artifact_list_model.dart';
import 'package:mobile/ui/features/artifacts/artifact_text.dart';
import 'package:mobile/ui/features/artifacts/artifacts_session.dart';

class ArtifactsScreen extends StatefulWidget {
  const ArtifactsScreen({
    super.key,
    required this.session,
    required this.active,
    this.now = DateTime.now,
  });

  final ArtifactsSession session;
  final bool active;
  final DateTime Function() now;

  @override
  State<ArtifactsScreen> createState() => _ArtifactsScreenState();
}

class _ArtifactsScreenState extends State<ArtifactsScreen> {
  static const _maxWidth = 640.0;
  static const _loadMoreWithin = 600.0;

  late final int _session;
  SharedArtifactSource? _source;
  late final _posters = ArtifactPosters(
    report: widget.session.ports.report,
    onRefused: _refused,
  );
  late final _lists = {
    for (final view in SharedArtifactView.values) view: _listOf(view),
  };
  var _view = SharedArtifactView.mine;

  ArtifactListModel _listOf(SharedArtifactView view) {
    final list = ArtifactListModel(view: view);
    return list..addListener(() => _changed(list));
  }

  ArtifactListModel get _list => _lists[_view]!;

  @override
  void initState() {
    super.initState();
    _session = widget.session.session;
    if (widget.active) _resume();
  }

  @override
  void didUpdateWidget(ArtifactsScreen old) {
    super.didUpdateWidget(old);
    if (widget.active == old.active) return;
    widget.active ? _resume() : _readFrom(null);
  }

  void _resume() {
    _readFrom(widget.session.source.forView());
    unawaited(_list.refresh());
  }

  void _readFrom(SharedArtifactSource? source) {
    final last = _source;
    _source = _posters.source = source;
    for (final list in _lists.values) {
      list.source = source;
    }
    last?.close();
  }

  @override
  void dispose() {
    _readFrom(null);
    for (final list in _lists.values) {
      list.dispose();
    }
    super.dispose();
  }

  void _changed(ArtifactListModel list) {
    if ([
      list.problem,
      list.moreProblem,
    ].any((it) => it?.endsSession ?? false)) {
      _refused();
    }
    setState(() {});
  }

  void _refused() => widget.session.refused(_session);

  void _select(SharedArtifactView view) {
    setState(() => _view = view);
    unawaited(_list.refresh());
  }

  void _open(SharedArtifact artifact) {
    final ports = widget.session.ports;
    if (artifact.kind == SharedArtifactKind.live && !artifact.takenDown) {
      unawaited(
        ports.openLink(artifactUrl(artifact.id, appOrigin: ports.appOrigin)),
      );
    } else {
      widget.session.open(context, artifact);
    }
  }

  bool _scrolled(ScrollNotification notification) {
    _reached(notification.metrics);
    return false;
  }

  void _reached(ScrollMetrics metrics) {
    if (metrics.extentAfter < _loadMoreWithin) unawaited(_list.more());
  }

  @override
  Widget build(BuildContext context) => CanopyScaffold(
    appBar: CanopyAppBar(
      leading: Align(
        alignment: Alignment.centerLeft,
        child: HomeMenuButton.maybeOf(context, designSystem: true),
      ),
      content: const SizedBox.shrink(),
    ),
    body: Builder(builder: _body),
  );

  Widget _body(BuildContext context) {
    final insets = CanopyScaffold.contentPaddingOf(context);
    return LayoutBuilder(
      builder: (context, constraints) {
        final gutter = math.max(16.0, (constraints.maxWidth - _maxWidth) / 2);
        final sides = EdgeInsets.only(
          left: insets.left + gutter,
          right: insets.right + gutter,
        );
        return RefreshIndicator(
          edgeOffset: insets.top,
          onRefresh: _list.refresh,
          child: NotificationListener<ScrollNotification>(
            onNotification: _scrolled,
            child: CustomScrollView(
              key: ValueKey('artifacts-${_view.name}'),
              physics: const AlwaysScrollableScrollPhysics(),
              slivers: [
                SliverPadding(
                  padding: sides.copyWith(top: insets.top + 4, bottom: 16),
                  sliver: SliverToBoxAdapter(child: _header(context)),
                ),
                ..._content(sides),
                SliverPadding(
                  padding: EdgeInsets.only(bottom: insets.bottom + 24),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _header(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Semantics(
        header: true,
        child: Text(
          'Artifacts',
          style: AppTypography.largeTitle.copyWith(
            color: AppColors.of(context).foreground,
          ),
        ),
      ),
      const SizedBox(height: 18),
      CanopySegmentedControl(
        label: 'Artifacts to show',
        options: SharedArtifactView.values,
        selected: _view,
        labelOf: (view) => switch (view) {
          SharedArtifactView.mine => 'Mine',
          SharedArtifactView.sharedWithMe => 'Shared with me',
        },
        onChanged: _select,
      ),
    ],
  );

  List<Widget> _content(EdgeInsets sides) {
    final artifacts = _list.artifacts;
    final problem = _list.problem;
    if (artifacts == null) {
      return [
        if (problem == null)
          SliverPadding(
            padding: sides,
            sliver: SliverToBoxAdapter(child: _Loading(now: widget.now())),
          )
        else
          _message(_problem(problem)),
      ];
    }
    return [
      if (problem != null)
        SliverPadding(
          padding: sides.copyWith(bottom: 12),
          sliver: SliverToBoxAdapter(
            child: InlineNotice(
              glyph: CanopyGlyph.warningSign,
              state: "Couldn't refresh.",
              explanation: artifactProblemText(problem).title,
              actions: [
                (
                  label: 'Try again',
                  glyph: CanopyGlyph.arrowRotateClockwise,
                  onPressed: () => unawaited(_list.refresh()),
                ),
              ],
            ),
          ),
        ),
      if (artifacts.isEmpty && !_list.hasMore)
        _message(_empty())
      else
        SliverPadding(
          padding: sides,
          sliver: SliverList.separated(
            itemCount: artifacts.length,
            separatorBuilder: (_, _) => const SizedBox(height: 12),
            itemBuilder: (context, index) {
              final artifact = artifacts[index];
              return CanopyEntrance(
                key: ValueKey(artifact.id),
                index: index,
                child: ArtifactCard(
                  artifact: artifact,
                  now: widget.now(),
                  showAuthor: _view == SharedArtifactView.sharedWithMe,
                  poster: _posters.of(artifact),
                  onTap: () => _open(artifact),
                ),
              );
            },
          ),
        ),
      if (_list.hasMore)
        SliverToBoxAdapter(
          child: _More(list: _list, active: widget.active, onReached: _reached),
        ),
    ];
  }

  Widget _message(Widget child) =>
      SliverFillRemaining(hasScrollBody: false, child: child);

  Widget _problem(SharedArtifactProblem problem) {
    final text = artifactProblemText(problem);
    return StateMessageView(
      glyph: CanopyGlyph.files,
      title:
          problem == SharedArtifactProblem.failed ||
              problem == SharedArtifactProblem.noAccess
          ? "Couldn't load artifacts"
          : text.title,
      message: problem == SharedArtifactProblem.noAccess ? null : text.message,
      retryLabel: 'Try again',
      onRetry: _list.refresh,
      scrollable: false,
    );
  }

  Widget _empty() => switch (_view) {
    SharedArtifactView.mine => const StateMessageView(
      glyph: CanopyGlyph.files,
      title: 'No artifacts yet',
      message:
          'Pages, documents and images you share from the desktop app show '
          'up here.',
      scrollable: false,
    ),
    SharedArtifactView.sharedWithMe => const StateMessageView(
      glyph: CanopyGlyph.files,
      title: 'Nothing is shared with you yet',
      message:
          'When someone shares an artifact with you, your team or your '
          'organization, it shows up here.',
      scrollable: false,
    ),
  };
}

class _More extends StatefulWidget {
  const _More({
    required this.list,
    required this.active,
    required this.onReached,
  });

  final ArtifactListModel list;
  final bool active;
  final ValueChanged<ScrollMetrics> onReached;

  @override
  State<_More> createState() => _MoreState();
}

class _MoreState extends State<_More> {
  @override
  void initState() {
    super.initState();
    _measure();
  }

  @override
  void didUpdateWidget(_More old) {
    super.didUpdateWidget(old);
    _measure();
  }

  void _measure() => WidgetsBinding.instance.addPostFrameCallback((_) {
    if (mounted && widget.active) {
      widget.onReached(Scrollable.of(context).position);
    }
  });

  @override
  Widget build(BuildContext context) {
    final failed = widget.list.moreProblem != null;
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Center(
        child: CanopyButton(
          label: failed ? "Couldn't load more. Try again" : 'Loading more…',
          variant: CanopyButtonVariant.inline,
          loading: !failed,
          onPressed: () => unawaited(widget.list.more(retry: true)),
        ),
      ),
    );
  }
}

class _Loading extends StatelessWidget {
  const _Loading({required this.now});

  final DateTime now;

  @override
  Widget build(BuildContext context) {
    final sample = SharedArtifact(
      id: '',
      title: 'Loading artifact',
      kind: SharedArtifactKind.html,
      scope: SharedArtifactScope.private,
      updatedAt: now,
    );
    return Semantics(
      label: 'Loading artifacts',
      child: ExcludeSemantics(
        child: CanopySkeleton(
          child: Column(
            spacing: 12,
            children: [
              for (var i = 0; i < 4; i++)
                CanopySkeletonSurface(
                  color: AppColors.of(context).surfaceRaised,
                  radius: AppRadii.xxl,
                  child: ArtifactCard(artifact: sample, now: now),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

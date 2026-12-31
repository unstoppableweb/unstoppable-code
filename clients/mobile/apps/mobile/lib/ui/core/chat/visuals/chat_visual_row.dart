import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/models/chat_visual.dart';
import 'package:mobile/ui/core/artifacts/artifact_host_page.dart';
import 'package:mobile/ui/core/artifacts/artifact_web_view.dart';
import 'package:mobile/ui/core/chat/visuals/chat_visual_scope.dart';
import 'package:mobile/ui/core/chat/visuals/live_visuals.dart';
import 'package:mobile/ui/core/chat/widgets/transcript_inset.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

String chatVisualProblemText(ChatVisualProblem problem) => switch (problem) {
  ChatVisualProblem.outdatedHost =>
    'Update the app on your computer to see this.',
  ChatVisualProblem.offline => 'Connect to your computer to see this.',
  ChatVisualProblem.unavailable => "This visual isn't available any more.",
  ChatVisualProblem.damaged => "This visual didn't load correctly.",
};

class ChatVisualRow extends StatelessWidget {
  const ChatVisualRow({super.key, required this.visual});

  final ChatVisual visual;

  @override
  Widget build(BuildContext context) {
    final visuals = ChatVisualScope.maybeOf(context);
    if (visuals == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.symmetric(
        horizontal: TranscriptInset.text,
        vertical: 6,
      ),
      child: _VisualCard(visual: visual, visuals: visuals),
    );
  }
}

class _VisualCard extends StatefulWidget {
  const _VisualCard({required this.visual, required this.visuals});

  final ChatVisual visual;
  final ChatVisuals visuals;

  @override
  State<_VisualCard> createState() => _VisualCardState();
}

class _VisualCardState extends State<_VisualCard> implements LiveVisual {
  static const _inset = 12.0;
  static const _maxInlineHeight = 560.0;

  final _page = GlobalKey();
  ScrollPosition? _position;
  String? _html;
  ChatVisualProblem? _problem;
  bool _live = false;
  ChatVisualRead? _reading;
  bool _painted = false;
  bool _checking = false;
  double _width = 0;

  LiveVisuals get _visuals => widget.visuals.live;

  @override
  void initState() {
    super.initState();
    _visuals.add(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final position = Scrollable.maybeOf(context)?.position;
    if (position != _position) {
      _unfollow();
      _position = position;
      position?.isScrollingNotifier.addListener(_scrollChanged);
      position?.addListener(_moved);
    }
    _rebalanceSoon();
  }

  @override
  void didUpdateWidget(_VisualCard old) {
    super.didUpdateWidget(old);
    if (old.visual != widget.visual) {
      _html = null;
      _problem = null;
      _painted = false;
      _stop();
      if (_live) unawaited(_read());
    } else if ((_problem == ChatVisualProblem.offline ||
            _problem == ChatVisualProblem.outdatedHost) &&
        !old.visuals.online &&
        widget.visuals.online) {
      _problem = null;
      if (_live) unawaited(_read());
    }
  }

  @override
  void dispose() {
    _unfollow();
    _stop();
    final visuals = _visuals..remove(this);
    WidgetsBinding.instance.addPostFrameCallback((_) => visuals.rebalance());
    super.dispose();
  }

  void _unfollow() {
    _position?.isScrollingNotifier.removeListener(_scrollChanged);
    _position?.removeListener(_moved);
  }

  void _moved() {
    if (!_live || _checking) return;
    _checking = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _checking = false;
      if (mounted && distance == null) live = false;
    });
  }

  void _scrollChanged() {
    if (_position?.isScrollingNotifier.value == false) _rebalanceSoon();
  }

  void _rebalanceSoon() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || Scrollable.recommendDeferredLoadingForContext(context)) {
        return;
      }
      _visuals.rebalance();
    });
  }

  @override
  double? get distance {
    final box = _page.currentContext?.findRenderObject();
    final viewport = Scrollable.maybeOf(context)?.context.findRenderObject();
    if (box is! RenderBox ||
        !box.hasSize ||
        viewport is! RenderBox ||
        !viewport.hasSize) {
      return null;
    }
    final top = box.localToGlobal(Offset.zero, ancestor: viewport).dy;
    final bottom = top + box.size.height;
    if (bottom <= 0 || top >= viewport.size.height) return null;
    final center = (top + bottom) / 2;
    return (center - viewport.size.height / 2).abs();
  }

  @override
  set live(bool value) {
    if (!mounted || _live == value) return;
    setState(() {
      _live = value;
      _painted = false;
    });
    if (!value) {
      _stop();
    } else if (_html == null && _problem == null) {
      unawaited(_read());
    }
  }

  void _stop() {
    _reading?.cancel();
    _reading = null;
  }

  Future<void> _read() async {
    if (_reading != null) return;
    final read = _reading = widget.visuals.source.read(widget.visual);
    String? html;
    ChatVisualProblem? problem;
    try {
      html = await read.document;
    } on ChatVisualException catch (error) {
      problem = error.problem;
    }
    if (_reading != read) return;
    _reading = null;
    setState(() {
      _html = html;
      _problem = problem;
    });
  }

  void _retry() {
    setState(() => _problem = null);
    unawaited(_read());
  }

  String _key(BuildContext context) =>
      '${widget.visual.sha256}/${_width.round()}/'
      '${Theme.of(context).brightness.name}';

  void _stateChanged(ArtifactHostState state) {
    switch (state.phase) {
      case ArtifactPhase.loading:
        return;
      case ArtifactPhase.unresponsive || ArtifactPhase.navigated:
        setState(() => _problem = ChatVisualProblem.damaged);
      case ArtifactPhase.ready:
        final height = state.height;
        final key = _key(context);
        final grew = height != null && _visuals.height(key) != height;
        if (grew) _visuals.keepHeight(key, height);
        if (grew || !_painted) setState(() => _painted = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final visual = widget.visual;
    final colors = AppColors.of(context);
    final problem = _problem;
    return Semantics(
      container: true,
      button: true,
      label: 'Visual: ${visual.title}',
      hint: 'Opens full screen',
      onTap: () => widget.visuals.onOpen(context, visual),
      child: CanopyCard(
        radius: AppRadii.xl,
        onTap: () => widget.visuals.onOpen(context, visual),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            ExcludeSemantics(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(_inset, 10, _inset, 6),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        visual.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.bodySmall.copyWith(
                          color: colors.foregroundSecondary,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    CanopyIcon(
                      glyph: CanopyGlyph.expand45,
                      size: 18,
                      tint: colors.foregroundSecondary,
                    ),
                  ],
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(_inset, 0, _inset, _inset),
              child: LayoutBuilder(
                builder: (context, constraints) {
                  _width = constraints.maxWidth;
                  return SizedBox(
                    key: _page,
                    height: _height(context),
                    child: problem == null
                        ? ExcludeSemantics(child: _content(context))
                        : _Problem(
                            text: chatVisualProblemText(problem),
                            onRetry: problem == ChatVisualProblem.outdatedHost
                                ? null
                                : _retry,
                          ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }

  double _height(BuildContext context) {
    final measured = _visuals.height(_key(context));
    final height = measured == null
        ? widget.visual.heightAt(_width)
        : widget.visual.clampHeight(measured);
    return math.min(height, _maxInlineHeight);
  }

  Widget _content(BuildContext context) {
    final html = _html;
    final snapshot = _visuals.snapshot(_key(context));
    return ClipRect(
      child: IgnorePointer(
        child: Stack(
          fit: StackFit.expand,
          children: [
            if (snapshot != null && !_painted)
              Image.memory(
                snapshot,
                fit: BoxFit.fitWidth,
                alignment: Alignment.topCenter,
                gaplessPlayback: true,
              ),
            if (_live && html != null)
              ArtifactWebView(
                html: html,
                title: widget.visual.title,
                network: ArtifactNetwork.cdn,
                inline: true,
                onState: _stateChanged,
                onStopped: () =>
                    setState(() => _problem = ChatVisualProblem.damaged),
                onSnapshot: (bytes) =>
                    _visuals.keepSnapshot(_key(context), bytes),
              ),
          ],
        ),
      ),
    );
  }
}

class _Problem extends StatelessWidget {
  const _Problem({required this.text, required this.onRetry});

  final String text;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) => Center(
    child: SingleChildScrollView(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            text,
            textAlign: TextAlign.center,
            style: AppTypography.bodySmall.copyWith(
              color: AppColors.of(context).foregroundSecondary,
            ),
          ),
          if (onRetry case final onRetry?)
            CanopyButton(
              label: 'Try again',
              variant: CanopyButtonVariant.inline,
              onPressed: onRetry,
            ),
        ],
      ),
    ),
  );
}

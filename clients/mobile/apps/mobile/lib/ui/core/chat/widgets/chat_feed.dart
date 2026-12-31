import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/overlay-action/canopy_overlay_action.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/ui/core/chat/view_models/transcript_projection.dart';
import 'package:mobile/ui/core/chat/view_models/response_action_target.dart';

import 'package:mobile/ui/core/chat/widgets/head_change_anchor.dart';
import 'package:mobile/ui/core/chat/widgets/latest_first_scroll_controller.dart';
import 'package:mobile/ui/core/chat/widgets/row_widget_cache.dart';
import 'package:mobile/ui/core/chat/widgets/feed_items_cache.dart';
import 'package:mobile/ui/core/chat/widgets/chat_transcript_row.dart';
import 'package:mobile/ui/core/chat/widgets/chat_transcript_landing.dart';

class ChatFeed extends StatefulWidget {
  const ChatFeed({
    super.key,
    required this.chatId,
    required this.messages,
    required this.rows,
    required this.onToggleTurn,
    this.onLoadOlder,
    this.loadingOlder = false,
    this.trailing = const [],
    this.turnFooters = const {},
    this.bottomActionInset = 0,
    this.topContentInset = 0,
    this.controller,
    this.onResend,
    this.canResend,
    this.onDiscard,
    this.onForkResponse,
    this.forkEnabled = true,
  });

  final String chatId;
  final List<ChatMessage> messages;
  final ValueChanged<String> onToggleTurn;

  final VoidCallback? onLoadOlder;

  final bool loadingOlder;

  final List<Widget> trailing;

  final Map<String, Widget> turnFooters;

  final double bottomActionInset;

  final double topContentInset;

  @visibleForTesting
  final ScrollController? controller;

  final ValueChanged<String>? onResend;

  final bool Function(ChatMessage)? canResend;

  final ValueChanged<String>? onDiscard;

  final ForkResponse? onForkResponse;
  final bool forkEnabled;

  final List<TranscriptRow> Function(Set<String> footerTurns) rows;

  @override
  State<ChatFeed> createState() => _ChatFeedState();
}

class _PrependAnchorKeeper extends StatefulWidget {
  const _PrependAnchorKeeper({
    required super.key,
    required this.keepAlive,
    required this.child,
  });

  final bool keepAlive;
  final Widget child;

  @override
  State<_PrependAnchorKeeper> createState() => _PrependAnchorKeeperState();
}

class _PrependAnchorKeeperState extends State<_PrependAnchorKeeper>
    with AutomaticKeepAliveClientMixin {
  @override
  bool get wantKeepAlive => widget.keepAlive;

  @override
  void didUpdateWidget(_PrependAnchorKeeper oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.keepAlive != widget.keepAlive) updateKeepAlive();
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    return widget.child;
  }
}

class _ChatFeedState extends State<ChatFeed> {
  static const double _latestContentSlack = 24;

  static const double _landedSlack = 0.5;

  static const int _latestLandingPasses = 4;

  late final ScrollController _controller =
      widget.controller ??
      LatestFirstScrollController(landedSlack: _landedSlack);
  late final bool _ownsController = widget.controller == null;
  final RowWidgetCache _rowWidgets = RowWidgetCache();
  final FeedItemsCache _items = FeedItemsCache();
  final Map<String, GlobalKey> _messageAnchorKeys = {};
  bool _showScrollToBottom = false;
  bool _scrollToBottomScheduled = false;
  bool _scheduledLandingForce = false;
  bool _landingInProgress = false;
  int _landingGeneration = 0;

  bool _awaitingFirstLanding = true;
  bool _followJumpDeferred = false;
  bool _metricsRefreshScheduled = false;
  bool _loadOlderArmed = true;
  bool _followingLatest = true;
  bool _animatingToLatest = false;
  final HeadChangeAnchor _prependAnchor = HeadChangeAnchor();
  int? _prependMessageCount;
  String? _prependFirstMessageId;

  @override
  void initState() {
    super.initState();
    _controller.addListener(_handleScroll);
    _scheduleScrollToBottom(force: true);
  }

  @override
  void didUpdateWidget(ChatFeed oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.chatId != widget.chatId) {
      _loadOlderArmed = true;
      _followingLatest = true;
      _animatingToLatest = false;
      _followJumpDeferred = false;
      _clearPrependAnchor();
      _awaitingFirstLanding = true;
      _scheduleScrollToBottom(force: true);
      return;
    }

    final transcriptHydrated =
        oldWidget.messages.isEmpty && widget.messages.isNotEmpty;
    if (transcriptHydrated) {
      _followingLatest = true;
      _followJumpDeferred = false;
      _awaitingFirstLanding = true;
      _scheduleScrollToBottom(force: true);
    }

    final historyWasPrepended =
        _prependMessageCount != null &&
        widget.messages.length > _prependMessageCount! &&
        widget.messages.first.messageId != _prependFirstMessageId;
    final headReplaced =
        !historyWasPrepended &&
        !transcriptHydrated &&
        !_followingLatest &&
        oldWidget.messages.isNotEmpty &&
        widget.messages.isNotEmpty &&
        oldWidget.messages.first.messageId != widget.messages.first.messageId;
    if (historyWasPrepended) {
      _prependMessageCount = null;
      _prependFirstMessageId = null;
      _anchorAcrossHeadChange(oldWidget.messages);
    } else if (headReplaced) {
      _anchorAcrossHeadChange(oldWidget.messages);
    } else if (oldWidget.loadingOlder &&
        !widget.loadingOlder &&
        _prependMessageCount != null) {
      _loadOlderArmed = true;
      _clearPrependAnchor();
    }

    if (!transcriptHydrated && !historyWasPrepended && _followingLatest) {
      _scheduleScrollToBottom();
    }
    _scheduleMetricsRefresh();
  }

  @override
  void dispose() {
    _controller.removeListener(_handleScroll);
    if (_ownsController) _controller.dispose();
    super.dispose();
  }

  void _handleScroll() {
    if (!_controller.hasClients) return;
    final position = _controller.position;
    _updateScrollAffordance();
    final loadOlderThreshold = position.minScrollExtent + 200;
    if (position.pixels > loadOlderThreshold) {
      _loadOlderArmed = true;
    }
    if (position.maxScrollExtent > 0 &&
        position.pixels <= loadOlderThreshold &&
        _loadOlderArmed &&
        widget.messages.isNotEmpty &&
        widget.onLoadOlder != null) {
      _loadOlderArmed = false;
      _prependMessageCount = widget.messages.length;
      _prependFirstMessageId = widget.messages.first.messageId;
      widget.onLoadOlder!();
    }
  }

  void _updateScrollAffordance() {
    if (!_controller.hasClients) return;
    final shouldShow = !_isAtBottom;
    if (shouldShow != _showScrollToBottom) {
      setState(() => _showScrollToBottom = shouldShow);
    }
  }

  void _scrollToBottom() {
    if (!_controller.hasClients) return;
    _followingLatest = true;
    if (_animatingToLatest) return;
    _clearPrependAnchor();
    unawaited(_animateToLatest());
  }

  Future<void> _animateToLatest() async {
    _animatingToLatest = true;
    try {
      await _controller.animateTo(
        _controller.position.maxScrollExtent,
        duration: const Duration(milliseconds: 250),
        curve: Curves.easeOut,
      );
    } finally {
      _animatingToLatest = false;
      if (mounted && _followingLatest) {
        _scheduleScrollToBottom();
      }
    }
  }

  bool get _isAtBottom {
    if (!_controller.hasClients) return true;
    final position = _controller.position;
    return position.maxScrollExtent - position.pixels <= _latestContentSlack;
  }

  void _scheduleScrollToBottom({bool force = false}) {
    if (force) {
      if (_controller case final LatestFirstScrollController controller) {
        controller.landOnLatestInNextLayout();
      }
      _landingGeneration += 1;
      _landingInProgress = false;
    } else if (_landingInProgress) {
      return;
    }
    if (_scrollToBottomScheduled) {
      _scheduledLandingForce = _scheduledLandingForce || force;
      return;
    }
    _scrollToBottomScheduled = true;
    _scheduledLandingForce = force;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _scrollToBottomScheduled = false;
      final landingForce = _scheduledLandingForce;
      _scheduledLandingForce = false;
      if (!mounted) return;
      if (!_controller.hasClients) {
        _revealTranscript();
        return;
      }
      if (!_followingLatest) {
        _revealTranscript();
        return;
      }
      if (_animatingToLatest) {
        _revealTranscript();
        return;
      }
      if (!landingForce && _controller.position.isScrollingNotifier.value) {
        _followJumpDeferred = true;
        _revealTranscript();
        return;
      }
      final generation = ++_landingGeneration;
      _landingInProgress = true;
      _landOnLatest(
        _latestLandingPasses,
        force: landingForce,
        generation: generation,
      );
    });
  }

  void _landOnLatest(
    int remainingPasses, {
    required bool force,
    required int generation,
    double? previousExtent,
  }) {
    if (generation != _landingGeneration || !mounted) return;
    if (!_controller.hasClients) {
      _finishLanding(generation);
      return;
    }
    if (!_followingLatest) {
      _finishLanding(generation);
      return;
    }
    final position = _controller.position;
    if (!force && position.isScrollingNotifier.value) {
      _followJumpDeferred = true;
      _finishLanding(generation);
      return;
    }
    final extent = position.maxScrollExtent;
    final landed = (position.pixels - extent).abs() <= _landedSlack;
    final extentStable =
        previousExtent != null &&
        (previousExtent - extent).abs() <= _landedSlack;
    if (!landed || (force && position.isScrollingNotifier.value)) {
      _controller.jumpTo(extent);
    }
    _updateScrollAffordance();
    if ((landed && extentStable) || remainingPasses <= 0) {
      _finishLanding(generation);
      return;
    }
    WidgetsBinding.instance.addPostFrameCallback(
      (_) => _landOnLatest(
        remainingPasses - 1,
        force: force,
        generation: generation,
        previousExtent: extent,
      ),
    );
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  void _finishLanding(int generation) {
    if (generation != _landingGeneration) return;
    _landingInProgress = false;
    _revealTranscript();
  }

  void _revealTranscript() {
    if (!_awaitingFirstLanding) return;
    setState(() => _awaitingFirstLanding = false);
    const ChatTranscriptLanded().dispatch(context);
  }

  void _scheduleMetricsRefresh() {
    if (_metricsRefreshScheduled) return;
    _metricsRefreshScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _metricsRefreshScheduled = false;
      if (!mounted) return;
      _updateScrollAffordance();
    });
  }

  void _schedulePrependAnchorRestore() {
    if (_prependAnchor.restoreScheduled) return;
    final anchorMessageId = _prependAnchor.messageId;
    final viewportOffset = _prependAnchor.viewportOffset;
    final oldPixels = _prependAnchor.pixels;
    final oldMaxScrollExtent = _prependAnchor.maxScrollExtent;
    if (anchorMessageId == null ||
        viewportOffset == null ||
        oldPixels == null ||
        oldMaxScrollExtent == null) {
      _clearPrependAnchor();
      return;
    }
    _prependAnchor.restoreScheduled = true;
    final anchorVersion = _prependAnchor.version;
    var approximatedAnchor = false;
    void restoreAnchor(Duration _, int remainingPasses) {
      if (anchorVersion != _prependAnchor.version) return;
      if (!mounted || !_controller.hasClients) {
        _prependAnchor.restoreScheduled = false;
        return;
      }
      if (!approximatedAnchor) {
        approximatedAnchor = true;
        final position = _controller.position;
        final addedExtent = position.maxScrollExtent - oldMaxScrollExtent;
        _controller.jumpTo(
          (oldPixels + addedExtent).clamp(
            position.minScrollExtent,
            position.maxScrollExtent,
          ),
        );
      }
      final anchorContext = _messageAnchorKeys[anchorMessageId]?.currentContext;
      final anchor = anchorContext?.findRenderObject();
      if (anchor != null && anchor.attached && _isLaidOutSliverChild(anchor)) {
        final position = _controller.position;
        final viewport = RenderAbstractViewport.of(anchor);
        final rowOffset = viewport.getOffsetToReveal(anchor, 0).offset;
        final currentViewportOffset = rowOffset - position.pixels;
        _controller.jumpTo(
          (position.pixels + currentViewportOffset - viewportOffset).clamp(
            position.minScrollExtent,
            position.maxScrollExtent,
          ),
        );
        _updateScrollAffordance();
      }
      if (remainingPasses > 0) {
        WidgetsBinding.instance.addPostFrameCallback(
          (elapsed) => restoreAnchor(elapsed, remainingPasses - 1),
        );
      } else {
        _prependAnchor.restoreScheduled = false;
        if (mounted) {
          setState(_clearPrependAnchor);
        }
      }
    }

    WidgetsBinding.instance.addPostFrameCallback(
      (elapsed) => restoreAnchor(elapsed, 3),
    );
  }

  bool _isLaidOutSliverChild(RenderObject anchor) {
    RenderObject? current = anchor;
    while (current != null) {
      final parentData = current.parentData;
      if (parentData is SliverMultiBoxAdaptorParentData) {
        return !parentData.keptAlive && parentData.layoutOffset != null;
      }
      current = current.parent;
    }
    return false;
  }

  void _anchorAcrossHeadChange(List<ChatMessage> previousMessages) {
    final position = _controller.hasClients ? _controller.position : null;
    _prependAnchor.captureAcrossChange(
      scroll: position == null
          ? null
          : (
              pixels: position.pixels,
              maxScrollExtent: position.maxScrollExtent,
              viewportExtent: position.viewportDimension,
            ),
      currentIds: [for (final message in widget.messages) message.messageId],
      previousIds: [for (final message in previousMessages) message.messageId],
      layoutOf: _laidOutRow,
    );
    _schedulePrependAnchorRestore();
  }

  ({double top, double height})? _laidOutRow(String messageId) {
    final context = _messageAnchorKeys[messageId]?.currentContext;
    final renderObject = context?.findRenderObject();
    if (renderObject is! RenderBox ||
        !renderObject.attached ||
        !_isLaidOutSliverChild(renderObject)) {
      return null;
    }
    final viewport = RenderAbstractViewport.of(renderObject);
    final rowOffset = viewport.getOffsetToReveal(renderObject, 0).offset;
    return (
      top: rowOffset - _controller.position.pixels,
      height: renderObject.size.height,
    );
  }

  void _clearPrependAnchor() {
    _prependAnchor.clear();
    _prependMessageCount = null;
    _prependFirstMessageId = null;
  }

  bool _handleScrollNotification(ScrollNotification notification) {
    if (notification.depth != 0) return false;
    if (notification is ScrollStartNotification &&
        notification.dragDetails != null) {
      _animatingToLatest = false;
      _loadOlderArmed = true;
      _followingLatest = _isAtBottom;
    } else if (notification is ScrollUpdateNotification ||
        notification is ScrollEndNotification) {
      if (_animatingToLatest) return false;
      _followingLatest = _isAtBottom;
      if (notification is ScrollEndNotification && _followJumpDeferred) {
        _followJumpDeferred = false;
        if (_followingLatest) _scheduleScrollToBottom();
      }
    }
    return false;
  }

  void _handlePointerDown(PointerDownEvent event) {
    if (!_controller.hasClients || _isAtBottom) return;
    _followingLatest = false;
    if (_animatingToLatest) {
      _animatingToLatest = false;
      _controller.jumpTo(_controller.position.pixels);
    }
  }

  bool _handleScrollMetricsNotification(
    ScrollMetricsNotification notification,
  ) {
    if (notification.depth != 0) return false;
    if (_followingLatest) {
      _scheduleScrollToBottom();
    } else {
      _scheduleMetricsRefresh();
    }
    return false;
  }

  Widget _buildRow(TranscriptRow row) {
    switch (row) {
      case TranscriptResponseActionsRow():
        return ChatTranscriptRow(
          key: ValueKey(row.key),
          row: row,
          onFork: widget.onForkResponse,
          forkEnabled: widget.forkEnabled,
        );
      case TranscriptMessageRow(:final message):
        final canResend =
            widget.onResend != null &&
            (widget.canResend?.call(message) ?? true);
        return _anchoredRow(
          row,
          row.key,
          message.messageId,
          () => ChatTranscriptRow(
            row: row,
            onResend: canResend
                ? (messageId) => widget.onResend?.call(messageId)
                : null,
            onDiscard: widget.onDiscard == null
                ? null
                : (messageId) => widget.onDiscard?.call(messageId),
          ),
          actions: (canResend, widget.onDiscard != null),
        );
      case TranscriptRunRow(anchorMessageId: final anchorId?):
        return _anchoredRow(row, row.key, anchorId, () => _toggleRow(row));
      case TranscriptTurnFooterRow(:final turnKey):
        return KeyedSubtree(
          key: ValueKey(row.key),
          child: widget.turnFooters[turnKey] ?? const SizedBox.shrink(),
        );
      default:
        final key = row.key;
        if (key == null) return _toggleRow(row);
        return _rowWidgets.obtain(
          key,
          row,
          () => KeyedSubtree(key: ValueKey(key), child: _toggleRow(row)),
        );
    }
  }

  Widget _anchoredRow(
    TranscriptRow row,
    String key,
    String messageId,
    Widget Function() build, {
    Object? actions,
  }) {
    final anchorKey = _messageAnchorKeys.putIfAbsent(messageId, GlobalKey.new);
    final keepAlive = messageId == _prependAnchor.messageId;
    return _rowWidgets.obtain(
      key,
      (row, anchorKey, keepAlive, actions),
      () => KeyedSubtree(
        key: ValueKey(key),
        child: _PrependAnchorKeeper(
          key: anchorKey,
          keepAlive: keepAlive,
          child: build(),
        ),
      ),
    );
  }

  Widget _toggleRow(TranscriptRow row) =>
      ChatTranscriptRow(row: row, onToggle: (key) => widget.onToggleTurn(key));

  @override
  Widget build(BuildContext context) {
    _messageAnchorKeys.removeWhere(
      (messageId, key) =>
          messageId != _prependAnchor.messageId && key.currentContext == null,
    );
    final changed = _items.update(
      rows: widget.rows(widget.turnFooters.keys.toSet()),
      trailing: widget.trailing,
      loadingOlder: widget.loadingOlder,
      topInset: widget.topContentInset,
    );
    final items = _items.items;
    final builderIndexByKey = _items.indexByKey;
    if (changed) _rowWidgets.retainWhere(builderIndexByKey.containsKey);

    return Stack(
      children: [
        ChatTranscriptLandingGate(
          landed: !_awaitingFirstLanding,
          child: NotificationListener<ScrollMetricsNotification>(
            onNotification: _handleScrollMetricsNotification,
            child: NotificationListener<ScrollNotification>(
              onNotification: _handleScrollNotification,
              child: Listener(
                onPointerDown: _handlePointerDown,
                child: ListView.builder(
                  key: const ValueKey('remote-chat-transcript'),
                  controller: _controller,
                  padding: EdgeInsets.fromLTRB(
                    12,
                    0,
                    12,
                    8 + widget.bottomActionInset,
                  ),
                  itemCount: items.length,
                  findChildIndexCallback: (key) => key is ValueKey<String>
                      ? builderIndexByKey[key.value]
                      : null,
                  itemBuilder: (context, index) {
                    final item = items[index];
                    return switch (item) {
                      FeedRowItem(:final row) => _buildRow(row),
                      TrailingItem(:final child) => child,
                      HistoryLoadingItem() => const Padding(
                        key: ValueKey('transcript-history-loading'),
                        padding: EdgeInsets.symmetric(vertical: 12),
                        child: Center(child: LoadingSpinner(size: 14)),
                      ),
                      TopInsetSpacerItem(:final height) => SizedBox(
                        key: const ValueKey('remote-chat-top-inset-space'),
                        height: height,
                      ),
                    };
                  },
                ),
              ),
            ),
          ),
        ),
        Positioned(
          right: CanopyOverlayAction.gutter,
          bottom: widget.bottomActionInset,
          child: AnimatedSwitcher(
            duration: const Duration(milliseconds: 150),
            transitionBuilder: (child, animation) => FadeTransition(
              opacity: animation,
              child: ScaleTransition(scale: animation, child: child),
            ),
            child: _showScrollToBottom
                ? CanopyOverlayAction(
                    key: const ValueKey('remote-chat-scroll-to-bottom'),
                    glyph: CanopyGlyph.chevronDownMedium,
                    label: 'Scroll to latest message',
                    onPressed: _scrollToBottom,
                  )
                : const SizedBox.shrink(),
          ),
        ),
      ],
    );
  }
}

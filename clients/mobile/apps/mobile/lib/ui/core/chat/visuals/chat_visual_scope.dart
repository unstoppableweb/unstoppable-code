import 'package:flutter/widgets.dart';
import 'package:mobile/data/models/chat_visual.dart';
import 'package:mobile/ui/core/chat/visuals/live_visuals.dart';

typedef OpenChatVisual = void Function(BuildContext context, ChatVisual visual);

class ChatVisualCover extends InheritedWidget {
  const ChatVisualCover({
    super.key,
    required this.covered,
    required super.child,
  });

  final bool covered;

  static bool _of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<ChatVisualCover>()?.covered ??
      false;

  @override
  bool updateShouldNotify(ChatVisualCover old) => old.covered != covered;
}

class ChatVisualScope extends StatefulWidget {
  const ChatVisualScope({
    super.key,
    required this.enabled,
    required this.source,
    required this.online,
    required this.onOpen,
    required this.child,
  });

  final bool enabled;
  final ChatVisualSource source;
  final bool online;
  final OpenChatVisual onOpen;
  final Widget child;

  static ChatVisuals? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<_Scope>()?.visuals;

  @override
  State<ChatVisualScope> createState() => _ChatVisualScopeState();
}

class _ChatVisualScopeState extends State<ChatVisualScope> {
  final _live = LiveVisuals();

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final covered =
        !TickerMode.valuesOf(context).enabled ||
        !Visibility.of(context) ||
        ChatVisualCover._of(context);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _live.covered = covered;
    });
  }

  @override
  Widget build(BuildContext context) => _Scope(
    visuals: widget.enabled
        ? (
            source: widget.source,
            online: widget.online,
            onOpen: widget.onOpen,
            live: _live,
          )
        : null,
    child: NotificationListener<ScrollMetricsNotification>(
      onNotification: _metricsChanged,
      child: widget.child,
    ),
  );

  bool _metricsChanged(ScrollMetricsNotification notification) {
    final position = Scrollable.maybeOf(notification.context)?.position;
    if (position?.isScrollingNotifier.value == false) _live.rebalance();
    return false;
  }
}

typedef ChatVisuals = ({
  ChatVisualSource source,
  bool online,
  OpenChatVisual onOpen,
  LiveVisuals live,
});

class _Scope extends InheritedWidget {
  const _Scope({required this.visuals, required super.child});

  final ChatVisuals? visuals;

  @override
  bool updateShouldNotify(_Scope old) => old.visuals != visuals;
}

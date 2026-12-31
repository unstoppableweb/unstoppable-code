import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/core/chat/visuals/chat_visual_scope.dart';
import 'package:mobile/ui/core/chat/visuals/chat_visual_viewer.dart';
import 'package:mobile/ui/features/device_link/computer_connect/chat_feed_model.dart';

class ComputerChatVisuals extends StatelessWidget {
  const ComputerChatVisuals({
    super.key,
    required this.feed,
    required this.online,
    required this.child,
  });

  final ComputerChatFeed feed;
  final bool online;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final shown = ArtifactsScope.maybeOf(context) != null;
    feed.showVisuals(shown);
    return ChatVisualScope(
      enabled: shown,
      source: feed.visuals,
      online: online,
      onOpen: (context, visual) => unawaited(
        Navigator.of(
          context,
        ).push(ChatVisualViewer.route(visual, feed.visuals)),
      ),
      child: child,
    );
  }
}

import 'package:flutter/widgets.dart';
import 'package:mobile/data/models/chat_content.dart';

class ChatContentScope extends InheritedWidget {
  const ChatContentScope({
    super.key,
    required this.source,
    this.online = true,
    required super.child,
  });

  final ChatContentSource source;
  final bool online;

  static ChatContentSource? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<ChatContentScope>()?.source;

  static bool onlineOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<ChatContentScope>()?.online ??
      false;

  @override
  bool updateShouldNotify(ChatContentScope old) =>
      old.source != source || old.online != online;
}

String chatContentProblemText(ChatContentProblem problem, String subject) =>
    switch (problem) {
      ChatContentProblem.outdatedHost =>
        'Update the app on your computer to see this.',
      ChatContentProblem.offline => 'Connect to your computer to see this.',
      ChatContentProblem.unavailable =>
        "This $subject isn't available any more.",
      ChatContentProblem.damaged => "This $subject didn't load correctly.",
    };

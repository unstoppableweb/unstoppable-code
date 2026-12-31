final class ResponseActionTarget {
  const ResponseActionTarget({
    required this.chatId,
    required this.turnKey,
    required this.atMessageId,
  });

  final String chatId;
  final String turnKey;
  final String atMessageId;
}

typedef ForkResponse = Future<void> Function(ResponseActionTarget target);

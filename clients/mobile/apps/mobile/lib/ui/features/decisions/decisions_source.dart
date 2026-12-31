import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/widgets.dart';

typedef DecisionBot = ({
  String name,
  BotGlyphView? glyph,
  void Function(BuildContext context)? openChat,
});

abstract interface class DecisionsSource implements Listenable {
  String get computerName;
  DecisionsSupport get support;

  int? get session;
  int get changes;

  DecisionBot? bot(String botId);
  Future<void> reconnect();

  String requestKey();
  Future<DecisionsOutcome> list({required bool closed});
  Future<DecisionAnswerOutcome> answer(DecisionAnswerRequest request);
  Future<DecisionFileOutcome> readFile({
    required String botId,
    required String decisionId,
    required String path,
  });
}

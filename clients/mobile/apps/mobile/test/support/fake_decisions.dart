import 'fake_desktop_computer.dart';

const fakeBotId = 'bot_01hzy3v9k4d2n8q6r5t7w1x0ab';

String fakeDecisionId(int number) =>
    'bot_decision_00000000-0000-4000-8000-${'$number'.padLeft(12, '0')}';

Map<String, Object?> fakeQuestion(
  String id,
  String prompt,
  List<(String, String, String?)> options,
) => {
  'id': id,
  'prompt': prompt,
  'options': [
    for (final (index, (optionId, label, detail)) in options.indexed)
      {
        'id': optionId,
        'label': label,
        'detail': ?detail,
        if (index == 0) 'recommended': true,
      },
  ],
};

Map<String, Object?> fakeDecision(
  int number,
  String title, {
  String botId = 'app_advisor',
  String state = 'open',
  Duration waited = const Duration(hours: 2),
  String summary = 'The export job needs a storage region before it can run.',
  String blocks = 'Nightly exports for every workspace.',
  String recommendation = 'Keep exports in the region the workspace uses.',
  String context = 'Exports currently fail for workspaces outside the US.',
  List<Map<String, Object?>>? questions,
  List<Map<String, Object?>> artifacts = const [],
  Map<String, Object?>? ticket,
  DateTime? now,
}) {
  final at = now ?? DateTime.now();
  return {
    'decisionId': fakeDecisionId(number),
    'botId': botId,
    'state': state,
    'revision': 1,
    'content': {
      'title': title,
      'summary': summary,
      'blocks': blocks,
      'context': context,
      'recommendation': recommendation,
      'questions':
          questions ??
          [
            fakeQuestion('region', 'Where should exports be stored?', [
              ('same', 'The workspace region', 'No data leaves its region.'),
              ('us', 'Always in the US', null),
            ]),
          ],
      'artifacts': artifacts,
      'links': {'ticket': ?ticket},
    },
    'openedAt': at.subtract(waited).toUtc().toIso8601String(),
    'waitedMs': waited.inMilliseconds,
    'answers': <Object?>[],
  };
}

typedef FakeAnswerReply =
    Object? Function(Map<String, dynamic> request, Object? Function() record);

final class FakeDecisions {
  FakeDecisions(List<Map<String, Object?>> decisions)
    : decisions = {
        for (final decision in decisions)
          decision['decisionId']! as String: decision,
      };

  final Map<String, Map<String, Object?>> decisions;
  final files = <String, (String, String)>{};
  final requests = <Map<String, dynamic>>[];
  final _recorded = <Object?, Object?>{};
  String listing = 'ok';
  int closedReads = 0;
  FakeAnswerReply? onAnswer;

  Map<String, Object? Function(List<Object?> args)> get answers => {
    'bots:decisions:list': (args) => _list(args.single! as Map),
    'bots:decisions:answer': (args) =>
        _answer((args.single! as Map).cast<String, dynamic>()),
    'bots:decisions:read-artifact': (args) => _read(args.single! as Map),
    'bots:list': (_) => {
      'bots': [
        {'botId': 'app_advisor', 'primaryChatId': null},
        {
          'botId': fakeBotId,
          'name': 'Release captain',
          'primaryChatId': 'chat-release',
        },
      ],
      'orchestrator': <String, Object?>{},
    },
  };

  Object? _list(Map<Object?, Object?> request) {
    if (listing != 'ok') return {'kind': listing};
    final closed = request['status'] == 'closed';
    if (closed) closedReads++;
    return {
      'kind': 'ok',
      'decisions': [
        for (final decision in decisions.values)
          if (const {
                'answered',
                'withdrawn',
                'replaced',
              }.contains(decision['state']) ==
              closed)
            decision,
      ],
    };
  }

  Object? _answer(Map<String, dynamic> request) {
    requests.add(request);
    Object? record() =>
        _recorded.putIfAbsent(request['requestKey'], () => _record(request));
    return onAnswer?.call(request, record) ?? record();
  }

  Object? _record(Map<String, dynamic> request) {
    final decision = decisions[request['decisionId']];
    if (decision == null) {
      return {
        'kind': 'refused',
        'reason': 'decision_not_found',
        'decision': null,
      };
    }
    if (decision['revision'] != request['expectedRevision']) {
      return {
        'kind': 'refused',
        'reason': 'revision_conflict',
        'decision': decision,
      };
    }
    final answer = request['answer'] as Map<String, dynamic>;
    final revision = (decision['revision']! as int) + 1;
    final at = DateTime.now().toUtc().toIso8601String();
    final next = {
      ...decision,
      'revision': revision,
      'state': switch (answer['kind']) {
        'hold' => 'held',
        'snooze' => 'open',
        _ => 'answered',
      },
      if (answer['kind'] == 'snooze') 'snoozedUntil': answer['until'],
      if ('${answer['kind']}'.startsWith('approve')) 'closedAt': at,
      'answers': [
        ...decision['answers']! as List<Object?>,
        {
          'answer': answer,
          'answeredAt': at,
          'revision': revision,
          'delivery': {'state': 'delivered', 'at': at},
        },
      ],
    };
    decisions[request['decisionId'] as String] = next;
    return {'kind': 'ok', 'decision': next, 'delivery': 'delivered'};
  }

  Object? _read(Map<Object?, Object?> request) =>
      switch (files[request['path']]) {
        (final format, final content) => {
          'kind': 'ok',
          'format': format,
          'content': content,
        },
        null => {'kind': 'unreadable', 'reason': 'not_found'},
      };
}

FakeDesktopComputer fakeDecisionComputer(
  FakeDecisions decisions, {
  Object? support = true,
  bool waitingChat = false,
}) => FakeDesktopComputer(
  answers: {
    ...fakeInventoryAnswers(),
    ...decisions.answers,
    'desktop:session-snapshot': (_) => {
      'workspaces': [
        {'localId': fakeProjectId, 'name': 'acme-app'},
      ],
      'worktrees': [
        {
          'localId': fakeWorktreeId,
          'workspaceLocalId': fakeProjectId,
          'branch': 'feature/auth',
        },
      ],
      'chatSummaries': [
        for (final (id, title, at) in [
          ('chat-cleanup', 'Widget test cleanup', '2026-12-12T09:00:00.000Z'),
          ('chat-pkce', 'PKCE implementation', '2026-12-12T08:00:00.000Z'),
        ])
          {
            'chatId': id,
            'scope': 'worktree',
            'workspaceLocalId': fakeProjectId,
            'worktreeLocalId': fakeWorktreeId,
            'title': title,
            'lastMessageAt': at,
            'awaitingApproval': waitingChat && id == 'chat-pkce',
          },
      ],
    },
  },
  features: {'botDecisions': ?support},
);

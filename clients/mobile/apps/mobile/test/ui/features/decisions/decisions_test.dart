import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/data/services/push_messaging.dart';
import 'package:mobile/services/delivered_decision_alerts.dart';
import 'package:mobile/services/push_message_coordinator.dart';
import 'package:mobile/ui/core/navigation/home_decisions_destination.dart';
import 'package:mobile/ui/features/decisions/decision_card.dart';
import 'package:mobile/ui/features/device_link/computer_connect/home_needs_you.dart';
import 'package:mobile/ui/features/device_link/computer_connect/home_title.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/home_tab_controller.dart';
import 'package:mobile/ui/features/home/views/home_shell.dart';
import 'package:provider/provider.dart';

import '../../../support/fake_decisions.dart';
import '../../../support/fake_desktop_computer.dart';
import '../../../support/home_shell_host.dart';
import '../../../support/reduced_motion.dart';
import '../../../support/rust_test_computer.dart';

final _first = fakeDecisionId(1);
final _second = fakeDecisionId(2);

Finder _key(String value) => find.byKey(ValueKey(value));

Future<void> _until(WidgetTester tester, bool Function() done) async {
  for (var i = 0; i < 400 && !done(); i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 5)),
    );
    await tester.pump(const Duration(milliseconds: 5));
  }
  expect(done(), isTrue, reason: 'the awaited state never came');
}

Future<void> _quiet(WidgetTester tester) async {
  for (var i = 0; i < 12; i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 10)),
    );
    await tester.pump(const Duration(milliseconds: 30));
  }
}

Future<void> _show(WidgetTester tester, Finder finder) async {
  await _until(tester, () => finder.evaluate().isNotEmpty);
  await _quiet(tester);
}

final class _Phone {
  _Phone(
    this.tester,
    this.decisions,
    this.computer,
    this.rust,
    this.coordinator,
  );

  final WidgetTester tester;
  final FakeDecisions decisions;
  final FakeDesktopComputer computer;
  final RustTestComputer rust;
  final PushMessageCoordinator coordinator;

  static Future<_Phone> start(
    WidgetTester tester, {
    List<Map<String, Object?>>? open,
    Object? support = true,
    String listing = 'ok',
    bool waitingChat = false,
    String? launchedFrom,
  }) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final decisions = FakeDecisions(
      open ??
          [
            fakeDecision(1, 'Where do exports go?'),
            fakeDecision(
              2,
              'Rename the tab?',
              waited: const Duration(minutes: 5),
            ),
          ],
    )..listing = listing;
    final computer = fakeDecisionComputer(
      decisions,
      support: support,
      waitingChat: waitingChat,
    );
    final rust = (await tester.runAsync(
      () => RustTestComputer.connect(computer),
    ))!;
    final messaging = FakePushMessaging();
    if (launchedFrom != null) {
      messaging.initialMessage = _alert(rust, launchedFrom);
    }
    final coordinator = PushMessageCoordinator(messaging: messaging);
    await coordinator.start();
    final phone = _Phone(tester, decisions, computer, rust, coordinator);
    addTearDown(() async {
      await tester.runAsync(rust.dispose);
      await computer.dispose();
    });
    await tester.pumpWidget(
      HomeShellHost(rust: rust, coordinator: coordinator),
    );
    await _show(
      tester,
      launchedFrom == null
          ? find.text('PKCE implementation')
          : _key('decision-title'),
    );
    return phone;
  }

  static PushMessage _alert(RustTestComputer rust, String decisionId) =>
      PushMessage(
        data: {
          'type': 'bot_decision',
          'decisionId': decisionId,
          'computerId': rust.computerId,
        },
      );

  Future<void> tapAlert(String decisionId) async {
    coordinator.requestOpen(_alert(rust, decisionId));
    await _quiet(tester);
  }

  Future<void> close() async {
    await tester.pumpWidget(const SizedBox.shrink());
    await _quiet(tester);
  }

  int get needsYou =>
      tester.widget<HomeTitle>(find.byType(HomeTitle)).needsYouCount;

  Future<void> tap(Finder finder) async {
    await tester.ensureVisible(finder);
    await tester.pump();
    await tester.tap(finder);
    await _quiet(tester);
  }

  void select(HomeTab tab) => tester
      .element(find.byType(HomeShell))
      .read<HomeTabController>()
      .select(tab);

  Future<void> openMenu() async {
    await tester.dragFrom(const Offset(4, 400), const Offset(330, 0));
    await _quiet(tester);
  }

  Future<void> openDecision(String id) async {
    await tap(_key('home-needs-you-$id'));
    await _show(tester, _key('decision-title'));
  }

  String get title => tester.widget<Text>(_key('decision-title')).data!;

  CanopyButton get approve =>
      tester.widget<CanopyButton>(_key('decision-approve'));

  Future<void> answerFirst() async {
    await openDecision(_first);
    await tap(_key('decision-approve'));
  }

  Future<void> sendWindowEnds() async {
    await tester.pump(const Duration(seconds: 6));
    await _quiet(tester);
  }
}

void main() {
  useReducedMotion();

  testWidgets('waiting decisions take the Home cards and the menu row, and a '
      'waiting chat leads Recent', (tester) async {
    final phone = await _Phone.start(
      tester,
      waitingChat: true,
      open: [
        fakeDecision(1, 'Where do exports go?'),
        fakeDecision(2, 'Rename the tab?', waited: const Duration(hours: 1)),
        fakeDecision(3, 'Ship today?', waited: const Duration(minutes: 5)),
        fakeDecision(4, 'Move the docs?', state: 'held'),
      ],
    );
    await _show(tester, _key('home-needs-you-$_first'));

    expect(find.byType(HomeNeedsYouCard), findsNWidgets(2));
    expect(_key('home-needs-you-$_second'), findsOneWidget);
    expect(phone.needsYou, 4);
    expect(
      tester.getTopLeft(find.text('PKCE implementation')).dy,
      lessThan(tester.getTopLeft(find.text('Widget test cleanup')).dy),
    );

    await phone.openMenu();
    expect(
      find.descendant(of: _key('home-nav-decisions'), matching: find.text('3')),
      findsOneWidget,
    );
    await phone.tap(_key('home-nav-decisions'));
    expect(
      find.descendant(
        of: _key('decisions-computer'),
        matching: find.text('Test computer'),
        matchRoot: true,
      ),
      findsOneWidget,
    );
    expect(_key('decision-card-$_first'), findsOneWidget);
    await tester.scrollUntilVisible(
      _key('decision-card-${fakeDecisionId(4)}'),
      200,
      scrollable: find
          .ancestor(
            of: find.byType(DecisionCard).first,
            matching: find.byType(Scrollable),
          )
          .first,
    );
    expect(find.text('On hold'), findsWidgets);
    await phone.close();
  });

  for (final (reason, support, listing, message) in [
    ('an older computer', null, 'ok', 'Update the desktop app'),
    (
      'a computer with the flag off',
      false,
      'off',
      "Decisions aren't available on Test computer",
    ),
    (
      'a computer whose Bots were turned off after it connected',
      true,
      'off',
      "Decisions aren't available on Test computer",
    ),
  ]) {
    testWidgets('$reason keeps today\'s Home and hides the menu row', (
      tester,
    ) async {
      final phone = await _Phone.start(
        tester,
        support: support,
        listing: listing,
        waitingChat: true,
      );
      await _show(tester, find.byType(HomeNeedsYouCard));

      expect(find.byType(HomeNeedsYouCard), findsOneWidget);
      expect(
        find.descendant(
          of: find.byType(HomeNeedsYouCard),
          matching: find.text('PKCE implementation'),
        ),
        findsOneWidget,
      );
      expect(phone.needsYou, 1);
      expect(_key('home-decisions-see-all'), findsNothing);
      await phone.openMenu();
      expect(_key('home-nav-decisions'), findsNothing);
      phone.select(HomeTab.decisions);
      await _quiet(tester);
      expect(find.text(message), findsOneWidget);
      expect(phone.decisions.requests, isEmpty);
      await phone.close();
    });
  }

  testWidgets('a pick that differs replaces an answer that was not sent, and '
      'nothing says sent until the computer confirms', (tester) async {
    final phone = await _Phone.start(tester);
    phone.decisions.onAnswer = (_, _) => {'kind': 'off'};
    await phone.answerFirst();
    await phone.sendWindowEnds();
    await _show(tester, _key('decision-retry'));
    await phone.tap(find.text('Review'));
    expect(phone.title, 'Where do exports go?');
    await phone.tap(_key('decision-option-region-us'));
    expect(_key('decision-retry'), findsNothing);
    await phone.tap(_key('decision-option-region-same'));
    phone.decisions.requests.clear();

    var confirmed = false;
    phone.decisions.onAnswer = (_, record) async {
      while (!confirmed) {
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
      return record();
    };
    expect(phone.approve.label, 'Approve as recommended');
    await phone.tap(_key('decision-option-region-us'));
    expect(phone.approve.label, 'Approve with my changes');
    await phone.tap(_key('decision-option-region-same'));
    expect(phone.approve.label, 'Approve as recommended');
    await phone.tap(_key('decision-option-region-us'));
    await phone.tap(_key('decision-approve'));
    expect(phone.title, 'Rename the tab?');

    await phone.sendWindowEnds();
    expect(find.text('Sending to Test computer'), findsOneWidget);
    expect(find.textContaining('Sent to'), findsNothing);
    final request = phone.decisions.requests.single;
    expect(request['expectedRevision'], 1);
    expect(request['requestKey'], matches(RegExp(r'^[0-9a-f-]{36}$')));
    expect(request['answer'], {
      'kind': 'approve_with_changes',
      'picks': [
        {'questionId': 'region', 'optionId': 'us'},
      ],
    });

    confirmed = true;
    await _show(tester, find.text('Sent to Orchestrator'));
    await phone.close();
    expect(phone.decisions.requests, hasLength(1));
  });

  testWidgets('Undo within five seconds sends nothing', (tester) async {
    final phone = await _Phone.start(tester);
    await phone.answerFirst();
    await tester.pump(const Duration(seconds: 3));
    expect(phone.decisions.requests, isEmpty);

    await phone.tap(_key('decision-undo'));
    expect(phone.title, 'Where do exports go?');
    expect(phone.approve.onPressed, isNotNull);
    await phone.sendWindowEnds();
    expect(phone.decisions.requests, isEmpty);
    await phone.close();
    expect(phone.decisions.requests, isEmpty);
  });

  testWidgets('a double tap answers one decision, and each answer keeps its '
      'own Undo', (tester) async {
    final phone = await _Phone.start(tester);
    await phone.openDecision(_first);
    await tester.tap(_key('decision-approve'));
    await tester.pump(const Duration(milliseconds: 80));
    expect(phone.title, 'Rename the tab?');
    await tester.tap(_key('decision-approve'));
    await tester.pump(const Duration(milliseconds: 600));
    expect(phone.title, 'Rename the tab?');
    expect(_key('decision-undo'), findsOneWidget);

    await phone.tap(_key('decision-hold'));
    expect(phone.decisions.requests, isEmpty);
    expect(_key('decision-undo'), findsNWidgets(2));
    await phone.tap(
      find.descendant(
        of: _key('decision-send-$_first'),
        matching: _key('decision-undo'),
      ),
    );
    await phone.sendWindowEnds();
    final request = phone.decisions.requests.single;
    expect(request['decisionId'], _second);
    expect(request['answer'], {'kind': 'hold'});
    await phone.close();
  });

  testWidgets('a snooze the computer refuses because the decision changed is '
      'not called sent', (tester) async {
    final phone = await _Phone.start(tester);
    await phone.openDecision(_first);
    phone.decisions.decisions[_first]!['revision'] = 2;
    await phone.tap(_key('decision-snooze'));
    await phone.tap(_key('decision-snooze-option-hour'));
    await phone.sendWindowEnds();

    final answer = phone.decisions.requests.single['answer'] as Map;
    expect(answer['kind'], 'snooze');
    expect(
      DateTime.parse(
        answer['until'] as String,
      ).difference(DateTime.now()).inMinutes,
      inInclusiveRange(58, 60),
    );
    await _show(
      tester,
      find.text('This decision changed before your answer was sent.'),
    );
    expect(find.textContaining('Sent to'), findsNothing);
    await phone.close();
  });

  testWidgets('a decision the Bot rewrites while it is open takes no answer '
      'until it is read again', (tester) async {
    final phone = await _Phone.start(tester);
    await phone.openDecision(_first);
    phone.decisions.decisions[_first] = {
      ...fakeDecision(1, 'Where do backups go?'),
      'revision': 2,
    };
    phone.computer.pushChannel('bots:changed');
    await _show(tester, find.text('Where do backups go?'));
    expect(phone.approve.onPressed, isNull);

    await phone.tap(find.text('I read it'));
    expect(_key('decision-updated'), findsNothing);
    await phone.tap(_key('decision-approve'));
    await phone.sendWindowEnds();
    expect(phone.decisions.requests.single['expectedRevision'], 2);
    await phone.close();
  });

  testWidgets('leaving the app sends a pending answer right away', (
    tester,
  ) async {
    final phone = await _Phone.start(tester);
    await phone.answerFirst();
    expect(phone.decisions.requests, isEmpty);

    for (final state in [
      AppLifecycleState.inactive,
      AppLifecycleState.hidden,
      AppLifecycleState.paused,
    ]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await _until(tester, () => phone.decisions.requests.isNotEmpty);
    expect(phone.decisions.requests, hasLength(1));

    for (final state in [
      AppLifecycleState.hidden,
      AppLifecycleState.inactive,
      AppLifecycleState.resumed,
    ]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await _quiet(tester);
    await phone.close();
    expect(phone.decisions.requests, hasLength(1));
  });

  testWidgets('an answer with an unknown outcome that landed is not sent '
      'again', (tester) async {
    final phone = await _Phone.start(tester);
    phone.decisions.onAnswer = (_, record) {
      record();
      return {'kind': 'outcome_unknown'};
    };
    await phone.answerFirst();
    await phone.sendWindowEnds();

    await _show(tester, find.text('Sent to Orchestrator'));
    expect(phone.decisions.requests, hasLength(1));
    await phone.close();
  });

  testWidgets('an answer that lands after the re-read is not reported as '
      'someone else\'s change', (tester) async {
    final phone = await _Phone.start(tester);
    late Object? Function() land;
    phone.decisions.onAnswer = (_, record) {
      land = record;
      return {'kind': 'outcome_unknown'};
    };
    await phone.answerFirst();
    await phone.sendWindowEnds();
    await _show(tester, find.text("Your answer didn't go through."));

    land();
    phone.computer.pushChannel('bots:changed');
    await _show(tester, find.text('Sent to Orchestrator'));
    expect(phone.decisions.requests, hasLength(1));
    await phone.close();
  });

  testWidgets('a decision this app cannot read does not hide the others', (
    tester,
  ) async {
    final phone = await _Phone.start(
      tester,
      open: [
        fakeDecision(1, 'Where do exports go?'),
        {...fakeDecision(2, 'From a newer desktop'), 'state': 'escalated'},
      ],
    );
    await _show(tester, _key('home-needs-you-$_first'));
    phone.select(HomeTab.decisions);
    await _show(tester, _key('decision-card-$_first'));
    expect(_key('decisions-unreadable'), findsOneWidget);
    await phone.close();
  });

  testWidgets('Answered lists past answers by Bot and is read only while it '
      'shows', (tester) async {
    final phone = await _Phone.start(
      tester,
      open: [
        fakeDecision(1, 'Where do exports go?'),
        {
          ...fakeDecision(2, 'Drop the old tab?', state: 'withdrawn'),
          'closedAt': '2026-12-12T08:00:00.000Z',
        },
        {
          ...fakeDecision(
            3,
            'Ship the crash fix?',
            state: 'withdrawn',
            botId: fakeBotId,
          ),
          'closedAt': '2026-12-12T09:00:00.000Z',
        },
      ],
    );
    phone.select(HomeTab.decisions);
    await _show(tester, _key('decision-card-$_first'));
    expect(phone.decisions.closedReads, 0);

    await phone.tap(find.text('Answered'));
    expect(_key('decision-card-$_first'), findsNothing);
    expect(find.byType(DecisionCard), findsNWidgets(2));
    await phone.tap(_key('decisions-bot-$fakeBotId'));
    expect(_key('decision-card-${fakeDecisionId(3)}'), findsOneWidget);
    expect(_key('decision-card-$_second'), findsNothing);

    phone.select(HomeTab.chat);
    await _quiet(tester);
    final reads = phone.decisions.closedReads;
    phone.computer.pushChannel('bots:changed');
    await _quiet(tester);
    expect(phone.decisions.closedReads, reads);
    await phone.close();
  });

  testWidgets('a decision opened by id says the computer is offline, then '
      'looks again when it is back', (tester) async {
    final phone = await _Phone.start(tester);
    await _show(tester, _key('home-needs-you-$_first'));
    await tester.runAsync(() async => phone.rust.goOffline());
    await _quiet(tester);
    final home = tester.element(find.byType(HomeTitle));
    HomeDecisionsDestination.maybeOf(home)!.open(home, fakeDecisionId(7));
    await _show(tester, find.text('Test computer is offline'));
    expect(find.text('This decision is no longer here.'), findsNothing);

    phone.rust.reachable = true;
    await phone.tap(find.text('Try again'));
    await _show(tester, find.text('This decision is no longer here.'));
    await phone.close();
  });

  testWidgets('an unknown outcome is re-read before a retry, which keeps the '
      'request key', (tester) async {
    final phone = await _Phone.start(tester);
    phone.decisions.onAnswer = (_, _) {
      phone.decisions.listing = 'unavailable';
      return {'kind': 'unavailable'};
    };
    await phone.answerFirst();
    await phone.sendWindowEnds();
    await _show(tester, find.text("Couldn't confirm your answer."));
    expect(_key('decision-retry'), findsNothing);
    expect(find.textContaining('Nothing reached'), findsNothing);

    phone.decisions.listing = 'ok';
    await phone.tap(_key('decision-check'));
    await _show(tester, _key('decision-retry'));
    expect(find.text("Your answer didn't go through."), findsOneWidget);
    expect(phone.decisions.requests, hasLength(1));

    phone.decisions.onAnswer = null;
    await phone.tap(_key('decision-retry'));
    await _show(tester, find.text('Sent to Orchestrator'));
    final [lost, retried] = phone.decisions.requests;
    expect(retried, lost);
    await phone.close();
  });

  testWidgets('an offline computer takes no answer and keeps the picks and '
      'note', (tester) async {
    final phone = await _Phone.start(tester);
    await phone.openDecision(_first);
    await phone.tap(_key('decision-option-region-us'));
    await phone.tap(_key('decision-note'));
    await tester.enterText(_key('decision-note-field'), 'Only until March.');
    await phone.tap(_key('decision-note-done'));

    await tester.runAsync(() async => phone.rust.goOffline());
    await _show(tester, _key('decision-offline'));
    expect(phone.approve.onPressed, isNull);
    expect(phone.approve.label, 'Approve with my changes');
    expect(_key('decision-note-preview'), findsOneWidget);

    phone.rust.reachable = true;
    await phone.tap(find.text('Try again'));
    await _until(tester, () => phone.approve.onPressed != null);
    await phone.sendWindowEnds();
    expect(phone.decisions.requests, isEmpty);
    expect(phone.approve.label, 'Approve with my changes');

    await phone.tap(_key('decision-approve'));
    await phone.sendWindowEnds();
    expect(phone.decisions.requests.single['answer'], {
      'kind': 'approve_with_changes',
      'picks': [
        {'questionId': 'region', 'optionId': 'us'},
      ],
      'note': 'Only until March.',
    });
    await phone.close();
  });

  testWidgets('a decision alert opens its decision, whether it launches the '
      'app or finds it on another screen', (tester) async {
    final phone = await _Phone.start(tester, launchedFrom: _second);
    expect(phone.title, 'Rename the tab?');

    await phone.tapAlert(_first);
    await _until(tester, () => phone.title == 'Where do exports go?');
    await tester.pageBack();
    await _quiet(tester);
    expect(_key('decision-title'), findsNothing);
    expect(find.byType(HomeTitle), findsOneWidget);
    await phone.close();
  });

  for (final (settled, change, shown) in [
    (
      'answered elsewhere',
      {
        'state': 'answered',
        'closedAt': '2026-12-12T08:00:00.000Z',
        'answers': [
          {
            'answer': {'kind': 'approve_recommended'},
            'answeredAt': '2026-12-12T08:00:00.000Z',
            'revision': 2,
            'delivery': {
              'state': 'delivered',
              'at': '2026-12-12T08:00:00.000Z',
            },
          },
        ],
      },
      'Approved as recommended',
    ),
    (
      'withdrawn',
      {'state': 'withdrawn', 'closedAt': '2026-12-12T08:00:00.000Z'},
      'Withdrawn by the Bot.',
    ),
    ('snoozed', {'snoozedUntil': '2126-12-12T08:00:00.000Z'}, 'Snoozed until'),
    (
      'revised',
      {...fakeDecision(1, 'Where do backups go?'), 'revision': 2},
      'Where do backups go?',
    ),
  ]) {
    testWidgets('an alert for a decision since $settled shows what it is now', (
      tester,
    ) async {
      final phone = await _Phone.start(
        tester,
        open: [
          {...fakeDecision(1, 'Where do exports go?'), ...change},
        ],
      );
      await phone.tapAlert(_first);
      await _show(tester, find.textContaining(shown));
      expect(
        _key('decision-approve'),
        change.containsKey('closedAt') ? findsNothing : findsOneWidget,
      );
      await phone.close();
    });
  }

  testWidgets('reading decisions takes down alerts for the ones no longer '
      'waiting', (tester) async {
    final kept = <Map<Object?, Object?>>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      decisionAlertsChannel,
      (call) async => kept.add(call.arguments as Map<Object?, Object?>),
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        decisionAlertsChannel,
        null,
      ),
    );
    final phone = await _Phone.start(tester);
    await _until(tester, () => kept.isNotEmpty);
    expect(kept.last['computerId'], phone.rust.computerId);
    expect(kept.last['waiting'], unorderedEquals([_first, _second]));

    kept.clear();
    phone.decisions.decisions[_first]!['state'] = 'held';
    phone.computer.pushChannel('bots:changed');
    await _until(tester, () => kept.isNotEmpty);
    expect(kept.last['waiting'], [_second]);
    await phone.close();
  });
}

import 'dart:async';
import 'dart:convert';

import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView, BotGlyphView_ImageUrl;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/design-system/bot/bot_picture.dart';
import 'package:mobile/device_link/desktop/ipc.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/theme.dart';
import 'package:mobile/ui/features/device_link/chats_view_model.dart';

import '../support/device_chat_harness.dart';
import '../support/fake_desktop_computer.dart';
import '../support/rust_test_computer.dart';

// Golden: a Computer connect chat on a connected computer shows the chat's
// transcript and its sibling chats, a sent message reaches the computer and
// the reply the computer streams back renders in the transcript, and the tabs
// sheet switches to another chat's transcript. A question the desktop's own
// question tool asks shows its card and a question row, and answering it
// writes one answer. The production Rust core
// connects to a scripted desktop that supplies the replies and pushes.
//
// CAN-8470: voice turns the computer saved in a chat, from desktop voice
// mode or a phone's call, show when the chat opens: the person's words in a
// user bubble and the voice agent's after the voice mode glyph.
//
// CAN-8980: the protocol a desktop's hello announces reaches the overview. A
// Projects roster that cannot be read asks for a phone update only from a
// desktop newer than the core was checked against; a refusal keeps its own
// message.
//
// CAN-10020: the Orchestrator's image avatar the computer's `bots:list`
// names after the hello reaches the phone's connection as its cloud URL, and
// a `bots:changed` push (a picture stored, Reset) reads it again without a
// reconnect, as it does the open Bot chat's identity. Drawn where the
// picture can't load, the Orchestrator's own mark shows.
void main() {
  group('Computer connect Orchestrator picture', () {
    const url = 'https://storage.example/bot-avatars/p/abc.png';

    Future<void> until(bool Function() done) async {
      final deadline = DateTime.now().add(const Duration(seconds: 5));
      while (!done()) {
        if (DateTime.now().isAfter(deadline)) {
          throw StateError('Timed out.');
        }
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
    }

    test('follows the picture the computer stores, and its Reset', () async {
      Object? identity = {'name': 'Juniper', 'imageUrl': url};
      final computer = FakeDesktopComputer(
        answers: {
          ...fakeInventoryAnswers(),
          'bots:list': (_) => {
            'bots': [
              {'botId': 'app_advisor', 'primaryChatId': null},
            ],
            'orchestrator': ?identity,
          },
        },
      );
      final rust = await RustTestComputer.connect(
        computer,
        protocolVersion: 34,
      );
      try {
        final link = rust.account.sessions.selected!.chats;
        BotGlyphView? glyph() => link.connection.orchestratorGlyph;
        await until(() => glyph() != null);
        expect(glyph(), const BotGlyphView.imageUrl(url: url));
        expect(link.connection.orchestratorName, 'Juniper');
        // Reset: the computer's next read names no picture.
        identity = <String, Object?>{};
        computer.pushChannel('bots:changed');
        await until(() => glyph() == null);
        expect(link.connection.orchestratorName, isNull);
        // An older computer names none: what the phone shows stands.
        identity = {'imageUrl': url};
        computer.pushChannel('bots:changed');
        await until(() => glyph() is BotGlyphView_ImageUrl);
        identity = null;
        computer.pushChannel('bots:changed');
        await until(() => rust.inFlight == 0);
        await Future<void>.delayed(const Duration(milliseconds: 100));
        expect(glyph(), const BotGlyphView.imageUrl(url: url));
      } finally {
        await rust.dispose();
      }
    });

    for (final mode in [ThemeMode.light, ThemeMode.dark]) {
      testWidgets('shows the mark where the picture cannot load ($mode)', (
        tester,
      ) async {
        tester.view.physicalSize = const Size(390, 844);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.reset);
        await tester.pumpWidget(
          MaterialApp(
            theme: AppTheme.light,
            darkTheme: AppTheme.dark,
            themeMode: mode,
            home: const Center(
              child: OrchestratorGlyph(
                avatar: BotGlyphView.imageUrl(url: url),
                size: 40,
                fallback: Text('mark'),
              ),
            ),
          ),
        );
        expect(find.byType(BotPicture), findsOneWidget);
        // Loading, then refused (the test HTTP client answers 400): the
        // surface's own mark both times, never a broken image.
        expect(find.text('mark'), findsOneWidget);
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 200)),
        );
        await tester.pump();
        expect(tester.takeException(), isNull);
        expect(find.text('mark'), findsOneWidget);
        expect(find.byType(ClipOval), findsNothing);
      });
    }
  });

  group('Computer connect overview against a newer desktop', () {
    const update =
        "Couldn't read this computer. Its desktop app is newer than this "
        "phone's app, so update the app on your phone.";
    const unreadable =
        "Couldn't read this computer's reply. If this keeps happening, send "
        'feedback from Settings.';

    Future<String?> rosterError(
      int protocolVersion,
      Object? Function(List<Object?>) roster,
    ) async {
      final rust = await RustTestComputer.connect(
        FakeDesktopComputer(
          answers: {...fakeInventoryAnswers(), 'projects:load': roster},
        ),
        protocolVersion: protocolVersion,
      );
      try {
        final controller = rust.account.sessions.selected!;
        await controller.refresh();
        final deadline = DateTime.now().add(const Duration(seconds: 5));
        while ((controller.overview.loading || rust.inFlight > 0) &&
            DateTime.now().isBefore(deadline)) {
          await Future<void>.delayed(const Duration(milliseconds: 20));
        }
        return controller.overview.error;
      } finally {
        await rust.dispose();
      }
    }

    Object? broken(List<Object?> _) => {'items': 'not a list'};

    test(
      'an unreadable roster from a newer desktop asks for an update',
      () async {
        expect(await rosterError(35, broken), update);
      },
    );

    test('an unreadable roster from a checked desktop says so', () async {
      expect(await rosterError(34, broken), unreadable);
      expect(await rosterError(7, broken), unreadable);
    });

    test('a refusal from a newer desktop keeps its own message', () async {
      final error = await rosterError(
        35,
        (_) => throw const DesktopIpcRefusal(
          'Projects are unavailable.',
          code: 'projects_unavailable',
        ),
      );
      expect(error, 'Projects are unavailable.');
    });
  });

  for (final mode in [ThemeMode.light, ThemeMode.dark]) {
    group('Computer connect chat ($mode)', () {
      late DeviceChatHarness harness;
      late FakeDesktopComputer computer;
      late DeviceChatsViewModel model;
      DeviceChatHarness? built;

      setUp(() async {
        built = null;
        harness = await buildChatHarness();
        built = harness;
        computer = harness.computer;
        model = harness.model;
      });

      tearDown(() async => built?.dispose());

      Future<void> openChat(WidgetTester tester, String id) =>
          harness.open(tester, id, mode: mode);

      testWidgets('renders the transcript and the worktree chats', (
        tester,
      ) async {
        await openChat(tester, 'chat-pkce');

        expect(find.text('Add PKCE to the mobile OAuth flow'), findsOneWidget);
        expect(find.textContaining('All 42 auth tests pass'), findsOneWidget);
        expect(find.byKey(const ValueKey('composer-stop')), findsNothing);

        // The agent's tool steps collapse behind one summary row until it is
        // expanded.
        final semantics = tester.ensureSemantics();
        expect(find.bySemanticsLabel('Agent steps: 1 bash'), findsOneWidget);
        semantics.dispose();
        expect(find.text('Run the auth tests'), findsNothing);
        await tester.tap(find.byKey(const ValueKey('turn-steps-seed-1')));
        await harness.settle(tester);
        expect(find.text('Run the auth tests'), findsOneWidget);
        expect(find.text('npm test -- auth'), findsOneWidget);

        await tester.tap(find.byKey(const ValueKey('chat-tabs-fab')));
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey('chat-tab-chat-pkce')),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: find.byType(BottomSheet),
            matching: find.text('Widget test cleanup'),
          ),
          findsOneWidget,
        );
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('reads the open Bot chat\'s picture again on bots:changed', (
        tester,
      ) async {
        const url = 'https://storage.example/bot-avatars/p/abc.png';
        const juniper = {
          'botId': 'app_advisor',
          'name': 'Juniper',
          'glyph': {'kind': 'default'},
        };
        computer.bot = {...juniper, 'imageUrl': url};
        await openChat(tester, 'chat-pkce');
        expect(model.state?.bot?.glyph, const BotGlyphView.imageUrl(url: url));
        // Reset on the computer: the chat shows the default mark without
        // being opened again.
        computer.bot = juniper;
        computer.pushChannel('bots:changed');
        await harness.settle(tester);
        expect(model.state?.bot?.glyph, const BotGlyphView.default_());
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('shows the voice turns the computer saved', (tester) async {
        Map<String, dynamic> voiceTurn(
          String id,
          String speaker,
          String text,
        ) => {
          'id': id,
          'role': 'system',
          'timestamp': 1764800000000,
          'blocks': [
            {
              'type': 'voice_turn',
              'speaker': speaker,
              'text': text,
              'timestamp': 1764800000000,
              'sessionId': 'session-1',
            },
          ],
        };
        final voice = await buildDeviceChatHarness(
          tester,
          computer: FakeDesktopComputer(
            transcripts: {
              'chat-pkce': [
                voiceTurn('voice-1', 'user', 'Did CI pass?'),
                voiceTurn('voice-2', 'agent', 'Yes, every check passed.'),
              ],
            },
          ),
        );
        addTearDown(voice.dispose);
        await voice.open(tester, 'chat-pkce', mode: mode);

        expect(
          find.descendant(
            of: find.byKey(const ValueKey('voice-turn-user-voice-1')),
            matching: find.text('Did CI pass?'),
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(
            of: find.byKey(const ValueKey('voice-turn-agent-voice-2')),
            matching: find.text('Yes, every check passed.'),
          ),
          findsOneWidget,
        );
        expect(
          find.textContaining('Additional content is available'),
          findsNothing,
        );
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('sends a message and streams the reply', (tester) async {
        await openChat(tester, 'chat-pkce');
        computer.heldReply = Completer<void>();

        await tester.enterText(
          find.byKey(const ValueKey('composer-draft')),
          'Deploy the fix',
        );
        await harness.settle(tester);
        await tester.tap(find.byKey(const ValueKey('composer-send')));
        await tester.runAsync(
          () =>
              computer.partialReply.future.timeout(const Duration(seconds: 5)),
        );
        for (var i = 0; i < 10; i++) {
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 20)),
          );
          await tester.pump(const Duration(milliseconds: 100));
        }

        expect(find.text('Deploying now.'), findsOneWidget);
        expect(find.byKey(const ValueKey('composer-stop')), findsOneWidget);
        computer.heldReply!.complete();
        await tester.runAsync(
          () => computer.replied.future.timeout(const Duration(seconds: 5)),
        );
        await harness.settle(tester);
        final send = computer.calls
            .lastWhere((c) => c.channel == 'chat:send-message')
            .args
            .single;
        expect(send, isA<Map<String, dynamic>>());
        final request = send as Map<String, dynamic>;
        expect(request['chatId'], 'chat-pkce');
        expect(request['text'], 'Deploy the fix');
        expect(find.text('Deploy the fix'), findsOneWidget);
        expect(
          find.textContaining('the diff is ready for review'),
          findsOneWidget,
        );
        expect(find.byKey(const ValueKey('composer-stop')), findsNothing);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      // CAN-8100: the desktop's own question tool asks through a pending
      // question record, like the provider's AskUserQuestion. The card
      // answers it once, and its transcript call is a question row.
      testWidgets('shows and answers a question the desktop tool asks', (
        tester,
      ) async {
        await openChat(tester, 'chat-pkce');
        final question = {
          'requestId': 'request-1',
          'chatId': 'chat-pkce',
          'toolUseId': 'toolu_ask',
          'questions': [
            {
              'question': 'Which flow should ship first?',
              'options': ['PKCE', 'Device code'],
              'control': 'buttons',
            },
          ],
        };
        computer.push({
          'type': 'message.upserted',
          'chatId': 'chat-pkce',
          'message': fakeMessage('ask-1', 'assistant', [
            {
              'type': 'tool_use',
              'toolUseId': 'toolu_ask',
              'toolName': 'mcp__canopy_ui__AskUserQuestion',
              'input': jsonEncode({'questions': question['questions']}),
            },
          ]),
        });
        computer.push({
          'type': 'pending_question.upserted',
          'question': question,
        });
        computer.push({
          'type': 'runtime.patched',
          'chatId': 'chat-pkce',
          'runtime': fakeRuntime('awaiting_input'),
        });
        // The turn waits on the question, so the screen never settles.
        Future<void> pumpRunning() async {
          for (var i = 0; i < 10; i++) {
            await tester.runAsync(
              () => Future<void>.delayed(const Duration(milliseconds: 20)),
            );
            await tester.pump(const Duration(milliseconds: 100));
          }
        }

        await pumpRunning();
        expect(find.text('Which flow should ship first?'), findsOneWidget);
        expect(find.byKey(const ValueKey('message-ask-1')), findsOneWidget);
        expect(find.byKey(const ValueKey('run-ask-1')), findsNothing);
        expect(
          find.descendant(
            of: find.byKey(const ValueKey('message-ask-1')),
            matching: find.byIcon(Icons.help_outline),
          ),
          findsOneWidget,
        );

        await tester.tap(find.text('Device code'));
        await pumpRunning();
        await tester.tap(
          find.byKey(const ValueKey('question-submit-request-1')),
        );
        await pumpRunning();
        final answers = [
          for (final call in computer.calls)
            if (call.channel == 'chat:command')
              if (call.args.single case {
                'command': {'type': 'chat.answer_question'} && final command,
              })
                command,
        ];
        expect(answers, hasLength(1));
        expect(answers.single, {
          'type': 'chat.answer_question',
          'chatId': 'chat-pkce',
          'questionId': 'request-1',
          'answers': [
            {
              'question': 'Which flow should ship first?',
              'selectedOptions': ['Device code'],
            },
          ],
        });

        // The desktop settles the record; the card leaves.
        computer.push({
          'type': 'pending_question.upserted',
          'question': {
            ...question,
            'answers': (answers.single as Map)['answers'],
            'answeredAt': 1767225600000,
          },
        });
        await pumpRunning();
        expect(
          find.byKey(const ValueKey('question-submit-request-1')),
          findsNothing,
        );
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });

      testWidgets('switches chats from the tabs sheet', (tester) async {
        await openChat(tester, 'chat-pkce');

        await tester.tap(find.byKey(const ValueKey('chat-tabs-fab')));
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey('chat-tab-chat-cleanup')));
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 20)),
        );
        await harness.settle(tester);

        expect(model.state?.ref.id, 'chat-cleanup');
        expect(find.text('Remove the flaky widget tests'), findsOneWidget);
        expect(find.text('Add PKCE to the mobile OAuth flow'), findsNothing);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
      });
    });
  }
}

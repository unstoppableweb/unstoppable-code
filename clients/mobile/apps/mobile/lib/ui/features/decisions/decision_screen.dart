import 'dart:async';
import 'dart:math' as math;

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/external_links.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';
import 'package:mobile/ui/core/widgets/message_markdown.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';

import 'decision_answer_bar.dart';
import 'decision_answer_summary.dart';
import 'decision_card.dart';
import 'decision_file_screen.dart';
import 'decision_questions.dart';
import 'decision_rules.dart';
import 'decision_section.dart';
import 'decision_send_notice.dart';
import 'decisions_inbox.dart';
import 'decisions_source.dart';
import 'decisions_status_view.dart';

const _maxWidth = 640.0;
const _tapsSettleAfter = Duration(milliseconds: 600);

class DecisionScreen extends StatefulWidget {
  const DecisionScreen({
    super.key,
    required this.inbox,
    required this.decisionId,
  });

  final DecisionsInbox inbox;
  final String decisionId;

  @override
  State<DecisionScreen> createState() => _DecisionScreenState();
}

class _DecisionScreenState extends State<DecisionScreen> {
  late String _id = widget.decisionId;
  Timer? _tapsSettle;
  DecisionView? _read;

  DecisionsInbox get _inbox => widget.inbox;

  @override
  void initState() {
    super.initState();
    _inbox.focus(this, _id);
  }

  @override
  void dispose() {
    _tapsSettle?.cancel();
    _inbox.unfocus(this);
    super.dispose();
  }

  void _show(String id) {
    if (id == _id) return;
    _inbox.focus(this, id);
    _tapsSettle?.cancel();
    _tapsSettle = Timer(_tapsSettleAfter, () {});
    _read = null;
    setState(() => _id = id);
  }

  void _answer(DecisionView decision, DecisionAnswerView answer) {
    if (_tapsSettle?.isActive ?? false) return;
    _inbox.answer(decision, answer);
    if (_inbox.nextWaiting(after: decision.decisionId) case final next?) {
      _show(next);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _inbox,
    builder: (context, _) {
      final decision = _inbox.decision(_id);
      final bot = decision == null ? null : _inbox.source.bot(decision.botId);
      return CanopyScaffold(
        appBar: CanopyAppBar(
          automaticallyImplyLeading: true,
          content: const Text('Decision'),
          subtitle: Text(
            _inbox.computerName,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        body: Builder(
          builder: (context) => decision == null
              ? _missing(context)
              : _found(context, decision, bot),
        ),
      );
    },
  );

  Widget _missing(BuildContext context) {
    final insets = CanopyScaffold.contentPaddingOf(context);
    const loading = Center(
      child: CometSpinner(semanticsLabel: 'Loading decision', size: 20),
    );
    return Padding(
      padding: insets,
      child: DecisionsStatusView(
        inbox: _inbox,
        loading: loading,
        ready: !_inbox.online
            ? DecisionsOfflineView(inbox: _inbox)
            : switch (_inbox.lookedUp(_id)) {
                null => loading,
                false => StateMessageView(
                  glyph: CanopyGlyph.warningSign,
                  title: "Couldn't load this decision.",
                  onRetry: _inbox.refresh,
                  retryLabel: 'Try again',
                ),
                true => StateMessageView(
                  glyph: CanopyGlyph.squareChecklist,
                  title:
                      _inbox.someOpenUnreadable || _inbox.someAnsweredUnreadable
                      ? 'Update this app to see this decision.'
                      : 'This decision is no longer here.',
                ),
              },
      ),
    );
  }

  Widget _found(BuildContext context, DecisionView decision, DecisionBot? bot) {
    final insets = CanopyScaffold.contentPaddingOf(context);
    final keepsStill = AppMotion.reduced(context);
    return LayoutBuilder(
      builder: (context, constraints) => Column(
        children: [
          Expanded(
            child: AnimatedSwitcher(
              duration: keepsStill ? Duration.zero : AppMotion.standard,
              child: _DecisionBody(
                key: ValueKey('decision-$_id'),
                inbox: _inbox,
                decision: decision,
                bot: bot,
                padding: insets.copyWith(bottom: 24),
                onShow: _show,
              ),
            ),
          ),
          _bottom(context, decision, bot, insets, constraints),
        ],
      ),
    );
  }

  Widget _bottom(
    BuildContext context,
    DecisionView decision,
    DecisionBot? bot,
    EdgeInsets insets,
    BoxConstraints constraints,
  ) {
    final colors = AppColors.of(context);
    final id = decision.decisionId;
    final send = _inbox.sendOf(id);
    final answerable =
        decisionIsAnswerable(decision) &&
        !(send?.inFlight ?? false) &&
        send?.phase != DecisionSendPhase.unconfirmed;
    if (_read == null || send?.phase == DecisionSendPhase.changed) {
      _read = decision;
    }
    final updated = answerable && !asksTheSame(_read!, decision);
    final next = answerable ? null : _inbox.nextWaiting(after: id);
    final closedOff = answerable ? decisionsClosedOff(_inbox) : null;
    final offline =
        answerable && closedOff == null && !_inbox.online && send == null;
    final notices = _inbox.sends.isNotEmpty;
    if (!answerable && next == null && !notices) {
      return SizedBox(height: insets.bottom);
    }
    final draft = _inbox.draft(id);
    return DecoratedBox(
      decoration: BoxDecoration(
        color: colors.background,
        border: Border(top: BorderSide(color: colors.border)),
      ),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: constraints.maxHeight * 0.55),
        child: SingleChildScrollView(
          padding: _sides(
            constraints.maxWidth,
            insets,
          ).copyWith(top: 12, bottom: math.max(insets.bottom, 12)),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (offline)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: InlineNotice(
                    key: const ValueKey('decision-offline'),
                    glyph: CanopyGlyph.monitor,
                    state: '${_inbox.computerName} is offline.',
                    explanation:
                        'Your picks and note are kept. Answer when it '
                        'reconnects.',
                    actions: [
                      (
                        label: 'Try again',
                        glyph: CanopyGlyph.arrowRotateClockwise,
                        onPressed: () => unawaited(_inbox.source.reconnect()),
                      ),
                    ],
                  ),
                ),
              if (closedOff != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: InlineNotice(
                    key: const ValueKey('decision-closed-off'),
                    glyph: closedOff.glyph,
                    state: '${closedOff.title}.',
                    explanation: closedOff.message,
                  ),
                ),
              if (updated)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: InlineNotice(
                    key: const ValueKey('decision-updated'),
                    glyph: CanopyGlyph.circleInfo,
                    state: 'This decision changed while you had it open.',
                    explanation: 'Read it again before you answer.',
                    actions: [
                      (
                        label: 'I read it',
                        glyph: CanopyGlyph.circleCheck,
                        onPressed: () => setState(() => _read = decision),
                      ),
                    ],
                  ),
                ),
              DecisionSendNotices(
                inbox: _inbox,
                currentId: id,
                onReview: _show,
              ),
              if (answerable)
                DecisionAnswerBar(
                  decision: decision,
                  picks: draft.picks,
                  note: draft.note,
                  botName: bot?.name ?? 'the Bot',
                  now: _inbox.now,
                  onNote: (note) => _inbox.writeNote(id, note),
                  onAnswer: _inbox.online && closedOff == null && !updated
                      ? (answer) => _answer(decision, answer)
                      : null,
                ),
              if (next != null)
                CanopyButton(
                  key: const ValueKey('decision-next'),
                  label: 'Next decision',
                  expand: true,
                  onPressed: () => _show(next),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

EdgeInsets _sides(double width, EdgeInsets insets) {
  final gutter = math.max(16.0, (width - _maxWidth) / 2);
  return EdgeInsets.only(
    left: insets.left + gutter,
    right: insets.right + gutter,
  );
}

class _DecisionBody extends StatelessWidget {
  const _DecisionBody({
    super.key,
    required this.inbox,
    required this.decision,
    required this.bot,
    required this.padding,
    required this.onShow,
  });

  final DecisionsInbox inbox;
  final DecisionView decision;
  final DecisionBot? bot;
  final EdgeInsets padding;
  final ValueChanged<String> onShow;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) => ListView(
      padding: _sides(
        constraints.maxWidth,
        padding,
      ).copyWith(top: padding.top + 4, bottom: padding.bottom),
      children: [
        for (final section in _sections(context))
          Padding(padding: const EdgeInsets.only(bottom: 24), child: section),
      ],
    ),
  );

  Iterable<Widget> _sections(BuildContext context) sync* {
    final now = inbox.now();
    final botName = bot?.name ?? 'the Bot';
    final send = inbox.sendOf(decision.decisionId);
    final inFlight = send?.inFlight ?? false;
    final latest = decision.answers.lastOrNull;
    final answer = inFlight ? send!.request.answer : latest?.answer;
    final settled = !decisionIsAnswerable(decision);
    yield _ask(context, now);
    if (!inFlight && latest?.delivery == DecisionDelivery.undeliverable) {
      yield const InlineNotice(
        glyph: CanopyGlyph.exclamationTriangle,
        state: "Your answer didn't reach the Bot.",
        explanation:
            'Open its chat and tell it what you decided, or answer again if '
            'the decision is still open.',
      );
    }
    if (decision.state == DecisionState.withdrawn) {
      yield InlineNotice(
        glyph: CanopyGlyph.circleInfo,
        state: 'Withdrawn by the Bot.',
        explanation: decision.withdrawReason,
      );
    }
    if (decision.state == DecisionState.replaced) {
      yield InlineNotice(
        glyph: CanopyGlyph.circleInfo,
        state: 'Replaced by a newer decision.',
        explanation: 'The Bot opened a newer decision in place of this one.',
        actions: [
          if (decision.replacedBy case final replacement?)
            (
              label: 'Open the newer decision',
              glyph: CanopyGlyph.arrowRight,
              onPressed: () => onShow(replacement),
            ),
        ],
      );
    }
    if (answer != null &&
        (inFlight || settled || decision.state == DecisionState.held)) {
      yield DecisionSection(
        key: const ValueKey('decision-your-answer'),
        title: 'Your answer',
        child: DecisionAnswerSummary(
          decision: decision,
          answer: answer,
          entry: inFlight ? null : latest,
          botName: botName,
          now: now,
        ),
      );
    }
    yield DecisionSection(
      title: 'Suggested approach',
      child: _markdown(context, decision.recommendation),
    );
    yield DecisionSection(
      title: decision.questions.length == 1 ? 'Question' : 'Questions',
      child: _questions(answer, open: !settled && !inFlight),
    );
    if (decision.context.trim().isNotEmpty) {
      yield DecisionSection(
        title: 'Context',
        child: _markdown(context, decision.context),
      );
    }
    final files = _files(context).toList();
    if (files.isNotEmpty) {
      yield DecisionSection(title: 'Files', child: _rows(files));
    }
    final links = _links(context).toList();
    if (links.isNotEmpty) yield _rows(links);
  }

  Widget _ask(BuildContext context, DateTime now) {
    final colors = AppColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            DecisionBotName(bot: bot),
            DecisionStateLabel(decision: decision, now: now),
          ],
        ),
        const SizedBox(height: 10),
        Semantics(
          header: true,
          child: Text(
            decision.title,
            key: const ValueKey('decision-title'),
            style: AppTypography.heavy.copyWith(
              fontSize: 24,
              height: 30 / 24,
              letterSpacing: -0.4,
              color: colors.foreground,
            ),
          ),
        ),
        const SizedBox(height: 8),
        Text(
          decision.summary,
          style: AppTypography.bodyLarge.copyWith(color: colors.foreground),
        ),
        const SizedBox(height: 12),
        Text.rich(
          TextSpan(
            children: [
              TextSpan(
                text: 'Blocks: ',
                style: AppTypography.strong.copyWith(
                  fontSize: 14,
                  height: 20 / 14,
                  color: colors.foreground,
                ),
              ),
              TextSpan(text: decision.blocks),
            ],
          ),
          style: AppTypography.body.copyWith(color: colors.foregroundSecondary),
        ),
      ],
    );
  }

  Widget _markdown(BuildContext context, String text) => MessageMarkdown(
    text: text,
    selectable: true,
    style: AppTypography.body.copyWith(
      fontSize: 15,
      height: 22 / 15,
      color: AppColors.of(context).foreground,
    ),
    onLink: (url) => unawaited(openExternalUrl(url)),
  );

  Widget _questions(DecisionAnswerView? answer, {required bool open}) {
    final picks = open
        ? inbox.draft(decision.decisionId).picks
        : switch (answer) {
            DecisionAnswerView_ApproveWithChanges(:final picks) => {
              for (final pick in picks) pick.questionId: pick.optionId,
            },
            _ => const <String, String>{},
          };
    final chosen = pickedOptions(decision, picks);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 20,
      children: [
        for (final question in decision.questions)
          DecisionQuestion(
            question: question,
            picked: chosen[question.questionId],
            onPick: open
                ? (option) => inbox.pick(decision, question.questionId, option)
                : null,
          ),
      ],
    );
  }

  Iterable<Widget> _files(BuildContext context) sync* {
    for (final artifact in decision.artifacts) {
      switch (artifact) {
        case DecisionArtifactView_File(:final path, :final label):
          yield DecisionLinkRow(
            key: ValueKey('decision-file-$path'),
            glyph: CanopyGlyph.fileText,
            label: label ?? fileNameOf(path),
            detail: label == null ? null : fileNameOf(path),
            external: false,
            onTap: () => unawaited(
              Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => DecisionFileScreen(
                    source: inbox.source,
                    decision: decision,
                    path: path,
                  ),
                ),
              ),
            ),
          );
        case DecisionArtifactView_PullRequest(:final url, :final label):
          if (pullRequestLink(url) case final link?) {
            yield DecisionLinkRow(
              key: ValueKey('decision-pull-request-${link.label}'),
              glyph: CanopyGlyph.pullRequest,
              label: label ?? link.label,
              detail: label == null ? null : link.label,
              external: true,
              onTap: () => unawaited(openExternalUrl(link.url)),
            );
          }
      }
    }
  }

  Iterable<Widget> _links(BuildContext context) sync* {
    if (bot?.openChat case final openChat?) {
      yield DecisionLinkRow(
        key: const ValueKey('decision-open-chat'),
        glyph: CanopyGlyph.bubbleText,
        label: 'Open Bot chat',
        external: false,
        onTap: () => openChat(context),
      );
    }
    if (ticketLink(decision.ticket) case final ticket?) {
      yield DecisionLinkRow(
        key: const ValueKey('decision-open-ticket'),
        glyph: CanopyGlyph.link,
        label: 'Open ${ticket.label}',
        external: true,
        onTap: () => unawaited(openExternalUrl(ticket.url)),
      );
    }
  }

  Widget _rows(List<Widget> rows) => CanopyCard(
    radius: AppRadii.xl,
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final (index, row) in rows.indexed) ...[
          if (index > 0) const Divider(height: 1, indent: 46),
          row,
        ],
      ],
    ),
  );
}

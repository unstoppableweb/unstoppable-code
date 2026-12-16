import 'dart:async';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/entrance/canopy_entrance.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/action_dialogs.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';
import 'account_model.dart';
import 'setup_computer_card.dart';
import 'setup_connected_screen.dart';
import 'setup_help.dart';
import 'setup_layout.dart';
import 'setup_pairing.dart';
import 'setup_policy.dart';
import 'setup_progress.dart';
import 'setup_radar.dart';

/// Saved and available computers share one list in setup and the switcher.
/// Relay access comes from the sign-in session through
/// [ComputerAccountModel]; this view never asks for a credential.
///
/// Setup searches on arrival and again when the app returns to the
/// foreground, then walks the person through the computers found, the
/// pairing code and, on first setup, a connected screen before Home.
class ComputerConnectionView extends StatefulWidget {
  const ComputerConnectionView({super.key, required this.account});
  final ComputerAccountModel account;

  @override
  State<ComputerConnectionView> createState() => _ComputerConnectionViewState();
}

class _ComputerConnectionViewState extends State<ComputerConnectionView>
    with WidgetsBindingObserver {
  final _completion = SetupCompletion();

  /// Setup completed while another route covered this view; the connected
  /// screen shows once the view is in front again.
  bool _connectedPending = false;
  bool _searchedOnArrival = false;
  bool _shown = true;

  ComputerAccountModel get _account => widget.account;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _account.addListener(_onAccountChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) => _onAccountChanged());
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // Home and the Orchestrator tab may both hold setup (an IndexedStack on
    // phones, Offstage panes with tickers off on tablets), and a pushed
    // Computers page can sit above Home's. Only the one in front acts: it
    // searches on arrival and shows the connected screen.
    final shown =
        Visibility.of(context) &&
        TickerMode.valuesOf(context).enabled &&
        (ModalRoute.of(context)?.isCurrent ?? true);
    if (shown && !_shown) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _onAccountChanged());
    }
    _shown = shown;
  }

  @override
  void didUpdateWidget(ComputerConnectionView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.account == widget.account) return;
    oldWidget.account.removeListener(_onAccountChanged);
    widget.account.addListener(_onAccountChanged);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _account.removeListener(_onAccountChanged);
    super.dispose();
  }

  bool get _visible => mounted && _shown;

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // After every observer has heard the resume, so the account has queued
    // its own resume ahead of this search.
    if (state == AppLifecycleState.resumed) scheduleMicrotask(() => _search());
  }

  void _onAccountChanged() {
    if (!mounted) return;
    final account = _account;
    if (_completion.observe(
      ready: account.ready,
      hasComputers: account.computers.isNotEmpty,
      hasSelectedComputer: account.hasSelectedComputer,
    )) {
      _showConnected();
    } else if (_connectedPending && _visible && _account.hasSelectedComputer) {
      _showConnected();
    }
    if (!_searchedOnArrival) _searchedOnArrival = _search();
  }

  /// The same search the Find computers button runs, once nothing is in
  /// flight and the saved computers have been read. True when it started.
  bool _search() {
    final account = _account;
    if (!_visible ||
        !shouldSearchForComputers(
          ready: account.ready,
          busy: account.busy,
          rows: account.setupRows,
        )) {
      return false;
    }
    unawaited(account.findComputers());
    return true;
  }

  /// Home replaces setup on the next frame, so the connected screen goes on
  /// the root navigator above it.
  void _showConnected() {
    if (!_visible) {
      _connectedPending = true;
      return;
    }
    _connectedPending = false;
    final account = _account;
    final navigator = Navigator.of(context, rootNavigator: true);
    final selectedId = account.sessions.selectedId;
    final name =
        account.computers
            .where((computer) => computer.id == selectedId)
            .firstOrNull
            ?.name ??
        account.selectedName ??
        account.computers.first.name;
    WidgetsBinding.instance.addPostFrameCallback(
      (_) =>
          showSetupConnected(navigator, account: account, computerName: name),
    );
  }

  Future<void> _forget(BuildContext context, SetupRow computer) async {
    if (await confirmDestructive(
      context,
      title: 'Forget ${computer.name}?',
      message:
          'You will need to approve pairing on this computer to connect again.',
      confirmLabel: 'Forget computer',
    )) {
      await _account.forget(computer.computerId);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _account,
    builder: (context, _) {
      final account = _account;
      // Local restore decides whether setup is needed. Do not flash setup
      // before a returning person's saved computer has been read.
      if (!account.ready && account.busy) return const SizedBox.shrink();
      final rows = account.setupRows;
      final notice = account.notice;
      final stage = setupStage(
        rows: rows,
        notice: notice,
        accessDenied: account.accessDenied,
        ready: account.ready,
        busy: account.busy,
        finding: account.finding,
        discovered: account.discovered,
      );
      final progress = account.computers.isEmpty
          ? [
              SetupProgress(step: setupStepOf(stage)),
              const SizedBox(height: 32),
            ]
          : const <Widget>[];
      return switch (stage) {
        SetupStage.pairing => _pairing(progress, rows),
        SetupStage.found => _found(context, progress, rows, notice),
        SetupStage.none => _none(progress),
        SetupStage.failed ||
        SetupStage.searching ||
        SetupStage.idle => _searching(context, progress, stage, notice),
      };
    },
  );

  /// The label of the button that searches, as it reads in each state.
  String get _searchLabel => _account.notice != null || _account.accessDenied
      ? 'Try again'
      : 'Search again';

  Widget _searching(
    BuildContext context,
    List<Widget> progress,
    SetupStage stage,
    String? notice,
  ) {
    final colors = AppColors.of(context);
    final searching = stage == SetupStage.searching;
    return SetupLayout(
      header: [
        ...progress,
        _Title('Connect to your computer'),
        const SizedBox(height: 12),
        Text(
          'Work with your projects and chats from your phone.',
          style: AppTypography.bodyLarge.copyWith(
            color: colors.foregroundSecondary,
          ),
        ),
      ],
      body: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Center(child: SetupRadar(active: searching)),
          const SizedBox(height: 20),
          if (searching)
            Semantics(
              liveRegion: true,
              child: Text(
                'Finding computers…',
                textAlign: TextAlign.center,
                style: AppTypography.strongTitle.copyWith(
                  color: colors.foregroundSecondary,
                ),
              ),
            )
          else if (notice != null)
            InlineNotice(glyph: CanopyGlyph.circleInfo, state: notice),
        ],
      ),
      footer: [
        if (!searching) ...[
          CanopyButton(
            expand: true,
            label: stage == SetupStage.failed ? 'Try again' : 'Find computers',
            onPressed: _account.busy ? null : _account.findComputers,
          ),
          const SizedBox(height: 16),
        ],
        const SetupHelpCard(),
      ],
    );
  }

  Widget _found(
    BuildContext context,
    List<Widget> progress,
    List<SetupRow> rows,
    String? notice,
  ) {
    final colors = AppColors.of(context);
    final account = _account;
    final returning = account.computers.isNotEmpty;
    return SetupLayout(
      header: [
        ...progress,
        _Title(
          returning
              ? 'Your computers'
              : rows.length == 1
              ? 'Found 1 computer'
              : 'Found ${rows.length} computers',
        ),
        const SizedBox(height: 12),
        Text(
          returning
              ? 'Paired computers reconnect on their own while the desktop '
                    'app is running.'
              : 'Choose the one you want to use from this phone.',
          style: AppTypography.bodyLarge.copyWith(
            color: colors.foregroundSecondary,
          ),
        ),
      ],
      body: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (notice != null) ...[
            InlineNotice(glyph: CanopyGlyph.circleInfo, state: notice),
            const SizedBox(height: 16),
          ],
          for (final (index, row) in rows.indexed)
            Padding(
              padding: EdgeInsets.only(top: index == 0 ? 0 : 12),
              child: CanopyEntrance(
                index: index,
                child: SetupComputerCard(
                  key: ValueKey(
                    row.saved
                        ? 'computer-connect-saved-${row.computerId}'
                        : 'computer-connect-peer-${row.computerId}',
                  ),
                  row: row,
                  onCancel: () => account.cancelConnect(row.computerId),
                  onTap: account.busy
                      ? null
                      : () => account.connect(row.computerId),
                  menu: row.saved ? _savedMenu(context, row) : null,
                ),
              ),
            ),
          const SizedBox(height: 20),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 1),
                child: CanopyIcon(
                  glyph: CanopyGlyph.lock,
                  size: 16,
                  tint: colors.foregroundSecondary,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  'Only computers signed in to your account show up. You’ll '
                  'confirm with a code before anything connects.',
                  style: AppTypography.bodySmall.copyWith(
                    color: colors.foregroundSecondary,
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
      footer: [
        CanopyButton(
          expand: true,
          label: account.finding ? 'Finding computers…' : _searchLabel,
          variant: CanopyButtonVariant.inline,
          loading: account.finding,
          onPressed: account.busy ? null : account.findComputers,
        ),
        const SizedBox(height: 12),
        const SetupHelpCard(),
      ],
    );
  }

  Widget _pairing(List<Widget> progress, List<SetupRow> rows) {
    final row = rows.firstWhere((row) => row.pairingCode != null);
    return SetupLayout(
      header: [...progress, _Title('Check the code on your computer')],
      body: SetupPairing(
        key: ValueKey(
          row.saved
              ? 'computer-connect-saved-${row.computerId}'
              : 'computer-connect-peer-${row.computerId}',
        ),
        row: row,
      ),
      footer: [
        SetupPairingStatus(
          row: row,
          onCancel: () => _account.cancelConnect(row.computerId),
        ),
      ],
    );
  }

  Widget _none(List<Widget> progress) => SetupLayout(
    header: [...progress, _Title('No computers found yet')],
    body: const SetupNoneFound(),
    footer: [
      CanopyButton(
        expand: true,
        label: 'Search again',
        onPressed: _account.busy ? null : _account.findComputers,
      ),
      const SizedBox(height: 4),
      const Center(child: SetupSourceLink()),
    ],
  );

  Widget _savedMenu(BuildContext context, SetupRow row) =>
      PopupMenuButton<String>(
        tooltip: 'Options for ${row.name}',
        icon: CanopyIcon(
          glyph: CanopyGlyph.dotGrid1x3Horizontal,
          tint: AppColors.of(context).foregroundSecondary,
        ),
        onSelected: (value) {
          if (value == 'forget') unawaited(_forget(context, row));
          if (value == 'disconnect') {
            unawaited(_account.disconnect(row.computerId));
          }
        },
        itemBuilder: (_) => [
          if (row.reconnect)
            const PopupMenuItem(value: 'disconnect', child: Text('Disconnect')),
          const PopupMenuItem(value: 'forget', child: Text('Forget computer')),
        ],
      );
}

class _Title extends StatelessWidget {
  const _Title(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Semantics(
    header: true,
    child: Text(
      text,
      style: AppTypography.largeTitle.copyWith(
        color: AppColors.of(context).foreground,
      ),
    ),
  );
}

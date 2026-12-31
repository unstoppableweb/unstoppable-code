import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:mobile/data/models/composer_command.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

import 'package:mobile/ui/core/chat/view_models/composer_command_menu.dart';

final class ComposerCommandSource {
  const ComposerCommandSource({
    required this.scope,
    this.load,
    this.enable,
    this.resolve,
    this.revision,
    this.unsettled,
  });

  final Object scope;

  final Future<List<ComposerCommand>> Function()? load;

  final Object? Function()? revision;

  final bool Function()? unsettled;

  final Future<bool> Function(ComposerCommand command)? enable;

  final Future<String?> Function(ComposerCommand command)? resolve;
}

enum ComposerCommandsStatus { idle, loading, loaded, failed }

const String kComposerEnableFailedMessage =
    'Could not enable that item. Try again or use the Plugins picker.';

class ComposerMenuController extends ChangeNotifier with DisposeSafeNotifier {
  ComposerMenuController(this._draft) {
    _draft.addListener(_onDraftChanged);
  }

  final TextEditingController _draft;

  ComposerCommandSource? _source;
  List<ComposerAction> _actions = const [];
  bool _enabled = false;
  bool _dollar = false;
  bool _focused = false;
  ComposerTrigger? _trigger;

  TextEditingValue? _closedAt;

  bool _wasOpen = false;

  bool _unsettled = false;

  Object? _scope;
  Object? _revision;
  ComposerCommandsStatus _status = ComposerCommandsStatus.idle;
  List<ComposerCommand> _commands = const [];
  int _loadGeneration = 0;

  ComposerCommand? _enabling;
  String? _enableError;

  ComposerTrigger? _expandedFor;
  int _selectionGeneration = 0;

  bool get isOpen =>
      _enabled && _focused && _trigger != null && _draft.value != _closedAt;

  ComposerTrigger? get trigger => _trigger;
  ComposerCommandsStatus get status => _status;

  ComposerCommand? get enabling => _enabling;

  String? get enableError => _enableError;

  List<ComposerMenuSection> get sections => buildComposerMenu(
    actions: _actions,
    commands: _commands,
    query: _trigger?.query ?? '',
    expanded: _trigger != null && _expandedFor == _trigger,
  );

  void configure({
    required ComposerCommandSource? source,
    required List<ComposerAction> actions,
    required bool enabled,
    required bool dollar,
  }) {
    _source = source;
    _actions = actions;
    _enabled = enabled && source != null;
    if (dollar != _dollar) {
      _dollar = dollar;
      _trigger = findComposerTrigger(_draft.value, dollar: dollar);
    }
    if (source?.scope != _scope) {
      _scope = source?.scope;
      _selectionGeneration++;
      _expandedFor = null;
      _loadGeneration++;
      _commands = const [];
      _status = ComposerCommandsStatus.idle;
    }
    _loadIfOpen();
  }

  void setFocused(bool focused) {
    if (_focused == focused) return;
    _focused = focused;
    _loadIfOpen();
    notifyListenersSafe();
  }

  void retry() {
    _status = ComposerCommandsStatus.idle;
    _loadIfOpen();
    notifyListenersSafe();
  }

  void _onDraftChanged() {
    final trigger = findComposerTrigger(_draft.value, dollar: _dollar);
    final reopened = _closedAt != null && _draft.value != _closedAt;
    if (reopened) _closedAt = null;
    if (trigger == _trigger && _enableError == null && !reopened) return;
    if (trigger != _trigger) _expandedFor = null;
    _selectionGeneration++;
    _trigger = trigger;
    _enableError = null;
    _loadIfOpen();
    notifyListenersSafe();
  }

  void _loadIfOpen() {
    final opening = isOpen && !_wasOpen;
    if (!isOpen) {
      _expandedFor = null;
      _selectionGeneration++;
    }
    _wasOpen = isOpen;
    final load = _source?.load;
    if (!isOpen || load == null) return;
    final revision = _source?.revision?.call();
    if (_status != ComposerCommandsStatus.idle) {
      if (revision != _revision) {
        _commands = const [];
      } else if (!opening || !_unsettled) {
        return;
      }
    }
    _revision = revision;
    _unsettled = false;
    final generation = ++_loadGeneration;
    _status = ComposerCommandsStatus.loading;
    unawaited(() async {
      List<ComposerCommand>? commands;
      try {
        commands = await load();
      } catch (_) {
        commands = null;
      }
      if (isDisposed || generation != _loadGeneration) return;
      _commands = commands ?? const [];
      _unsettled = commands != null && (_source?.unsettled?.call() ?? false);
      _status = commands == null
          ? ComposerCommandsStatus.failed
          : ComposerCommandsStatus.loaded;
      notifyListenersSafe();
    }());
  }

  Future<void> select(ComposerMenuEntry entry) async {
    final trigger = _trigger;
    if (trigger == null || !isOpen) return;
    switch (entry) {
      case ComposerShowAllEntry():
        _expandedFor = trigger;
        notifyListenersSafe();
      case ComposerActionEntry(:final action):
        if (action.disabledReason != null) return;
        _replace(trigger, '');
        action.onRun();
      case ComposerCommandEntry(:final command):
        if (command.unavailableReason != null || _enabling != null) return;
        final String? insertion;
        if (command.requiresResolution) {
          final resolve = _source?.resolve;
          insertion = resolve == null
              ? null
              : await _prepare(command, trigger, () => resolve(command));
        } else if (command.needsEnable) {
          final enable = _source?.enable;
          insertion = enable == null
              ? null
              : await _prepare(
                  command,
                  trigger,
                  () async => await enable(command)
                      ? command.insertion(trigger.character)
                      : null,
                );
        } else {
          insertion = command.insertion(trigger.character);
        }
        if (insertion != null) _replace(trigger, insertion);
    }
  }

  Future<String?> _prepare(
    ComposerCommand command,
    ComposerTrigger trigger,
    Future<String?> Function() request,
  ) async {
    final draft = _draft.value;
    final scope = _scope;
    final generation = _selectionGeneration;
    _enabling = command;
    _enableError = null;
    notifyListenersSafe();
    final String? insertion;
    try {
      insertion = await request();
    } catch (_) {
      if (isDisposed) return null;
      _enabling = null;
      if (_draft.value == draft &&
          _scope == scope &&
          generation == _selectionGeneration) {
        _enableError = kComposerEnableFailedMessage;
      }
      notifyListenersSafe();
      return null;
    }
    if (isDisposed) return null;
    _enabling = null;
    if (insertion == null) {
      notifyListenersSafe();
      return null;
    }
    if (_scope == scope) {
      _loadGeneration++;
      _status = ComposerCommandsStatus.idle;
    }
    final current =
        _draft.value == draft &&
        _scope == scope &&
        _trigger == trigger &&
        generation == _selectionGeneration;
    notifyListenersSafe();
    return current ? insertion : null;
  }

  void _replace(ComposerTrigger trigger, String replacement) {
    final next = replaceComposerTrigger(_draft.value, trigger, replacement);
    _closedAt = next;
    _wasOpen = false;
    _draft.value = next;
  }

  @override
  void dispose() {
    _draft.removeListener(_onDraftChanged);
    super.dispose();
  }
}

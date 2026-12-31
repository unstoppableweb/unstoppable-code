import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:mobile/services/speech_recognizer.dart';

enum VoiceDictationState { idle, connecting, listening, error }

enum VoiceDictationIssue { permissionDenied, unavailable, failed }

class VoiceDictationController extends ChangeNotifier {
  VoiceDictationController({required this._draft, required this._recognizer}) {
    _draft.addListener(_onDraftChanged);
  }

  final TextEditingController _draft;
  final SpeechRecognizer _recognizer;

  VoiceDictationState _state = VoiceDictationState.idle;
  VoiceDictationState get state => _state;

  bool _dictated = false;

  bool get dictated => _dictated;

  VoiceDictationIssue? _issue;

  VoiceDictationIssue? takeIssue() {
    final issue = _issue;
    _issue = null;
    return issue;
  }

  int? _anchor;
  int _anchorLength = 0;

  bool _segmentSettled = false;

  String? _lastWritten;

  bool _accepting = false;

  int _sessionGeneration = 0;

  static const _silenceCodes = {'error_no_match', 'error_speech_timeout'};

  static const _permissionCodes = {
    'error_permission',
    'error_speech_recognizer_request_not_authorized',
    'error_speech_recognizer_disabled',
  };

  Future<void> start() async {
    if (_state == VoiceDictationState.connecting ||
        _state == VoiceDictationState.listening) {
      return;
    }
    final generation = ++_sessionGeneration;
    _setState(VoiceDictationState.connecting);
    SpeechRecognizerInitialization initialization;
    try {
      initialization = await _recognizer.initialize(
        onStatus: (status) => _onStatus(generation, status),
        onError: (error) => _onError(generation, error),
      );
    } catch (_) {
      if (!_isCurrent(generation)) return;
      _fail(VoiceDictationIssue.unavailable);
      return;
    }
    if (!_isCurrent(generation)) {
      return;
    }
    switch (initialization) {
      case SpeechRecognizerInitialization.ready:
        break;
      case SpeechRecognizerInitialization.permissionDenied:
        _fail(VoiceDictationIssue.permissionDenied);
        return;
      case SpeechRecognizerInitialization.unavailable:
        _fail(VoiceDictationIssue.unavailable);
        return;
    }
    _anchor = null;
    _anchorLength = 0;
    _segmentSettled = false;
    _lastWritten = _draft.text;
    _accepting = true;
    try {
      await _recognizer.listen(
        onResult: (transcript) => _onResult(generation, transcript),
      );
    } catch (_) {
      if (!_isCurrent(generation)) return;
      _accepting = false;
      _fail(VoiceDictationIssue.failed);
      return;
    }
    if (_state == VoiceDictationState.connecting) {
      _setState(VoiceDictationState.listening);
    }
  }

  Future<void> stop() async {
    if (_state != VoiceDictationState.listening &&
        _state != VoiceDictationState.connecting) {
      return;
    }
    await _recognizer.stop();
  }

  Future<void> abandon() async {
    if (_state != VoiceDictationState.listening &&
        _state != VoiceDictationState.connecting) {
      return;
    }
    _sessionGeneration += 1;
    _accepting = false;
    _setState(VoiceDictationState.idle);
    await _recognizer.cancel();
  }

  void restoreDictatedMarker() {
    if (_dictated) return;
    _dictated = true;
    if (!_disposed) notifyListeners();
  }

  void _fail(VoiceDictationIssue issue) {
    _issue = issue;
    _setState(VoiceDictationState.error);
  }

  bool _isCurrent(int generation) =>
      !_disposed && generation == _sessionGeneration;

  Future<void> _cancelRecognizerQuietly() async {
    try {
      await _recognizer.cancel();
    } catch (_) {}
  }

  void _onStatus(int generation, SpeechRecognizerStatus status) {
    if (!_isCurrent(generation)) return;
    switch (status) {
      case SpeechRecognizerStatus.listening:
        if (_state == VoiceDictationState.connecting) {
          _setState(VoiceDictationState.listening);
        }
      case SpeechRecognizerStatus.notListening:
        break;
      case SpeechRecognizerStatus.done:
        _accepting = false;
        if (_state == VoiceDictationState.listening ||
            _state == VoiceDictationState.connecting) {
          _setState(VoiceDictationState.idle);
        }
    }
  }

  void _onError(int generation, SpeechRecognizerError error) {
    if (!_isCurrent(generation)) return;
    if (_silenceCodes.contains(error.code)) return;
    _accepting = false;
    _fail(
      _permissionCodes.contains(error.code)
          ? VoiceDictationIssue.permissionDenied
          : VoiceDictationIssue.failed,
    );
  }

  void _onResult(int generation, SpeechTranscript transcript) {
    if (!_isCurrent(generation) || !_accepting) return;
    final ends = transcript.isFinal || transcript.isSegmentEnd;
    if (_segmentSettled && !transcript.isFinal) {
      _anchor = null;
      _anchorLength = 0;
      _segmentSettled = false;
    }
    if (transcript.words.isNotEmpty) {
      _write(transcript.words);
    }
    if (ends) _segmentSettled = true;
    if (transcript.isFinal) {
      _accepting = false;
    }
  }

  void _write(String words) {
    final current = _draft.value;
    if (_anchor == null || current.text != _lastWritten) {
      final selection = current.selection;
      final cursor = selection.isValid
          ? selection.end.clamp(0, current.text.length)
          : current.text.length;
      _anchor = cursor;
      _anchorLength = 0;
    }
    final anchor = _anchor!;
    final text = current.text;
    final before = text.substring(0, anchor);
    final after = text.substring(anchor + _anchorLength);
    final needsSpace =
        words.isNotEmpty &&
        before.isNotEmpty &&
        !_isWhitespace(before[before.length - 1]);
    final inserted = needsSpace ? ' $words' : words;
    final next = '$before$inserted$after';
    _anchorLength = inserted.length;
    _lastWritten = next;
    _dictated = true;
    _draft.value = TextEditingValue(
      text: next,
      selection: TextSelection.collapsed(offset: anchor + inserted.length),
    );
  }

  static bool _isWhitespace(String char) => char.trim().isEmpty;

  void _onDraftChanged() {
    if (_draft.text == _lastWritten) return;
    if (_accepting) {
      _sessionGeneration += 1;
      _accepting = false;
      _anchor = null;
      _anchorLength = 0;
      unawaited(_cancelRecognizerQuietly());
      _setState(VoiceDictationState.idle);
    }
    if (_dictated) {
      _dictated = false;
      notifyListeners();
    }
  }

  bool _disposed = false;

  void _setState(VoiceDictationState next) {
    if (_state == next) return;
    _state = next;
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    final shouldCancel =
        _accepting ||
        _state == VoiceDictationState.connecting ||
        _state == VoiceDictationState.listening;
    _disposed = true;
    _sessionGeneration += 1;
    _accepting = false;
    if (shouldCancel) unawaited(_cancelRecognizerQuietly());
    _draft.removeListener(_onDraftChanged);
    super.dispose();
  }
}

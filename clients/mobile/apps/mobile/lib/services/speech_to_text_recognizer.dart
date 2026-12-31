import 'package:flutter/foundation.dart';
import 'package:speech_to_text/speech_recognition_error.dart';
import 'package:speech_to_text/speech_recognition_result.dart';
import 'package:speech_to_text/speech_to_text.dart';

import 'speech_recognizer.dart';

final class SpeechToTextRecognizer implements SpeechRecognizer {
  static const Duration androidPauseFor = Duration(seconds: 5);

  SpeechToTextRecognizer({SpeechToText? plugin})
    : _plugin = plugin ?? SpeechToText();

  final SpeechToText _plugin;

  @override
  Future<SpeechRecognizerInitialization> initialize({
    required SpeechStatusCallback onStatus,
    required SpeechErrorCallback onError,
  }) async {
    void handleStatus(String status) {
      final mapped = switch (status) {
        SpeechToText.listeningStatus => SpeechRecognizerStatus.listening,
        SpeechToText.notListeningStatus => SpeechRecognizerStatus.notListening,
        SpeechToText.doneStatus => SpeechRecognizerStatus.done,
        _ => null,
      };
      if (mapped != null) onStatus(mapped);
    }

    void handleError(SpeechRecognitionError error) {
      onError(
        SpeechRecognizerError(error.errorMsg, permanent: error.permanent),
      );
    }

    final ready = await _plugin.initialize(
      onStatus: handleStatus,
      onError: handleError,
    );
    _plugin.statusListener = handleStatus;
    _plugin.errorListener = handleError;
    if (ready) return SpeechRecognizerInitialization.ready;
    return await _plugin.hasPermission
        ? SpeechRecognizerInitialization.unavailable
        : SpeechRecognizerInitialization.permissionDenied;
  }

  @override
  Future<void> listen({required SpeechResultCallback onResult}) {
    return _plugin.listen(
      onResult: (result) => onResult(
        SpeechTranscript(
          result.recognizedWords,
          isFinal: result.finalResult,
          isSegmentEnd: result.resultTypeValue == ResultType.intermediate,
        ),
      ),
      listenOptions: SpeechListenOptions(
        listenMode: ListenMode.dictation,
        partialResults: true,
        autoPunctuation: true,
        pauseFor: defaultTargetPlatform == TargetPlatform.android
            ? androidPauseFor
            : null,
      ),
    );
  }

  @override
  Future<void> stop() => _plugin.stop();

  @override
  Future<void> cancel() => _plugin.cancel();
}

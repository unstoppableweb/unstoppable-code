abstract interface class SpeechRecognizer {
  Future<SpeechRecognizerInitialization> initialize({
    required SpeechStatusCallback onStatus,
    required SpeechErrorCallback onError,
  });

  Future<void> listen({required SpeechResultCallback onResult});

  Future<void> stop();

  Future<void> cancel();
}

enum SpeechRecognizerInitialization { ready, permissionDenied, unavailable }

typedef SpeechStatusCallback = void Function(SpeechRecognizerStatus status);
typedef SpeechErrorCallback = void Function(SpeechRecognizerError error);
typedef SpeechResultCallback = void Function(SpeechTranscript transcript);

enum SpeechRecognizerStatus { listening, notListening, done }

class SpeechTranscript {
  const SpeechTranscript(
    this.words, {
    required this.isFinal,
    this.isSegmentEnd = false,
  });

  final String words;

  final bool isFinal;

  final bool isSegmentEnd;
}

class SpeechRecognizerError {
  const SpeechRecognizerError(this.code, {required this.permanent});

  final String code;

  final bool permanent;
}

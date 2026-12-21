import AVFoundation
import FirebaseCore
import Flutter
import MediaPlayer
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    if FirebaseApp.app() == nil, FirebaseOptions.defaultOptions() != nil {
      FirebaseApp.configure()
    }
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "FoldRegionsPlugin") {
      FoldRegionsPlugin.register(with: registrar)
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "VoiceCallSession") {
      VoiceCallSession.shared.register(messenger: registrar.messenger())
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "DownloadsChannel") {
      DownloadsChannel.shared.register(messenger: registrar.messenger())
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "NoBackupDirectory") {
      FlutterMethodChannel(
        name: "com.unstoppabledomains.canopy/no_backup_directory",
        binaryMessenger: registrar.messenger()
      ).setMethodCallHandler { call, result in
        guard call.method == "path" else {
          result(FlutterMethodNotImplemented)
          return
        }
        do {
          result(try AppDelegate.noBackupDirectory().path)
        } catch {
          result(
            FlutterError(
              code: "NO_BACKUP_DIRECTORY_ERROR",
              message: error.localizedDescription,
              details: nil))
        }
      }
    }
  }

  /// An Application Support folder excluded from iCloud and Finder backups.
  private static func noBackupDirectory() throws -> URL {
    var url = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
    ).appendingPathComponent("no-backup", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try url.setResourceValues(values)
    return url
  }
}

/// `com.unstoppabledomains.canopy/voice_call`: while a voice mode call runs,
/// a Now Playing card with the call's state and timer whose controls end
/// it, the screen kept awake, and voice mode's short cues. The call's audio
/// (WebRTC's play-and-record session) keeps running in the background
/// through the `audio` background mode. The card never names the chat or
/// the computer. No mute requests come from here.
final class VoiceCallSession {
  static let shared = VoiceCallSession()

  private var channel: FlutterMethodChannel?
  private var targets: [(MPRemoteCommand, Any)] = []
  private var cuePlayers: [AVAudioPlayer] = []
  /// The call's ringback while it rings; one at a time.
  private var ringback: AVAudioPlayer?
  private var title = ""

  func register(messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(
      name: "com.unstoppabledomains.canopy/voice_call", binaryMessenger: messenger)
    channel.setMethodCallHandler { [weak self] call, result in
      guard let self else { return result(nil) }
      let arguments = call.arguments as? [String: Any]
      switch call.method {
      case "begin":
        self.begin(
          title: arguments?["title"] as? String ?? "",
          text: arguments?["text"] as? String ?? "")
        result(true)
      case "update":
        self.update(
          state: arguments?["state"] as? String ?? "",
          startedAtMs: (arguments?["startedAtMs"] as? NSNumber)?.doubleValue)
        result(nil)
      case "keepScreenOn":
        UIApplication.shared.isIdleTimerDisabled = arguments?["on"] as? Bool ?? false
        result(nil)
      case "end":
        self.end()
        result(nil)
      case "playCue":
        if let wav = arguments?["wav"] as? FlutterStandardTypedData {
          self.playCue(wav.data)
        }
        result(nil)
      case "startRingback":
        if let wav = arguments?["wav"] as? FlutterStandardTypedData {
          self.startRingback(wav.data)
        }
        result(nil)
      case "stopRingback":
        self.stopRingback()
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
    self.channel = channel
  }

  private func begin(title: String, text: String) {
    end()
    let center = MPRemoteCommandCenter.shared()
    // Lock-screen pause and stop end the call. A headset or AirPods tap
    // sends togglePlayPause, left unhandled so a reflex tap never hangs up.
    for command in [center.pauseCommand, center.stopCommand] {
      command.isEnabled = true
      let target = command.addTarget { [weak self] _ in
        self?.channel?.invokeMethod("hangUp", arguments: nil)
        return .success
      }
      targets.append((command, target))
    }
    self.title = title
    update(state: text, startedAtMs: nil)
  }

  /// The state as the artist line, and the time since the call first
  /// connected as elapsed time at playback rate 1, so the system runs the
  /// timer and a state change never restarts it (each update recomputes it
  /// from the start). No timer before the first connect. Not marked a live
  /// stream, which would hide the timer.
  private func update(state: String, startedAtMs: Double?) {
    // Rate 1 throughout, so the card offers pause (which hangs up).
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: title,
      MPMediaItemPropertyArtist: state,
      MPNowPlayingInfoPropertyPlaybackRate: 1.0,
    ]
    if let startedAtMs {
      info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = max(
        0, Date().timeIntervalSince1970 - startedAtMs / 1000)
    }
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
  }

  private func end() {
    stopRingback()
    for (command, target) in targets {
      command.removeTarget(target)
      command.isEnabled = false
    }
    targets.removeAll()
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    // Every end lets the screen sleep again, even if Dart's own release
    // never arrives.
    UIApplication.shared.isIdleTimerDisabled = false
  }

  /// Loops the ringback on the call's current route until stopped,
  /// replacing one already playing.
  private func startRingback(_ wav: Data) {
    stopRingback()
    guard let player = try? AVAudioPlayer(data: wav) else { return }
    player.numberOfLoops = -1
    ringback = player
    player.play()
  }

  /// Fades the ringback out over 80 ms, so a stop mid-tone doesn't click,
  /// then stops it.
  private func stopRingback() {
    guard let player = ringback else { return }
    ringback = nil
    player.setVolume(0, fadeDuration: 0.08)
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { player.stop() }
  }

  /// Plays on the call's current route, mixed with the call audio.
  private func playCue(_ wav: Data) {
    guard let player = try? AVAudioPlayer(data: wav) else { return }
    cuePlayers.removeAll { !$0.isPlaying }
    cuePlayers.append(player)
    player.play()
  }
}

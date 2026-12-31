import AVFoundation
import FirebaseCore
import Flutter
import MediaPlayer
import UIKit
import UserNotifications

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

  override func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    guard userInfo["type"] as? String == "bot_decision_clear",
      let decisionId = userInfo["decisionId"] as? String,
      let through = DeliveredDecisionAlerts.since(userInfo)
    else {
      super.application(
        application, didReceiveRemoteNotification: userInfo,
        fetchCompletionHandler: completionHandler)
      return
    }
    DeliveredDecisionAlerts.remove(where: { $0.decisionId == decisionId && $0.since <= through }) {
      completionHandler(.newData)
    }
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
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "DecisionAlerts") {
      DeliveredDecisionAlerts.register(messenger: registrar.messenger())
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

final class VoiceCallSession {
  static let shared = VoiceCallSession()

  private var channel: FlutterMethodChannel?
  private var targets: [(MPRemoteCommand, Any)] = []
  private var cuePlayers: [AVAudioPlayer] = []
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

  private func update(state: String, startedAtMs: Double?) {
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
    UIApplication.shared.isIdleTimerDisabled = false
  }

  private func startRingback(_ wav: Data) {
    stopRingback()
    guard let player = try? AVAudioPlayer(data: wav) else { return }
    player.numberOfLoops = -1
    ringback = player
    player.play()
  }

  private func stopRingback() {
    guard let player = ringback else { return }
    ringback = nil
    player.setVolume(0, fadeDuration: 0.08)
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { player.stop() }
  }

  private func playCue(_ wav: Data) {
    guard let player = try? AVAudioPlayer(data: wav) else { return }
    cuePlayers.removeAll { !$0.isPlaying }
    cuePlayers.append(player)
    player.play()
  }
}

enum DeliveredDecisionAlerts {
  typealias Alert = (decisionId: String, computerId: String?, since: Int64)

  static func since(_ userInfo: [AnyHashable: Any]) -> Int64? {
    (userInfo["since"] as? String).flatMap { Int64($0) }
  }

  static func register(messenger: FlutterBinaryMessenger) {
    FlutterMethodChannel(
      name: "com.unstoppabledomains.canopy/decision_alerts", binaryMessenger: messenger
    ).setMethodCallHandler { call, result in
      guard call.method == "keepOnly",
        let arguments = call.arguments as? [String: Any],
        let computerId = arguments["computerId"] as? String,
        let waiting = arguments["waiting"] as? [String]
      else {
        result(FlutterMethodNotImplemented)
        return
      }
      remove(where: { $0.computerId == computerId && !waiting.contains($0.decisionId) }) {
        result(nil)
      }
    }
  }

  static func remove(
    where settled: @escaping (Alert) -> Bool, completion: @escaping () -> Void
  ) {
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { delivered in
      let identifiers = delivered.map(\.request).filter { request in
        let userInfo = request.content.userInfo
        guard userInfo["type"] as? String == "bot_decision",
          let decisionId = userInfo["decisionId"] as? String
        else { return false }
        return settled((decisionId, userInfo["computerId"] as? String, since(userInfo) ?? 0))
      }.map(\.identifier)
      center.removeDeliveredNotifications(withIdentifiers: identifiers)
      DispatchQueue.main.async(execute: completion)
    }
  }
}

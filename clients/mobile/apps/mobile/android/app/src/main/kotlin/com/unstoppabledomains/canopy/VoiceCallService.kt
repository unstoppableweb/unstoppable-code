package com.unstoppabledomains.canopy

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Person
import android.Manifest
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.io.File

private const val VOICE_CALL_CHANNEL = "com.unstoppabledomains.canopy/voice_call"
private const val NOTIFICATION_CHANNEL_ID = "voice_calls"
private const val NOTIFICATION_ID = 0x7c41
private const val ACTION_START = "com.unstoppabledomains.canopy.voice_call.START"
private const val ACTION_HANG_UP = "com.unstoppabledomains.canopy.voice_call.HANG_UP"
private const val ACTION_MUTE = "com.unstoppabledomains.canopy.voice_call.MUTE"
private const val EXTRA_MUTED = "muted"

/** On the activity intent the notification opens: show the call. */
const val EXTRA_SHOW_VOICE_CALL = "com.unstoppabledomains.canopy.voice_call.SHOW"

/**
 * What the ongoing notification shows. Never the chat's title or the
 * computer's name: only "Voice mode", the call's state and its timer.
 */
data class VoiceCallDisplay(
    val title: String,
    val state: String,
    val muted: Boolean,
    val startedAtMs: Long?,
)

/**
 * Keeps a voice call with a computer running while the app is in the
 * background or the screen is locked: a microphone foreground service with
 * an ongoing call notification (CallStyle on Android 12+) that shows the
 * call's state and timer, and whose Mute and End actions reach Dart.
 *
 * The call itself (WebRTC, the microphone and the speaker) stays in the
 * Flutter engine; this service only holds the process in the foreground.
 */
class VoiceCallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val notification = buildVoiceCallNotification(this, VoiceCallBridge.display)
                // The bridge starts this service only while it may hold the
                // microphone in the foreground. Should Android refuse anyway
                // (the app left the foreground in between), the call goes
                // on without the background hold.
                val promoted = try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        startForeground(
                            NOTIFICATION_ID,
                            notification,
                            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
                        )
                    } else {
                        startForeground(NOTIFICATION_ID, notification)
                    }
                    VoiceCallBridge.serviceRunning = true
                    true
                } catch (error: RuntimeException) {
                    // SecurityException, or ForegroundServiceStartNotAllowedException.
                    false
                }
                // A call that ended while this start was on its way stops
                // only now, after startForeground, which Android requires
                // of a service started with startForegroundService.
                val stopRequested = VoiceCallBridge.startHandled()
                // A newer start still on its way gets its own attempt; only
                // the last one decides whether the hold stands.
                if (!VoiceCallBridge.startsPending) {
                    if (!promoted) VoiceCallBridge.reportHoldLost()
                    if (stopRequested || !promoted) stop()
                }
            }
            ACTION_HANG_UP -> {
                VoiceCallBridge.requestHangUp()
                stop()
            }
            ACTION_MUTE -> {
                // The notification updates once Dart reports the new state.
                VoiceCallBridge.requestMute(intent.getBooleanExtra(EXTRA_MUTED, true))
            }
            else -> stop()
        }
        // A call can't be resumed after the process dies, so don't restart.
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swiping the app away ends the call rather than leaving the
        // microphone held with no app to show it.
        VoiceCallBridge.requestHangUp()
        stop()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        VoiceCallBridge.serviceRunning = false
        super.onDestroy()
    }

    private fun stop() {
        VoiceCallBridge.serviceRunning = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        stopSelf()
    }

}

private fun newNotificationBuilder(context: Context): Notification.Builder =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, NOTIFICATION_CHANNEL_ID)
    } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
    }

/** The call's timer from its first connect; none before it. */
private fun Notification.Builder.timer(startedAtMs: Long?): Notification.Builder =
    if (startedAtMs == null) {
        setShowWhen(false).setUsesChronometer(false)
    } else {
        setWhen(startedAtMs).setShowWhen(true).setUsesChronometer(true)
    }

/**
 * The ongoing call notification for [display]. Built by the service when it
 * starts and rebuilt by the bridge on each state change; it alerts only
 * once. Its actions are explicit, immutable intents.
 */
fun buildVoiceCallNotification(context: Context, display: VoiceCallDisplay): Notification {
    val manager = context.getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        manager.createNotificationChannel(
            NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                context.getString(R.string.voice_call_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply { setShowBadge(false) },
        )
    }
    val immutable = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    val open = PendingIntent.getActivity(
        context,
        0,
        Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(EXTRA_SHOW_VOICE_CALL, true),
        immutable,
    )
    val hangUp = PendingIntent.getService(
        context,
        1,
        Intent(context, VoiceCallService::class.java).setAction(ACTION_HANG_UP),
        immutable,
    )
    val mute = PendingIntent.getService(
        context,
        2,
        Intent(context, VoiceCallService::class.java)
            .setAction(ACTION_MUTE)
            .putExtra(EXTRA_MUTED, !display.muted),
        immutable,
    )
    val muteAction = Notification.Action.Builder(
        null,
        context.getString(
            if (display.muted) R.string.voice_call_unmute else R.string.voice_call_mute,
        ),
        mute,
    ).build()
    val builder = newNotificationBuilder(context)
        .setSmallIcon(R.drawable.ic_voice_call)
        .setContentTitle(display.title)
        .setContentText(display.state)
        .setContentIntent(open)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setCategory(Notification.CATEGORY_CALL)
        .timer(display.startedAtMs)
        // The lock screen shows the public version: the same title, state
        // and timer, nothing else.
        .setVisibility(Notification.VISIBILITY_PRIVATE)
        .setPublicVersion(
            newNotificationBuilder(context)
                .setSmallIcon(R.drawable.ic_voice_call)
                .setContentTitle(display.title)
                .setContentText(display.state)
                .setCategory(Notification.CATEGORY_CALL)
                .timer(display.startedAtMs)
                .build(),
        )
        .addAction(muteAction)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        // The system draws and labels CallStyle's own hang-up button.
        val caller = Person.Builder().setName(display.title).setImportant(true).build()
        builder.setStyle(Notification.CallStyle.forOngoingCall(caller, hangUp))
    } else {
        builder.addAction(
            Notification.Action.Builder(
                null,
                context.getString(R.string.voice_call_hang_up),
                hangUp,
            ).build(),
        )
    }
    return builder.build()
}

/**
 * `com.unstoppabledomains.canopy/voice_call`: Dart calls `begin` when a call
 * connects, `update` when its state changes, `keepScreenOn`, `end` when it
 * ends, `playCue` for voice mode's short sounds and `startRingback` /
 * `stopRingback` for the ring while a call rings; native calls `hangUp`
 * when the person ends it from the notification or removes the app, `mute`
 * from the notification's Mute action, and `show` when the notification
 * opens the app.
 */
object VoiceCallBridge {
    private var channel: MethodChannel? = null

    /** What the notification shows now; the service starts with it. */
    var display = VoiceCallDisplay("", "", false, null)
        private set

    /** The service holds the foreground, so its notification may be updated. */
    var serviceRunning = false

    /** Sets or clears the activity window's keep-screen-on flag. */
    var screenOn: ((Boolean) -> Unit)? = null

    // Main thread only: the channel's handler and the service's callbacks.
    // Starts sent to the service that it hasn't handled yet; a call that
    // replaces another can send a second before the first is handled.
    private var pendingStarts = 0
    private var stopWhenStarted = false

    /**
     * The service handled one start. Whether a stop arrived while the last
     * pending start was on its way, which the service performs now that it
     * has called startForeground.
     */
    fun startHandled(): Boolean {
        pendingStarts = maxOf(0, pendingStarts - 1)
        if (pendingStarts > 0) return false
        val stop = stopWhenStarted
        stopWhenStarted = false
        return stop
    }

    val startsPending: Boolean
        get() = pendingStarts > 0

    /** Android refused the foreground service after all. */
    fun reportHoldLost() {
        channel?.invokeMethod("holdLost", null)
    }

    /**
     * A microphone foreground service may start only with the microphone
     * permission granted and the app in the foreground (while-in-use).
     * Checked before starting, so the service never starts when it couldn't
     * call startForeground.
     */
    private fun mayHoldMicrophone(context: Context): Boolean {
        val granted = context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        val state = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(state)
        return granted &&
            state.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }

    fun register(context: Context, messenger: BinaryMessenger) {
        val app = context.applicationContext
        // A new engine starts with no call: a start an earlier engine sent
        // that never reached the service mustn't defer this one's stops.
        pendingStarts = 0
        stopWhenStarted = false
        channel = MethodChannel(messenger, VOICE_CALL_CHANNEL).apply {
            setMethodCallHandler { call, result ->
                when (call.method) {
                    "begin" -> {
                        if (!mayHoldMicrophone(app)) {
                            result.success(false)
                            return@setMethodCallHandler
                        }
                        display = VoiceCallDisplay(
                            call.argument<String>("title").orEmpty(),
                            call.argument<String>("text").orEmpty(),
                            false,
                            null,
                        )
                        val intent = Intent(app, VoiceCallService::class.java)
                            .setAction(ACTION_START)
                        try {
                            stopWhenStarted = false
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                app.startForegroundService(intent)
                            } else {
                                app.startService(intent)
                            }
                            pendingStarts++
                            result.success(true)
                        } catch (error: Exception) {
                            // Android refuses a foreground service started
                            // from the background; the call keeps going
                            // until the app is suspended.
                            result.success(false)
                        }
                    }
                    "end" -> {
                        stopRingback()
                        if (pendingStarts > 0) {
                            // Not promoted yet: stopping now would crash.
                            stopWhenStarted = true
                        } else {
                            app.stopService(Intent(app, VoiceCallService::class.java))
                        }
                        result.success(null)
                    }
                    "update" -> {
                        display = display.copy(
                            state = call.argument<String>("state").orEmpty(),
                            muted = call.argument<Boolean>("muted") == true,
                            startedAtMs = call.argument<Number>("startedAtMs")?.toLong(),
                        )
                        // Only while the service holds the notification: a
                        // notify after it stopped would leave a stray one.
                        if (serviceRunning) {
                            app.getSystemService(NotificationManager::class.java)
                                .notify(NOTIFICATION_ID, buildVoiceCallNotification(app, display))
                        }
                        result.success(null)
                    }
                    "keepScreenOn" -> {
                        screenOn?.invoke(call.argument<Boolean>("on") == true)
                        result.success(null)
                    }
                    "playCue" -> {
                        val wav = call.argument<ByteArray>("wav")
                        if (wav != null) playCue(app, wav)
                        result.success(null)
                    }
                    "startRingback" -> {
                        val wav = call.argument<ByteArray>("wav")
                        if (wav != null) startRingback(app, wav)
                        result.success(null)
                    }
                    "stopRingback" -> {
                        stopRingback()
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            }
        }
    }

    /**
     * Plays a cue on the call's own route, mixed with the call audio. The
     * player prepares off the main thread and its file goes when it ends or
     * fails.
     */
    private fun playCue(context: Context, wav: ByteArray) {
        var file: File? = null
        var player: MediaPlayer? = null
        fun release() {
            player?.release()
            file?.delete()
        }
        try {
            val cue = File.createTempFile("voice-cue", ".wav", context.cacheDir)
            file = cue
            cue.writeBytes(wav)
            val cuePlayer = MediaPlayer()
            player = cuePlayer
            cuePlayer.apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build(),
                )
                setDataSource(cue.absolutePath)
                setOnPreparedListener { it.start() }
                setOnCompletionListener { release() }
                setOnErrorListener { _, _, _ ->
                    release()
                    true
                }
                prepareAsync()
            }
        } catch (error: Exception) {
            // A cue is decoration; the call goes on without it.
            release()
        }
    }

    /** The ringback while a call rings, and its file; main thread only. */
    private var ringback: MediaPlayer? = null
    private var ringbackFile: File? = null
    private val main = Handler(Looper.getMainLooper())

    /**
     * Loops the ringback on the call's route, with the cues' attributes,
     * until [stopRingback]; a new one replaces one already playing.
     */
    private fun startRingback(context: Context, wav: ByteArray) {
        stopRingback()
        try {
            val file = File.createTempFile("voice-ringback", ".wav", context.cacheDir)
            ringbackFile = file
            file.writeBytes(wav)
            val player = MediaPlayer()
            ringback = player
            player.apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build(),
                )
                setDataSource(file.absolutePath)
                isLooping = true
                // Stopped before it was ready: never starts.
                setOnPreparedListener { if (ringback === it) it.start() }
                setOnErrorListener { failed, _, _ ->
                    if (ringback === failed) stopRingback() else failed.release()
                    true
                }
                prepareAsync()
            }
        } catch (error: Exception) {
            // The ring is decoration; the call goes on without it. With no
            // player yet, stopRingback has nothing to release the file with.
            if (ringback == null) {
                ringbackFile?.delete()
                ringbackFile = null
            }
            stopRingback()
        }
    }

    /** Fades the ringback out over 80 ms, then releases it and its file. */
    private fun stopRingback() {
        val player = ringback ?: return
        val file = ringbackFile
        ringback = null
        ringbackFile = null
        fun release() {
            try {
                player.release()
            } finally {
                file?.delete()
            }
        }
        val steps = 4
        for (step in 1..steps) {
            main.postDelayed({
                if (step == steps) {
                    release()
                } else {
                    try {
                        val volume = 1f - step.toFloat() / steps
                        player.setVolume(volume, volume)
                    } catch (error: IllegalStateException) {
                        // Not prepared yet: released on the last step.
                    }
                }
            }, step * 20L)
        }
    }

    fun requestHangUp() {
        channel?.invokeMethod("hangUp", null)
    }

    fun requestMute(muted: Boolean) {
        channel?.invokeMethod("mute", mapOf("muted" to muted))
    }

    /** The notification opened the app; Dart expands the call's view. */
    fun requestShow() {
        channel?.invokeMethod("show", null)
    }
}

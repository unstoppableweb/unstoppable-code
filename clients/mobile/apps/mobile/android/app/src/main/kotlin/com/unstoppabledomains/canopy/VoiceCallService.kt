package com.unstoppabledomains.canopy

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.Manifest
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Build
import android.os.IBinder
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.io.File

private const val VOICE_CALL_CHANNEL = "com.unstoppabledomains.canopy/voice_call"
private const val NOTIFICATION_CHANNEL_ID = "voice_calls"
private const val NOTIFICATION_ID = 0x7c41
private const val ACTION_START = "com.unstoppabledomains.canopy.voice_call.START"
private const val ACTION_HANG_UP = "com.unstoppabledomains.canopy.voice_call.HANG_UP"
private const val EXTRA_TITLE = "title"
private const val EXTRA_TEXT = "text"

/**
 * Keeps a voice call with a computer running while the app is in the
 * background or the screen is locked: a microphone foreground service with
 * an ongoing notification whose Hang up action ends the call in Dart.
 *
 * The call itself (WebRTC, the microphone and the speaker) stays in the
 * Flutter engine; this service only holds the process in the foreground.
 */
class VoiceCallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val notification = buildNotification(
                    intent.getStringExtra(EXTRA_TITLE).orEmpty(),
                    intent.getStringExtra(EXTRA_TEXT).orEmpty(),
                )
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

    private fun stop() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        stopSelf()
    }

    private fun newBuilder(): Notification.Builder =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, NOTIFICATION_CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }

    private fun buildNotification(title: String, text: String): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(
                    NOTIFICATION_CHANNEL_ID,
                    getString(R.string.voice_call_channel_name),
                    NotificationManager.IMPORTANCE_LOW,
                ).apply { setShowBadge(false) },
            )
        }
        val immutable = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            immutable,
        )
        val hangUp = PendingIntent.getService(
            this,
            1,
            Intent(this, VoiceCallService::class.java).setAction(ACTION_HANG_UP),
            immutable,
        )
        return newBuilder()
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_CALL)
            // The lock screen shows the public version, without the
            // computer's name.
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(
                newBuilder()
                    .setSmallIcon(R.drawable.ic_voice_call)
                    .setContentTitle(title)
                    .setCategory(Notification.CATEGORY_CALL)
                    .build(),
            )
            .addAction(
                Notification.Action.Builder(
                    null,
                    getString(R.string.voice_call_hang_up),
                    hangUp,
                ).build(),
            )
            .build()
    }
}

/**
 * `com.unstoppabledomains.canopy/voice_call`: Dart calls `begin` when a call
 * connects, `end` when it ends and `playCue` for voice mode's short sounds;
 * native calls `hangUp` when the person ends it from the notification or
 * removes the app.
 */
object VoiceCallBridge {
    private var channel: MethodChannel? = null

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
                        val intent = Intent(app, VoiceCallService::class.java)
                            .setAction(ACTION_START)
                            .putExtra(EXTRA_TITLE, call.argument<String>("title"))
                            .putExtra(EXTRA_TEXT, call.argument<String>("text"))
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
                        if (pendingStarts > 0) {
                            // Not promoted yet: stopping now would crash.
                            stopWhenStarted = true
                        } else {
                            app.stopService(Intent(app, VoiceCallService::class.java))
                        }
                        result.success(null)
                    }
                    "playCue" -> {
                        val wav = call.argument<ByteArray>("wav")
                        if (wav != null) playCue(app, wav)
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

    fun requestHangUp() {
        channel?.invokeMethod("hangUp", null)
    }
}

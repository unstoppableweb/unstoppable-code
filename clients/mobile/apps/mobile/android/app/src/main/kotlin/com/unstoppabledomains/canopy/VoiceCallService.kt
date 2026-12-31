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

const val EXTRA_SHOW_VOICE_CALL = "com.unstoppabledomains.canopy.voice_call.SHOW"

data class VoiceCallDisplay(
    val title: String,
    val state: String,
    val muted: Boolean,
    val startedAtMs: Long?,
)

class VoiceCallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val notification = buildVoiceCallNotification(this, VoiceCallBridge.display)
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
                    false
                }
                val stopRequested = VoiceCallBridge.startHandled()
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
                VoiceCallBridge.requestMute(intent.getBooleanExtra(EXTRA_MUTED, true))
            }
            else -> stop()
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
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

private fun Notification.Builder.timer(startedAtMs: Long?): Notification.Builder =
    if (startedAtMs == null) {
        setShowWhen(false).setUsesChronometer(false)
    } else {
        setWhen(startedAtMs).setShowWhen(true).setUsesChronometer(true)
    }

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

object VoiceCallBridge {
    private var channel: MethodChannel? = null

    var display = VoiceCallDisplay("", "", false, null)
        private set

    var serviceRunning = false

    var screenOn: ((Boolean) -> Unit)? = null

    private var pendingStarts = 0
    private var stopWhenStarted = false

    fun startHandled(): Boolean {
        pendingStarts = maxOf(0, pendingStarts - 1)
        if (pendingStarts > 0) return false
        val stop = stopWhenStarted
        stopWhenStarted = false
        return stop
    }

    val startsPending: Boolean
        get() = pendingStarts > 0

    fun reportHoldLost() {
        channel?.invokeMethod("holdLost", null)
    }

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
                            result.success(false)
                        }
                    }
                    "end" -> {
                        stopRingback()
                        if (pendingStarts > 0) {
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
            release()
        }
    }

    private var ringback: MediaPlayer? = null
    private var ringbackFile: File? = null
    private val main = Handler(Looper.getMainLooper())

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
                setOnPreparedListener { if (ringback === it) it.start() }
                setOnErrorListener { failed, _, _ ->
                    if (ringback === failed) stopRingback() else failed.release()
                    true
                }
                prepareAsync()
            }
        } catch (error: Exception) {
            if (ringback == null) {
                ringbackFile?.delete()
                ringbackFile = null
            }
            stopRingback()
        }
    }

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

    fun requestShow() {
        channel?.invokeMethod("show", null)
    }
}

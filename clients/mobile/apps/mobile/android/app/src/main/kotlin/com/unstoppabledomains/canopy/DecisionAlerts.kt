package com.unstoppabledomains.canopy

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

private const val DECISION_ALERTS_CHANNEL = "com.unstoppabledomains.canopy/decision_alerts"
private const val DECISION_TAG_PREFIX = "bot_decision_"

object DecisionAlerts {
    fun register(context: Context, messenger: BinaryMessenger) {
        MethodChannel(messenger, DECISION_ALERTS_CHANNEL).setMethodCallHandler { call, result ->
            val computerId = call.argument<String>("computerId")
            val waiting = call.argument<List<String>>("waiting")
            if (call.method != "keepOnly" || computerId == null || waiting == null) {
                result.notImplemented()
                return@setMethodCallHandler
            }
            cancel(context) { decision, computer, _ -> computer == computerId && decision !in waiting }
            result.success(null)
        }
    }

    fun cancel(
        context: Context,
        settled: (decisionId: String, computerId: String, since: Long) -> Boolean,
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        for (shown in manager.activeNotifications) {
            val tag = shown.tag ?: continue
            if (!tag.startsWith(DECISION_TAG_PREFIX)) continue
            val (decisionId, computerId, since) = (tag.split(':') + listOf("", ""))
            if (settled(decisionId, computerId, since.toLongOrNull() ?: 0)) {
                manager.cancel(tag, shown.id)
            }
        }
    }
}

class DecisionAlertClearReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.getStringExtra("type") != "bot_decision_clear") return
        val settled = intent.getStringExtra("decisionId") ?: return
        val through = intent.getStringExtra("since")?.toLongOrNull() ?: return
        DecisionAlerts.cancel(context) { decisionId, _, since ->
            decisionId == settled && since <= through
        }
    }
}

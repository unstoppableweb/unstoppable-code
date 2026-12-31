package com.unstoppabledomains.canopy

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel

private const val NETWORK_CHANGES_CHANNEL = "com.unstoppabledomains.canopy/network_changes"

object NetworkChangesBridge {
    private var stream: DefaultNetworkStream? = null

    fun register(context: Context, messenger: BinaryMessenger) {
        unregister()
        val next = DefaultNetworkStream(context)
        stream = next
        EventChannel(messenger, NETWORK_CHANGES_CHANNEL).setStreamHandler(next)
    }

    fun unregister() {
        stream?.onCancel(null)
        stream = null
    }

    private class DefaultNetworkStream(context: Context) : EventChannel.StreamHandler {
        private val connectivity = context.getSystemService(ConnectivityManager::class.java)
        private val main = Handler(Looper.getMainLooper())
        private var callback: ConnectivityManager.NetworkCallback? = null

        override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
            if (connectivity == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
            onCancel(null)
            val next = object : ConnectivityManager.NetworkCallback() {
                private var current: Network? = connectivity.activeNetwork

                override fun onAvailable(network: Network) {
                    if (network == current) return
                    current = network
                    main.post { events.success(null) }
                }

                override fun onLost(network: Network) {
                    if (network == current) current = null
                }
            }
            try {
                connectivity.registerDefaultNetworkCallback(next)
                callback = next
            } catch (_: RuntimeException) {
            }
        }

        override fun onCancel(arguments: Any?) {
            val registered = callback ?: return
            callback = null
            try {
                connectivity?.unregisterNetworkCallback(registered)
            } catch (_: IllegalArgumentException) {
            }
        }
    }
}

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

/**
 * Sends one event each time the device's default network becomes a different
 * available network: Wi-Fi coming back, or a switch between Wi-Fi and mobile
 * data. Android drops sockets bound to a network it loses, so the Computer
 * Connect core reconnects on these events instead of waiting out its backoff.
 * The network in use when Dart starts listening is not reported.
 */
object NetworkChangesBridge {
    // One engine at a time; a new one replaces the previous registration.
    private var stream: DefaultNetworkStream? = null

    fun register(context: Context, messenger: BinaryMessenger) {
        unregister()
        val next = DefaultNetworkStream(context)
        stream = next
        EventChannel(messenger, NETWORK_CHANGES_CHANNEL).setStreamHandler(next)
    }

    /**
     * Stops the network callback when the engine goes away, which doesn't
     * always cancel the Dart stream, so it can't outlive the engine.
     */
    fun unregister() {
        stream?.onCancel(null)
        stream = null
    }

    private class DefaultNetworkStream(context: Context) : EventChannel.StreamHandler {
        private val connectivity = context.getSystemService(ConnectivityManager::class.java)
        private val main = Handler(Looper.getMainLooper())
        private var callback: ConnectivityManager.NetworkCallback? = null

        override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
            // Default-network callbacks need API 24; older releases send none.
            if (connectivity == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
            onCancel(null)
            val next = object : ConnectivityManager.NetworkCallback() {
                // Read on the callback thread only. Android reports the
                // current default network right after registering; it matches
                // this and is not sent.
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
                // Too many callbacks or a missing permission: no events, and
                // the core keeps its own retry timing.
            }
        }

        override fun onCancel(arguments: Any?) {
            val registered = callback ?: return
            callback = null
            try {
                connectivity?.unregisterNetworkCallback(registered)
            } catch (_: IllegalArgumentException) {
                // Already unregistered.
            }
        }
    }
}

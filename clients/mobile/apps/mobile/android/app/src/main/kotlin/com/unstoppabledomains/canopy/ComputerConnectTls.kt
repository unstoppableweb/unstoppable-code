package com.unstoppabledomains.canopy

import android.content.Context
import android.util.Log

object ComputerConnectTls {
    @JvmStatic private external fun nativeInit(context: Context): Boolean

    fun init(context: Context) {
        try {
            System.loadLibrary("cc_ffi_dart")
            if (!nativeInit(context)) Log.e("ComputerConnectTls", "Platform verifier unavailable")
        } catch (error: UnsatisfiedLinkError) {
            Log.e("ComputerConnectTls", "Computer Connect core not loaded", error)
        }
    }
}

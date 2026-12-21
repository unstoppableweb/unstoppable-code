package com.unstoppabledomains.canopy

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import androidx.core.content.FileProvider
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

private const val DOWNLOADS_CHANNEL = "com.unstoppabledomains.canopy/downloads"

/** Serves the files [DownloadsBridge] saves before Android 10 to other apps. */
class DownloadsFileProvider : FileProvider()

/**
 * `com.unstoppabledomains.canopy/downloads`: saves a file the phone
 * downloaded from a computer to the shared Downloads folder, and opens it in
 * the app the phone uses for its type.
 *
 * Android 10 and later save through MediaStore, which needs no storage
 * permission. Earlier releases keep the file in this app's own Downloads
 * folder and share it through [DownloadsFileProvider].
 */
internal class DownloadsBridge(private val activity: Activity) {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    fun register(messenger: BinaryMessenger) {
        MethodChannel(messenger, DOWNLOADS_CHANNEL).setMethodCallHandler { call, result ->
            when (call.method) {
                "save" -> {
                    val path = call.argument<String>("path")
                    val name = call.argument<String>("name")
                    val mimeType = call.argument<String>("mimeType")
                    if (path == null || name == null || mimeType == null) {
                        result.error("BAD_ARGS", "save needs path, name and mimeType", null)
                        return@setMethodCallHandler
                    }
                    try {
                        io.execute {
                            try {
                                val saved = save(File(path), name, mimeType)
                                main.post { result.success(saved.toString()) }
                            } catch (error: Exception) {
                                main.post { result.error("SAVE_FAILED", error.message, null) }
                            }
                        }
                    } catch (_: RejectedExecutionException) {
                        // The engine is being torn down.
                        result.error("SAVE_FAILED", "The app is closing", null)
                    }
                }
                "open" -> {
                    val saved = call.argument<String>("saved")
                    val mimeType = call.argument<String>("mimeType")
                    if (saved == null || mimeType == null) {
                        result.error("BAD_ARGS", "open needs saved and mimeType", null)
                        return@setMethodCallHandler
                    }
                    result.success(open(Uri.parse(saved), mimeType))
                }
                else -> result.notImplemented()
            }
        }
    }

    fun dispose() {
        io.shutdown()
    }

    private fun save(file: File, name: String, mimeType: String): Uri =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveToMediaStore(file, name, mimeType)
        } else {
            saveToAppFolder(file, name)
        }

    /** MediaStore renames the file when [name] is taken. */
    private fun saveToMediaStore(file: File, name: String, mimeType: String): Uri {
        val resolver = activity.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IllegalStateException("Downloads refused the file")
        try {
            resolver.openOutputStream(uri)?.use { output ->
                file.inputStream().use { input -> input.copyTo(output) }
            } ?: throw IllegalStateException("Downloads could not be written")
            values.clear()
            values.put(MediaStore.MediaColumns.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
            return uri
        } catch (error: Exception) {
            resolver.delete(uri, null, null)
            throw error
        }
    }

    private fun saveToAppFolder(file: File, name: String): Uri {
        val folder = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
            ?: File(activity.filesDir, "downloads")
        folder.mkdirs()
        val target = uniqueFile(folder, File(name).name)
        try {
            file.copyTo(target)
        } catch (error: Exception) {
            // A partial copy would take the name from the next attempt.
            target.delete()
            throw error
        }
        return FileProvider.getUriForFile(
            activity,
            "${activity.packageName}.downloads",
            target,
        )
    }

    /** `name`, or `name (1).ext` and so on when it is taken. */
    private fun uniqueFile(folder: File, name: String): File {
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val extension = if (dot > 0) name.substring(dot) else ""
        var candidate = File(folder, name)
        var n = 1
        while (candidate.exists()) {
            candidate = File(folder, "$stem ($n)$extension")
            n++
        }
        return candidate
    }

    /** False when no app on the phone opens [mimeType]. */
    private fun open(uri: Uri, mimeType: String): Boolean {
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, mimeType)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        return try {
            activity.startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
    }
}

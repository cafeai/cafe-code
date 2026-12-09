package com.cafeai.cafecode

import android.content.Context
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.IOException

sealed class AssetResolution {
    data class Serve(val assetPath: String, val mimeType: String) : AssetResolution()
    data object NotFound : AssetResolution()
}

object WebBundlePaths {
    private val STATIC_ASSET_PREFIXES = listOf("assets/", "api/", "attachments/")

    fun mimeTypeForPath(path: String): String {
        val filename = path.substringAfterLast('/')
        val ext = filename.substringAfterLast('.', "").lowercase()
        return when (ext) {
            "html", "htm" -> "text/html"
            "js", "mjs" -> "application/javascript"
            "css" -> "text/css"
            "svg" -> "image/svg+xml"
            "json" -> "application/json"
            "webmanifest" -> "application/manifest+json"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "ico" -> "image/x-icon"
            "woff" -> "font/woff"
            "woff2" -> "font/woff2"
            "ttf" -> "font/ttf"
            "wasm" -> "application/wasm"
            "txt" -> "text/plain"
            else -> "application/octet-stream"
        }
    }

    fun isUtf8TextMimeType(mimeType: String): Boolean {
        return mimeType.startsWith("text/") ||
            mimeType == "application/javascript" ||
            mimeType == "application/json" ||
            mimeType == "application/manifest+json" ||
            mimeType == "image/svg+xml"
    }

    fun resolveWebAssetRequest(
        rawPath: String,
        assetExists: (String) -> Boolean,
    ): AssetResolution {
        if (rawPath.any { it == '\\' || it.code < 32 }) {
            return AssetResolution.NotFound
        }
        val cleanPath = rawPath.trimStart('/')
        if (cleanPath.isEmpty()) {
            return if (assetExists("web/index.html")) {
                AssetResolution.Serve("web/index.html", "text/html")
            } else {
                AssetResolution.NotFound
            }
        }
        val segments = cleanPath.split('/')
        if (segments.any { it.isEmpty() || it == "." || it == ".." }) {
            return AssetResolution.NotFound
        }
        val candidate = "web/$cleanPath"
        if (assetExists(candidate)) {
            return AssetResolution.Serve(candidate, mimeTypeForPath(cleanPath))
        }
        val lastSegment = segments.last()
        val hasExplicitExtension = lastSegment.contains('.') && !lastSegment.startsWith('.')
        if (hasExplicitExtension || STATIC_ASSET_PREFIXES.any { cleanPath.startsWith(it) }) {
            return AssetResolution.NotFound
        }
        return if (assetExists("web/index.html")) {
            AssetResolution.Serve("web/index.html", "text/html")
        } else {
            AssetResolution.NotFound
        }
    }
}

class WebBundlePathHandler(private val context: Context) : WebViewAssetLoader.PathHandler {
    private fun assetExists(assetPath: String): Boolean {
        return try {
            context.assets.open(assetPath).use { true }
        } catch (_: IOException) {
            false
        }
    }

    override fun handle(path: String): WebResourceResponse {
        return when (val resolved = WebBundlePaths.resolveWebAssetRequest(path, ::assetExists)) {
            is AssetResolution.NotFound -> WebResourceResponse(
                "text/plain",
                "utf-8",
                404,
                "Not Found",
                emptyMap(),
                ByteArrayInputStream(ByteArray(0)),
            )

            is AssetResolution.Serve -> {
                val encoding = if (WebBundlePaths.isUtf8TextMimeType(resolved.mimeType)) "utf-8" else null
                try {
                    val stream = context.assets.open(resolved.assetPath)
                    WebResourceResponse(
                        resolved.mimeType,
                        encoding,
                        200,
                        "OK",
                        emptyMap(),
                        stream,
                    )
                } catch (_: IOException) {
                    WebResourceResponse(
                        "text/plain",
                        "utf-8",
                        404,
                        "Not Found",
                        emptyMap(),
                        ByteArrayInputStream(ByteArray(0)),
                    )
                }
            }
        }
    }
}

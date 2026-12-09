package com.cafeai.cafecode

import org.junit.Assert.assertEquals
import org.junit.Test

class WebBundlePathHandlerTest {

    private val knownAssets = setOf(
        "web/index.html",
        "web/manifest.webmanifest",
        "web/assets/app-123.js",
        "web/assets/app-123.css",
        "web/assets/font.woff2",
    )

    private fun exists(path: String): Boolean = path in knownAssets

    @Test
    fun servesRootAndSpaRoutesAsIndexHtml() {
        assertEquals(
            AssetResolution.Serve("web/index.html", "text/html"),
            WebBundlePaths.resolveWebAssetRequest("", ::exists),
        )
        assertEquals(
            AssetResolution.Serve("web/index.html", "text/html"),
            WebBundlePaths.resolveWebAssetRequest("/", ::exists),
        )
        assertEquals(
            AssetResolution.Serve("web/index.html", "text/html"),
            WebBundlePaths.resolveWebAssetRequest("/relay/connect", ::exists),
        )
        assertEquals(
            AssetResolution.Serve("web/index.html", "text/html"),
            WebBundlePaths.resolveWebAssetRequest("threads/thread-123", ::exists),
        )
    }

    @Test
    fun servesStaticAssetsWithExactMimeTypes() {
        assertEquals(
            AssetResolution.Serve("web/assets/app-123.js", "application/javascript"),
            WebBundlePaths.resolveWebAssetRequest("/assets/app-123.js", ::exists),
        )
        assertEquals(
            AssetResolution.Serve("web/assets/app-123.css", "text/css"),
            WebBundlePaths.resolveWebAssetRequest("/assets/app-123.css", ::exists),
        )
        assertEquals(
            AssetResolution.Serve("web/assets/font.woff2", "font/woff2"),
            WebBundlePaths.resolveWebAssetRequest("/assets/font.woff2", ::exists),
        )
        assertEquals(
            AssetResolution.Serve("web/manifest.webmanifest", "application/manifest+json"),
            WebBundlePaths.resolveWebAssetRequest("/manifest.webmanifest", ::exists),
        )
    }

    @Test
    fun returnsNotFoundForMissingStaticFilesAndTraversalAttempts() {
        assertEquals(
            AssetResolution.NotFound,
            WebBundlePaths.resolveWebAssetRequest("/assets/missing.js", ::exists),
        )
        assertEquals(
            AssetResolution.NotFound,
            WebBundlePaths.resolveWebAssetRequest("/missing-icon.png", ::exists),
        )
        assertEquals(
            AssetResolution.NotFound,
            WebBundlePaths.resolveWebAssetRequest("/api/health", ::exists),
        )
        assertEquals(
            AssetResolution.NotFound,
            WebBundlePaths.resolveWebAssetRequest("/../secret", ::exists),
        )
        assertEquals(
            AssetResolution.NotFound,
            WebBundlePaths.resolveWebAssetRequest("/assets/../../etc/passwd", ::exists),
        )
        assertEquals(
            AssetResolution.NotFound,
            WebBundlePaths.resolveWebAssetRequest("/assets\\bad", ::exists),
        )
        assertEquals(
            AssetResolution.NotFound,
            WebBundlePaths.resolveWebAssetRequest("/bad\u0000path", ::exists),
        )
    }
}

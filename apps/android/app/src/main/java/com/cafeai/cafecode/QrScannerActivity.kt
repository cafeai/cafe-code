package com.cafeai.cafecode

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.OptIn
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

internal fun interface CameraBindingRelease {
    fun release()
}

internal class QrScannerController<Provider : Any>(
    private val isActivityActive: () -> Boolean,
    private val onDeliverResult: (String) -> Unit,
    private val onCancelResult: () -> Unit,
    private val onShutdownExecutor: () -> Unit,
    private val onCloseScanner: () -> Unit,
) {
    private enum class State {
        ACTIVE,
        DELIVERED,
        CANCELED,
        DESTROYED,
    }

    private val state = AtomicReference(State.ACTIVE)
    private val resourcesReleased = AtomicBoolean(false)
    private var activeBinding: CameraBindingRelease? = null
    private var cameraStartRequested = false

    fun canStartCamera(): Boolean {
        if (!isActiveNow() || cameraStartRequested) {
            return false
        }
        cameraStartRequested = true
        return true
    }

    fun canAnalyzeFrame(): Boolean = state.get() == State.ACTIVE

    fun onPermissionResult(granted: Boolean, startCamera: () -> Unit) {
        if (!isActiveNow()) return
        if (granted) {
            startCamera()
        } else {
            cancelIfActive()
        }
    }

    fun onCameraProviderReady(
        resolveProvider: () -> Provider,
        bindCamera: (Provider) -> CameraBindingRelease,
    ) {
        if (!isActiveNow()) return
        val provider = try {
            resolveProvider()
        } catch (e: Exception) {
            if (e is InterruptedException) {
                Thread.currentThread().interrupt()
            }
            cancelIfActive()
            return
        }
        if (!isActiveNow()) return
        val binding = try {
            bindCamera(provider)
        } catch (e: Exception) {
            if (e is InterruptedException) {
                Thread.currentThread().interrupt()
            }
            cancelIfActive()
            return
        }
        if (!isActiveNow()) {
            releaseQuietly(binding)
            return
        }
        val previous = activeBinding
        activeBinding = binding
        if (previous != null && previous !== binding) {
            releaseQuietly(previous)
        }
    }

    fun onCameraFailure() {
        cancelIfActive()
    }

    fun onUserCancel() {
        cancelIfActive()
    }

    fun onBarcodeScanned(rawValue: String) {
        if (rawValue.isEmpty() || !isActiveNow()) return
        if (state.compareAndSet(State.ACTIVE, State.DELIVERED)) {
            onDeliverResult(rawValue)
        }
    }

    fun onDestroy() {
        state.set(State.DESTROYED)
        val binding = activeBinding
        activeBinding = null
        if (binding != null) {
            releaseQuietly(binding)
        }
        if (resourcesReleased.compareAndSet(false, true)) {
            runQuietly(onShutdownExecutor)
            runQuietly(onCloseScanner)
        }
    }

    private fun isActiveNow(): Boolean = state.get() == State.ACTIVE && isActivityActive()

    private fun cancelIfActive() {
        if (!isActivityActive()) return
        if (state.compareAndSet(State.ACTIVE, State.CANCELED)) {
            onCancelResult()
        }
    }

    private fun releaseQuietly(binding: CameraBindingRelease) {
        runQuietly { binding.release() }
    }

    private fun runQuietly(action: () -> Unit) {
        try {
            action()
        } catch (_: Exception) {
            // Ensure remaining teardown steps still execute.
        }
    }
}

class QrScannerActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_QR_VALUE = "com.cafeai.cafecode.EXTRA_QR_VALUE"
    }

    private lateinit var previewView: PreviewView
    private var cameraExecutor: ExecutorService? = null
    @Volatile
    private var scanner: BarcodeScanner? = null
    private val scannerController = QrScannerController<ProcessCameraProvider>(
        isActivityActive = { !isFinishing && !isDestroyed },
        onDeliverResult = { rawValue ->
            runOnUiThread {
                if (!isFinishing && !isDestroyed) {
                    setResult(RESULT_OK, Intent().putExtra(EXTRA_QR_VALUE, rawValue))
                    finish()
                }
            }
        },
        onCancelResult = {
            if (!isFinishing && !isDestroyed) {
                setResult(RESULT_CANCELED)
                finish()
            }
        },
        onShutdownExecutor = {
            val executor = cameraExecutor
            cameraExecutor = null
            executor?.shutdown()
        },
        onCloseScanner = {
            val client = scanner
            scanner = null
            client?.close()
        },
    )

    private val requestCameraPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            scannerController.onPermissionResult(granted) {
                startCamera()
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)

        cameraExecutor = Executors.newSingleThreadExecutor()
        val options = BarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .build()
        scanner = BarcodeScanning.getClient(options)

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
        }
        previewView = PreviewView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        }
        root.addView(previewView)

        val overlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.argb(144, 0, 0, 0))
            val padH = dp(16)
            val padV = dp(12)
            setPadding(padH, padV, padH, padV)
        }
        val titleView = TextView(this).apply {
            text = "Scan relay QR code"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val cancelButton = Button(this).apply {
            text = "Cancel"
            setOnClickListener {
                scannerController.onUserCancel()
            }
        }
        topBar.addView(titleView)
        topBar.addView(cancelButton)

        val spacer = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f,
            )
        }
        val bottomHint = TextView(this).apply {
            text = "Point at the QR code shown in Settings → Connections → Relay"
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setBackgroundColor(Color.argb(144, 0, 0, 0))
            val pad = dp(16)
            setPadding(pad, pad, pad, pad)
        }
        overlay.addView(topBar)
        overlay.addView(spacer)
        overlay.addView(bottomHint)

        ViewCompat.setOnApplyWindowInsetsListener(overlay) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        root.addView(overlay)
        setContentView(root)

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            startCamera()
        } else {
            try {
                requestCameraPermission.launch(Manifest.permission.CAMERA)
            } catch (_: Exception) {
                scannerController.onCameraFailure()
            }
        }
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics,
        ).toInt()
    }

    private fun startCamera() {
        if (!scannerController.canStartCamera()) return
        try {
            val providerFuture = ProcessCameraProvider.getInstance(this)
            providerFuture.addListener(
                {
                    scannerController.onCameraProviderReady(
                        resolveProvider = { providerFuture.get() },
                        bindCamera = ::bindCameraUseCases,
                    )
                },
                ContextCompat.getMainExecutor(this),
            )
        } catch (_: Exception) {
            scannerController.onCameraFailure()
        }
    }

    private fun bindCameraUseCases(provider: ProcessCameraProvider): CameraBindingRelease {
        val executor = cameraExecutor ?: throw IllegalStateException("Camera executor unavailable")
        val preview = Preview.Builder().build().also {
            it.surfaceProvider = previewView.surfaceProvider
        }
        val analysis = ImageAnalysis.Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .build()
            .also { imageAnalysis ->
                imageAnalysis.setAnalyzer(executor, ::analyzeImage)
            }
        try {
            provider.unbindAll()
            provider.bindToLifecycle(
                this,
                CameraSelector.DEFAULT_BACK_CAMERA,
                preview,
                analysis,
            )
        } catch (e: Exception) {
            try {
                analysis.clearAnalyzer()
            } catch (_: Exception) {
                // Best-effort analyzer release.
            }
            try {
                preview.setSurfaceProvider(null)
            } catch (_: Exception) {
                // Best-effort surface release.
            }
            throw e
        }
        return CameraBindingRelease {
            try {
                analysis.clearAnalyzer()
            } catch (_: Exception) {
                // Best-effort analyzer release.
            }
            try {
                preview.setSurfaceProvider(null)
            } catch (_: Exception) {
                // Best-effort surface release.
            }
            provider.unbind(preview, analysis)
        }
    }

    @OptIn(ExperimentalGetImage::class)
    private fun analyzeImage(imageProxy: ImageProxy) {
        val mediaImage = imageProxy.image
        val activeScanner = scanner
        if (mediaImage == null || activeScanner == null || !scannerController.canAnalyzeFrame()) {
            imageProxy.close()
            return
        }
        val task = try {
            val image = InputImage.fromMediaImage(mediaImage, imageProxy.imageInfo.rotationDegrees)
            activeScanner.process(image)
        } catch (_: Exception) {
            imageProxy.close()
            return
        }
        task
            .addOnSuccessListener { barcodes ->
                val rawValue = barcodes
                    .asSequence()
                    .mapNotNull { it.rawValue }
                    .firstOrNull { it.isNotEmpty() }
                if (rawValue != null) {
                    scannerController.onBarcodeScanned(rawValue)
                }
            }
            .addOnCompleteListener {
                imageProxy.close()
            }
    }

    override fun onDestroy() {
        scannerController.onDestroy()
        super.onDestroy()
    }
}

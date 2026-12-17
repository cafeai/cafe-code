package com.cafeai.cafecode

import java.util.concurrent.ExecutionException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class QrScannerActivityTest {

    @Test
    fun cancelsGracefullyWhenCameraProviderFutureFails() {
        val delivered = mutableListOf<String>()
        var cancelCount = 0
        var bindCount = 0
        val controller = QrScannerController<String>(
            isActivityActive = { true },
            onDeliverResult = { delivered.add(it) },
            onCancelResult = { cancelCount += 1 },
            onShutdownExecutor = {},
            onCloseScanner = {},
        )

        controller.onCameraProviderReady(
            resolveProvider = { throw ExecutionException(IllegalStateException("camera unavailable")) },
            bindCamera = {
                bindCount += 1
                CameraBindingRelease {}
            },
        )

        assertEquals(0, bindCount)
        assertEquals(1, cancelCount)
        assertTrue(delivered.isEmpty())
        assertFalse(controller.canAnalyzeFrame())

        var interruptCancelCount = 0
        val interruptedController = QrScannerController<String>(
            isActivityActive = { true },
            onDeliverResult = {},
            onCancelResult = { interruptCancelCount += 1 },
            onShutdownExecutor = {},
            onCloseScanner = {},
        )
        interruptedController.onCameraProviderReady(
            resolveProvider = { throw InterruptedException("interrupted") },
            bindCamera = { CameraBindingRelease {} },
        )
        assertEquals(1, interruptCancelCount)
        assertTrue(Thread.interrupted())
    }

    @Test
    fun cancelsGracefullyWhenCameraBindThrows() {
        val events = mutableListOf<String>()
        var cancelCount = 0
        val controller = QrScannerController<String>(
            isActivityActive = { true },
            onDeliverResult = {},
            onCancelResult = { cancelCount += 1 },
            onShutdownExecutor = { events.add("shutdown-executor") },
            onCloseScanner = { events.add("close-scanner") },
        )

        controller.onCameraProviderReady(
            resolveProvider = { "provider" },
            bindCamera = { throw IllegalArgumentException("no back camera") },
        )

        assertEquals(1, cancelCount)
        controller.onDestroy()
        assertEquals(listOf("shutdown-executor", "close-scanner"), events)
    }

    @Test
    fun ignoresLateCameraProviderCallbackWhenFinishingOrDestroyed() {
        var activityActive = true
        var resolveCount = 0
        var bindCount = 0
        var cancelCount = 0
        val events = mutableListOf<String>()
        val finishingController = QrScannerController<String>(
            isActivityActive = { activityActive },
            onDeliverResult = {},
            onCancelResult = { cancelCount += 1 },
            onShutdownExecutor = { events.add("shutdown-executor") },
            onCloseScanner = { events.add("close-scanner") },
        )

        activityActive = false
        finishingController.onCameraProviderReady(
            resolveProvider = {
                resolveCount += 1
                "provider"
            },
            bindCamera = {
                bindCount += 1
                CameraBindingRelease { events.add("release-binding") }
            },
        )
        assertEquals(0, resolveCount)
        assertEquals(0, bindCount)
        assertEquals(0, cancelCount)

        val destroyedController = QrScannerController<String>(
            isActivityActive = { true },
            onDeliverResult = {},
            onCancelResult = { cancelCount += 1 },
            onShutdownExecutor = { events.add("shutdown-executor") },
            onCloseScanner = { events.add("close-scanner") },
        )
        destroyedController.onDestroy()
        destroyedController.onCameraProviderReady(
            resolveProvider = {
                resolveCount += 1
                throw ExecutionException(RuntimeException("late failure"))
            },
            bindCamera = {
                bindCount += 1
                CameraBindingRelease { events.add("release-binding") }
            },
        )
        assertEquals(0, resolveCount)
        assertEquals(0, bindCount)
        assertEquals(0, cancelCount)
        assertEquals(listOf("shutdown-executor", "close-scanner"), events)
    }

    @Test
    fun releasesExactCameraBindingExecutorAndScannerOnceInOrderOnDestroy() {
        val events = mutableListOf<String>()
        val controller = QrScannerController<String>(
            isActivityActive = { true },
            onDeliverResult = {},
            onCancelResult = {},
            onShutdownExecutor = { events.add("shutdown-executor") },
            onCloseScanner = { events.add("close-scanner") },
        )

        controller.onCameraProviderReady(
            resolveProvider = { "provider" },
            bindCamera = {
                events.add("bind-camera")
                CameraBindingRelease { events.add("release-binding") }
            },
        )

        controller.onDestroy()
        controller.onDestroy()

        assertEquals(
            listOf("bind-camera", "release-binding", "shutdown-executor", "close-scanner"),
            events,
        )

        val resilientEvents = mutableListOf<String>()
        var becameInactiveDuringBind = true
        val lateInactiveController = QrScannerController<String>(
            isActivityActive = { becameInactiveDuringBind },
            onDeliverResult = {},
            onCancelResult = {},
            onShutdownExecutor = { resilientEvents.add("shutdown-executor") },
            onCloseScanner = { resilientEvents.add("close-scanner") },
        )
        lateInactiveController.onCameraProviderReady(
            resolveProvider = { "provider" },
            bindCamera = {
                becameInactiveDuringBind = false
                CameraBindingRelease {
                    resilientEvents.add("release-binding")
                    throw IllegalStateException("unbind failed")
                }
            },
        )
        assertEquals(listOf("release-binding"), resilientEvents)
        lateInactiveController.onDestroy()
        assertEquals(
            listOf("release-binding", "shutdown-executor", "close-scanner"),
            resilientEvents,
        )

        val throwingDestroyEvents = mutableListOf<String>()
        val throwingDestroyController = QrScannerController<String>(
            isActivityActive = { true },
            onDeliverResult = {},
            onCancelResult = {},
            onShutdownExecutor = {
                throwingDestroyEvents.add("shutdown-executor")
                throw IllegalStateException("shutdown failed")
            },
            onCloseScanner = { throwingDestroyEvents.add("close-scanner") },
        )
        throwingDestroyController.onCameraProviderReady(
            resolveProvider = { "provider" },
            bindCamera = {
                CameraBindingRelease {
                    throwingDestroyEvents.add("release-binding")
                    throw IllegalStateException("unbind failed")
                }
            },
        )
        throwingDestroyController.onDestroy()
        assertEquals(
            listOf("release-binding", "shutdown-executor", "close-scanner"),
            throwingDestroyEvents,
        )
    }

    @Test
    fun preservesSingleTerminalOutcomeAndGuardsLatePermissionCallbacks() {
        val delivered = mutableListOf<String>()
        var cancelCount = 0
        val deliveredController = QrScannerController<String>(
            isActivityActive = { true },
            onDeliverResult = { delivered.add(it) },
            onCancelResult = { cancelCount += 1 },
            onShutdownExecutor = {},
            onCloseScanner = {},
        )

        deliveredController.onBarcodeScanned("relay-qr-1")
        deliveredController.onBarcodeScanned("relay-qr-2")
        deliveredController.onUserCancel()
        deliveredController.onCameraFailure()

        assertEquals(listOf("relay-qr-1"), delivered)
        assertEquals(0, cancelCount)
        assertFalse(deliveredController.canAnalyzeFrame())

        val canceledDelivered = mutableListOf<String>()
        var canceledCount = 0
        var resolveCount = 0
        var startCameraCalls = 0
        val canceledController = QrScannerController<String>(
            isActivityActive = { true },
            onDeliverResult = { canceledDelivered.add(it) },
            onCancelResult = { canceledCount += 1 },
            onShutdownExecutor = {},
            onCloseScanner = {},
        )

        canceledController.onUserCancel()
        canceledController.onBarcodeScanned("late-qr")
        canceledController.onCameraProviderReady(
            resolveProvider = {
                resolveCount += 1
                "provider"
            },
            bindCamera = { CameraBindingRelease {} },
        )
        canceledController.onPermissionResult(granted = true) { startCameraCalls += 1 }
        canceledController.onPermissionResult(granted = false) { startCameraCalls += 1 }

        assertEquals(1, canceledCount)
        assertTrue(canceledDelivered.isEmpty())
        assertEquals(0, resolveCount)
        assertEquals(0, startCameraCalls)
    }
}

package com.cafeai.cafecode

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.KeyStore
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class KeystoreRelayStoreInstrumentedTest {

    private lateinit var testDir: File
    private lateinit var testAlias: String

    @Before
    fun setUp() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val suffix = UUID.randomUUID().toString()
        testDir = File(context.cacheDir, "keystore-test-$suffix")
        testAlias = "cafe_relay_test_$suffix"
    }

    @After
    fun tearDown() {
        testDir.deleteRecursively()
        val keyStore = KeyStore.getInstance("AndroidKeyStore")
        keyStore.load(null)
        if (keyStore.containsAlias(testAlias)) {
            keyStore.deleteEntry(testAlias)
        }
    }

    private fun makeId(ch: Char): String = ch.toString().repeat(43)

    private fun createStore(): KeystoreRelayStore {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        return KeystoreRelayStore(
            context = context,
            keyAlias = testAlias,
            baseDirectory = testDir,
        )
    }

    @Test
    fun encryptsRoundTripsPersistsAndDetectsTampering() {
        val id = makeId('A')
        val secretMarker = "super-secret-relay-bearer-and-private-key"
        val payload = """{"bearer":"$secretMarker","count":1}"""

        val store1 = createStore()
        store1.save(id, payload)

        // Verify ciphertext on disk does not contain plaintext.
        val encryptedFile = File(testDir, "targets/$id.bin")
        assertTrue(encryptedFile.isFile)
        val rawText = encryptedFile.readBytes().toString(Charsets.ISO_8859_1)
        assertFalse(rawText.contains(secretMarker))

        // Verify persistence across fresh store instance.
        val store2 = createStore()
        assertEquals(listOf(id), store2.listIds())
        assertEquals(payload, store2.load(id))

        // Swapping ciphertext to another ID must fail AAD check.
        val otherId = makeId('B')
        val swappedFile = File(testDir, "targets/$otherId.bin")
        encryptedFile.copyTo(swappedFile, overwrite = true)
        var aadFailed = false
        try {
            store2.load(otherId)
        } catch (_: Exception) {
            aadFailed = true
        }
        assertTrue(aadFailed)
        swappedFile.delete()

        // Tampering ciphertext must fail GCM authentication.
        val tampered = encryptedFile.readBytes()
        tampered[tampered.lastIndex] = (tampered[tampered.lastIndex].toInt() xor 0xFF).toByte()
        encryptedFile.writeBytes(tampered)
        var gcmFailed = false
        try {
            store2.load(id)
        } catch (_: Exception) {
            gcmFailed = true
        }
        assertTrue(gcmFailed)
    }

    @Test
    fun enforcesBoundsActiveIdAndRemoval() {
        val store = createStore()
        val ids = ('A'..'P').map { makeId(it) }
        for (id in ids) {
            store.save(id, """{"id":"$id"}""")
        }
        assertEquals(16, store.listIds().size)

        // Overwriting an existing ID succeeds.
        store.save(ids[0], """{"id":"${ids[0]}","updated":true}""")
        assertEquals("""{"id":"${ids[0]}","updated":true}""", store.load(ids[0]))

        // Adding a 17th distinct ID fails.
        var maxFailed = false
        try {
            store.save(makeId('Q'), """{"id":"extra"}""")
        } catch (_: IllegalStateException) {
            maxFailed = true
        }
        assertTrue(maxFailed)

        // Oversized payload fails.
        var oversizeFailed = false
        try {
            store.save(ids[0], "x".repeat(RelayStoreRules.MAX_PAYLOAD_BYTES + 1))
        } catch (_: IllegalArgumentException) {
            oversizeFailed = true
        }
        assertTrue(oversizeFailed)

        // Invalid ID fails.
        var invalidIdFailed = false
        try {
            store.save("../bad", "{}")
        } catch (_: IllegalArgumentException) {
            invalidIdFailed = true
        }
        assertTrue(invalidIdFailed)

        // Active ID persists and clears cleanly.
        assertNull(store.getActiveId())
        store.setActiveId(ids[3])
        assertEquals(ids[3], createStore().getActiveId())
        store.setActiveId(null)
        assertNull(store.getActiveId())

        // Removal deletes file.
        store.remove(ids[0])
        assertNull(store.load(ids[0]))
        assertEquals(15, store.listIds().size)
    }
}

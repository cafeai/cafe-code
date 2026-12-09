package com.cafeai.cafecode

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

interface RelaySecretStore {
    fun listIds(): List<String>
    fun load(id: String): String?
    fun save(id: String, payloadJson: String)
    fun remove(id: String)
    fun getActiveId(): String?
    fun setActiveId(id: String?)
}

object RelayStoreRules {
    const val MAX_TARGETS = 16
    const val MAX_PAYLOAD_BYTES = 16_384
    val TARGET_ID_REGEX = Regex("^[A-Za-z0-9_-]{43}$")

    fun validateId(id: String): String {
        require(TARGET_ID_REGEX.matches(id)) { "Invalid relay target id" }
        return id
    }
}

class KeystoreRelayStore(
    context: Context,
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
    private val baseDirectory: File = File(context.filesDir, DEFAULT_DIR_NAME),
) : RelaySecretStore {

    companion object {
        const val DEFAULT_KEY_ALIAS = "cafe_relay_store_v1"
        private const val DEFAULT_DIR_NAME = "relay_keystore_v1"
        private const val TARGETS_DIR_NAME = "targets"
        private const val ACTIVE_ID_FILENAME = "active_id.txt"
        private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val CIPHER_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val FORMAT_VERSION: Byte = 1
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
    }

    private val lock = Any()
    private val targetsDir = File(baseDirectory, TARGETS_DIR_NAME)
    private val activeIdFile = File(baseDirectory, ACTIVE_ID_FILENAME)

    private fun aad(id: String): ByteArray {
        return "CafeCode/android/relay-store/v1\u0000$id".toByteArray(StandardCharsets.UTF_8)
    }

    private fun targetFile(id: String): File {
        RelayStoreRules.validateId(id)
        return File(targetsDir, "$id.bin")
    }

    private fun ensureDirectories() {
        if (!baseDirectory.exists() && !baseDirectory.mkdirs()) {
            throw IllegalStateException("Failed to create relay store directory")
        }
        if (!targetsDir.exists() && !targetsDir.mkdirs()) {
            throw IllegalStateException("Failed to create relay targets directory")
        }
    }

    private fun getOrCreateSecretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER)
        keyStore.load(null)
        if (keyStore.containsAlias(keyAlias)) {
            val entry = keyStore.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry
            if (entry != null) {
                return entry.secretKey
            }
        }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    private fun getExistingSecretKey(): SecretKey? {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER)
        keyStore.load(null)
        if (!keyStore.containsAlias(keyAlias)) return null
        return (keyStore.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry)?.secretKey
    }

    private fun writeAtomically(destination: File, bytes: ByteArray) {
        val parent = destination.parentFile
            ?: throw IllegalStateException("Destination missing parent directory")
        if (!parent.exists() && !parent.mkdirs()) {
            throw IllegalStateException("Failed to create parent directory")
        }
        val tempFile = File(parent, ".${destination.name}.${UUID.randomUUID()}.tmp")
        try {
            tempFile.writeBytes(bytes)
            if (!tempFile.renameTo(destination)) {
                tempFile.copyTo(destination, overwrite = true)
            }
        } finally {
            if (tempFile.exists()) {
                tempFile.delete()
            }
        }
    }

    override fun listIds(): List<String> = synchronized(lock) {
        if (!targetsDir.isDirectory) return emptyList()
        val files = targetsDir.listFiles() ?: return emptyList()
        files
            .asSequence()
            .filter { it.isFile && it.name.endsWith(".bin") }
            .map { it.name.removeSuffix(".bin") }
            .filter { RelayStoreRules.TARGET_ID_REGEX.matches(it) }
            .sorted()
            .take(RelayStoreRules.MAX_TARGETS)
            .toList()
    }

    override fun load(id: String): String? = synchronized(lock) {
        val file = targetFile(id)
        if (!file.isFile) return null
        val blob = file.readBytes()
        require(blob.size > 1 + GCM_IV_BYTES + 16 && blob[0] == FORMAT_VERSION) {
            "Corrupt relay secret record"
        }
        val secretKey = getExistingSecretKey()
            ?: throw IllegalStateException("Keystore key missing for stored relay secret")
        val iv = blob.copyOfRange(1, 1 + GCM_IV_BYTES)
        val ciphertext = blob.copyOfRange(1 + GCM_IV_BYTES, blob.size)
        val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, iv))
        cipher.updateAAD(aad(id))
        val plaintext = cipher.doFinal(ciphertext)
        require(plaintext.size <= RelayStoreRules.MAX_PAYLOAD_BYTES) {
            "Stored relay payload exceeds limit"
        }
        return String(plaintext, StandardCharsets.UTF_8)
    }

    override fun save(id: String, payloadJson: String) = synchronized(lock) {
        val file = targetFile(id)
        val plaintext = payloadJson.toByteArray(StandardCharsets.UTF_8)
        require(plaintext.size <= RelayStoreRules.MAX_PAYLOAD_BYTES) {
            "Relay payload exceeds maximum allowed size"
        }
        ensureDirectories()
        val existingIds = listIds()
        if (!file.exists() && existingIds.size >= RelayStoreRules.MAX_TARGETS) {
            throw IllegalStateException("Maximum saved relay targets reached")
        }
        val secretKey = getOrCreateSecretKey()
        val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        cipher.updateAAD(aad(id))
        val ciphertext = cipher.doFinal(plaintext)
        val iv = cipher.iv
        require(iv.size == GCM_IV_BYTES) { "Unexpected GCM IV length" }
        val output = ByteArray(1 + GCM_IV_BYTES + ciphertext.size)
        output[0] = FORMAT_VERSION
        System.arraycopy(iv, 0, output, 1, GCM_IV_BYTES)
        System.arraycopy(ciphertext, 0, output, 1 + GCM_IV_BYTES, ciphertext.size)
        writeAtomically(file, output)
    }

    override fun remove(id: String) = synchronized(lock) {
        val file = targetFile(id)
        if (file.exists()) {
            file.delete()
        }
        Unit
    }

    override fun getActiveId(): String? = synchronized(lock) {
        if (!activeIdFile.isFile) return null
        val value = activeIdFile.readText(StandardCharsets.UTF_8).trim()
        return if (RelayStoreRules.TARGET_ID_REGEX.matches(value)) value else null
    }

    override fun setActiveId(id: String?) = synchronized(lock) {
        if (id == null) {
            if (activeIdFile.exists()) {
                activeIdFile.delete()
            }
            return
        }
        RelayStoreRules.validateId(id)
        ensureDirectories()
        writeAtomically(activeIdFile, id.toByteArray(StandardCharsets.UTF_8))
    }
}

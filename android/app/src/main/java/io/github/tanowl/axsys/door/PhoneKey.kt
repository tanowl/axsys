package io.github.tanowl.axsys.door

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * The phone's door key: P-256 in the Android Keystore (secure hardware), never exportable.
 * Each setup makes its own key. The one in use is named by Store.keyAlias and is only removed
 * once the pass for a new key has been saved, so a setup that fails leaves the old pass working.
 */
object PhoneKey {
    private const val PREFIX = "axsys-door"
    private fun ks() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun exists() = ks().containsAlias(Store.keyAlias)

    /** Makes a key for a new setup, next to the one in use, and returns its name. */
    fun create(): String {
        val alias = "$PREFIX-${java.util.UUID.randomUUID()}"
        val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
        gen.initialize(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build()
        )
        gen.generateKeyPair()
        return alias
    }

    fun delete(alias: String) { ks().apply { if (containsAlias(alias)) deleteEntry(alias) } }

    /** Removes every door key except this one (null: all of them). */
    fun keepOnly(alias: String?) {
        ks().apply { aliases().toList().filter { it.startsWith(PREFIX) && it != alias }.forEach { deleteEntry(it) } }
    }

    /** 65-byte uncompressed point 04 || X || Y, the format AXSYS and the reader use. */
    fun publicRaw(alias: String): ByteArray {
        val pub = ks().getCertificate(alias).publicKey as ECPublicKey
        fun fixed(v: java.math.BigInteger): ByteArray {
            val b = v.toByteArray()
            val out = ByteArray(32)
            val src = if (b.size > 32) b.copyOfRange(b.size - 32, b.size) else b
            System.arraycopy(src, 0, out, 32 - src.size, src.size)
            return out
        }
        return byteArrayOf(4) + fixed(pub.w.affineX) + fixed(pub.w.affineY)
    }

    fun sign(msg: ByteArray): ByteArray {
        val key = ks().getKey(Store.keyAlias, null) as PrivateKey
        val s = Signature.getInstance("SHA256withECDSA")
        s.initSign(key)
        s.update(msg)
        return DoorProto.derToRaw(s.sign())
    }
}

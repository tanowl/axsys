package io.github.tanowl.axsys.door

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/** The phone's door key: P-256 in the Android Keystore (secure hardware), never exportable. */
object PhoneKey {
    private const val ALIAS = "axsys-door"
    private fun ks() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun exists() = ks().containsAlias(ALIAS)

    fun create() {
        val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
        gen.initialize(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build()
        )
        gen.generateKeyPair()
    }

    fun ensure() { if (!exists()) create() }

    fun delete() { if (exists()) ks().deleteEntry(ALIAS) }

    /** 65-byte uncompressed point 04 || X || Y, the format AXSYS and the reader use. */
    fun publicRaw(): ByteArray {
        val pub = ks().getCertificate(ALIAS).publicKey as ECPublicKey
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
        val key = ks().getKey(ALIAS, null) as PrivateKey
        val s = Signature.getInstance("SHA256withECDSA")
        s.initSign(key)
        s.update(msg)
        return DoorProto.derToRaw(s.sign())
    }
}

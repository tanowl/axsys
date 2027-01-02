package io.github.tanowl.axsys.door

import java.util.UUID

/**
 * AXSYS Door v1: must match rf-wiegand-bridge src/ble/door_proto.h and axsys server/lib/mobileCred.js.
 * Big-endian integers; ECDSA P-256 / SHA-256 signatures as raw r||s (64 bytes).
 */
object DoorProto {
    val SERVICE: UUID = UUID.fromString("a7d0c001-5e1f-4b7a-9c3e-2f6b8d4a0001")
    val CHALLENGE: UUID = UUID.fromString("a7d0c001-5e1f-4b7a-9c3e-2f6b8d4a0002")
    val RESPONSE: UUID = UUID.fromString("a7d0c001-5e1f-4b7a-9c3e-2f6b8d4a0003")
    val RESULT: UUID = UUID.fromString("a7d0c001-5e1f-4b7a-9c3e-2f6b8d4a0004")
    val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

    const val CERT_LEN = 144
    const val CHALLENGE_LEN = 34
    private val DOMAIN = "AXSYS-BLE-v1".toByteArray(Charsets.US_ASCII)

    /** Reader answers: code -> (opened?, text). */
    val RESULTS = mapOf(
        0 to (true to "Door opened"),
        1 to (true to "Door opened (confirmed)"),
        2 to (false to "Not allowed at this door right now"),
        3 to (false to "Pass not accepted at this site"),
        4 to (false to "Pass expired: ask for a new one"),
        5 to (false to "Took too long: try again"),
        6 to (false to "Security check failed"),
        7 to (false to "Too far from the door"),
        8 to (false to "Door busy: try again"),
        9 to (false to "Door not set up yet"),
    )

    data class Cert(val credId: Long, val wiegand: Int, val notAfter: Long, val siteId: Int, val phonePub: ByteArray)

    private fun be32(b: ByteArray, o: Int): Long =
        ((b[o].toLong() and 0xFF) shl 24) or ((b[o + 1].toLong() and 0xFF) shl 16) or
            ((b[o + 2].toLong() and 0xFF) shl 8) or (b[o + 3].toLong() and 0xFF)

    fun parseCert(b: ByteArray): Cert {
        require(b.size == CERT_LEN && b[0].toInt() == 1) { "Not a door certificate" }
        return Cert(
            credId = be32(b, 1),
            wiegand = (be32(b, 5) and 0xFFFFFF).toInt(),
            notAfter = be32(b, 9),
            siteId = ((b[13].toInt() and 0xFF) shl 8) or (b[14].toInt() and 0xFF),
            phonePub = b.copyOfRange(15, 80),
        )
    }

    /** What the phone signs: "AXSYS-BLE-v1" || reader_id || nonce || cred_id (as in the certificate). */
    fun signedMessage(challenge: ByteArray, cert: ByteArray): ByteArray {
        require(challenge.size == CHALLENGE_LEN && challenge[0].toInt() == 1) { "Unexpected challenge" }
        val readerId = challenge.copyOfRange(1, 17)
        val nonce = challenge.copyOfRange(18, 34)
        return DOMAIN + readerId + nonce + cert.copyOfRange(1, 5)
    }

    fun cardLabel(n: Int) = "%d:%05d".format(n ushr 16, n and 0xFFFF)

    /** Java gives ECDSA signatures as DER SEQUENCE { INTEGER r, INTEGER s }; the reader wants raw r||s. */
    fun derToRaw(der: ByteArray): ByteArray {
        var i = 0
        fun len(): Int {
            var l = der[i++].toInt() and 0xFF
            if (l and 0x80 != 0) {
                val n = l and 0x7F
                l = 0
                repeat(n) { l = (l shl 8) or (der[i++].toInt() and 0xFF) }
            }
            return l
        }
        require(der[i++].toInt() == 0x30) { "bad signature" }
        len()
        val out = ByteArray(64)
        for (part in 0..1) {
            require(der[i++].toInt() == 0x02) { "bad signature" }
            val l = len()
            var v = der.copyOfRange(i, i + l)
            i += l
            while (v.size > 32 && v[0].toInt() == 0) v = v.copyOfRange(1, v.size)   // drop sign padding
            require(v.size <= 32) { "bad signature" }
            System.arraycopy(v, 0, out, part * 32 + (32 - v.size), v.size)
        }
        return out
    }

    fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
}

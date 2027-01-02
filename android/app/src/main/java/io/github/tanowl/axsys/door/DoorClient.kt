package io.github.tanowl.axsys.door

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock

/**
 * One open: connect, subscribe to Result, read Challenge, sign it, write certificate + signature,
 * wait for the reader's answer. `done(code, text, ms)` runs once on the main thread; code is null
 * when the exchange itself failed.
 */
@SuppressLint("MissingPermission")
@Suppress("DEPRECATION")
class DoorClient(
    private val ctx: Context,
    private val device: BluetoothDevice,
    private val cert: ByteArray,
    private val done: (code: Int?, text: String, ms: Long) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private var gatt: BluetoothGatt? = null
    private var finished = false
    private var t0 = 0L
    private var challenge: BluetoothGattCharacteristic? = null
    private var response: BluetoothGattCharacteristic? = null
    private var result: BluetoothGattCharacteristic? = null

    fun start() {
        t0 = SystemClock.elapsedRealtime()
        main.postDelayed({ finish(null, "No answer from the door") }, 10_000)
        gatt = device.connectGatt(ctx, false, cb, BluetoothDevice.TRANSPORT_LE)
    }

    private fun finish(code: Int?, text: String) {
        main.post {
            if (finished) return@post
            finished = true
            main.removeCallbacksAndMessages(null)
            try { gatt?.disconnect(); gatt?.close() } catch (_: Exception) {}
            done(code, text, SystemClock.elapsedRealtime() - t0)
        }
    }

    private fun writeDescriptor(g: BluetoothGatt, d: BluetoothGattDescriptor, v: ByteArray) {
        if (Build.VERSION.SDK_INT >= 33) g.writeDescriptor(d, v) else { d.value = v; g.writeDescriptor(d) }
    }

    private fun writeChar(g: BluetoothGatt, c: BluetoothGattCharacteristic, v: ByteArray) {
        if (Build.VERSION.SDK_INT >= 33) g.writeCharacteristic(c, v, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT)
        else { c.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT; c.value = v; g.writeCharacteristic(c) }
    }

    private fun gotChallenge(g: BluetoothGatt, value: ByteArray?, status: Int) {
        if (status != BluetoothGatt.GATT_SUCCESS || value == null) return finish(null, "Couldn't read the door ($status)")
        try {
            val sig = PhoneKey.sign(DoorProto.signedMessage(value, cert))
            writeChar(g, response!!, cert + sig)   // 208 bytes: fits in one write after the MTU request
        } catch (e: Exception) {
            finish(null, e.message ?: "Signing failed")
        }
    }

    private fun gotResult(value: ByteArray?) {
        val code = value?.firstOrNull()?.toInt()?.and(0xFF) ?: return
        val text = DoorProto.RESULTS[code]?.second ?: "Unexpected answer ($code)"
        finish(code, text)
    }

    private val cb = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            if (status == BluetoothGatt.GATT_SUCCESS && newState == BluetoothProfile.STATE_CONNECTED) g.requestMtu(247)
            else finish(null, "Couldn't connect to the door ($status)")
        }

        override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) { g.discoverServices() }

        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            val svc = g.getService(DoorProto.SERVICE) ?: return finish(null, "Not an AXSYS door")
            challenge = svc.getCharacteristic(DoorProto.CHALLENGE)
            response = svc.getCharacteristic(DoorProto.RESPONSE)
            result = svc.getCharacteristic(DoorProto.RESULT)
            val r = result
            if (challenge == null || response == null || r == null) return finish(null, "This door speaks a different version")
            g.setCharacteristicNotification(r, true)
            val cccd = r.getDescriptor(DoorProto.CCCD) ?: return finish(null, "This door can't send answers")
            writeDescriptor(g, cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)   // subscribe before writing
        }

        override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) return finish(null, "Couldn't subscribe ($status)")
            g.readCharacteristic(challenge)
        }

        override fun onCharacteristicRead(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray, status: Int) =
            gotChallenge(g, value, status)

        @Deprecated("API < 33")
        override fun onCharacteristicRead(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) {
            if (Build.VERSION.SDK_INT < 33) gotChallenge(g, c.value, status)
        }

        override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) finish(null, "Couldn't send to the door ($status)")
        }

        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray) =
            gotResult(value)

        @Deprecated("API < 33")
        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
            if (Build.VERSION.SDK_INT < 33) gotResult(c.value)
        }
    }
}

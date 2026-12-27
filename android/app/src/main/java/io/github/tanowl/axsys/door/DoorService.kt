package io.github.tanowl.axsys.door

import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.PowerManager
import android.content.pm.ServiceInfo
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.ParcelUuid
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.VibratorManager

/**
 * Watches for AXSYS readers in the background (a foreground service, as Android requires) and opens
 * the door when one is close. After opening, that door is left alone until the phone has been away
 * from it for a while, so standing at the door doesn't open it again and again.
 */
@SuppressLint("MissingPermission")
class DoorService : Service() {
    companion object {
        const val ACTION_OPEN_NOW = "open_now"
        @Volatile var running = false
        private const val CHANNEL = "door"
        private const val NOTE_ID = 1
        private const val STAY_STRONG_MS = 300L     // signal must stay strong this long (two adverts) before opening
        private const val AWAY_MS = 8_000L          // re-arm a door once it hasn't been near for this long
        private const val RETRY_MS = 4_000L         // after a failed attempt
        private const val RESCAN_MS = 25 * 60_000L  // Android quietly weakens scans that run for 30 min+; restart before that
    }

    private val main = Handler(Looper.getMainLooper())
    private var busy = false
    private val firstStrong = HashMap<String, Long>()
    private val latchedNear = HashMap<String, Long>()   // door -> last time it was near, while latched after an open
    private var openNowUntil = 0L
    private var openNowBest: ScanResult? = null
    private var scanning = false

    private fun powerSave() = getSystemService(PowerManager::class.java).isPowerSaveMode

    private val powerRx = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) = applyPower()
    }

    private val rescan = object : Runnable {
        override fun run() {
            if (scanning) { stopScan(); startScan() }
            main.postDelayed(this, RESCAN_MS)
        }
    }

    /** Battery saver on: stop watching (Open now still works). Off again: carry on. */
    private fun applyPower() {
        if (SystemClock.elapsedRealtime() < openNowUntil) return     // finishOpenNow() calls back here
        if (powerSave()) {
            if (scanning) { stopScan(); Events.post("Paused: battery saver is on") }
            setNote("Paused while battery saver is on. Tap to open a door.")
        } else if (!scanning) {
            startScan()
            setNote("Watching for doors")
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Store.init(this)
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Door opening", NotificationManager.IMPORTANCE_LOW))
        startForeground(NOTE_ID, note("Watching for doors"), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        running = true
        registerReceiver(powerRx, IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED))
        main.postDelayed(rescan, RESCAN_MS)
        applyPower()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_OPEN_NOW) {
            openNowBest = null
            openNowUntil = SystemClock.elapsedRealtime() + 2_500
            if (!scanning) startScan()
            Events.post("Looking for the nearest door…")
            main.postDelayed({ finishOpenNow() }, 2_500)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopScan()
        unregisterReceiver(powerRx)
        running = false
        main.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    private fun note(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setContentTitle("AXSYS Door")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }

    private fun setNote(text: String) = getSystemService(NotificationManager::class.java).notify(NOTE_ID, note(text))

    private val scanCb = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, r: ScanResult) = seen(r)
        override fun onBatchScanResults(results: MutableList<ScanResult>) = results.forEach { seen(it) }
        override fun onScanFailed(errorCode: Int) { Events.post("Bluetooth scan failed ($errorCode)") }
    }

    private fun scanner() = getSystemService(BluetoothManager::class.java).adapter?.bluetoothLeScanner

    private fun startScan() {
        val s = scanner() ?: return Events.post("Bluetooth is off")
        val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(DoorProto.SERVICE)).build()
        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES)
            .build()
        s.startScan(listOf(filter), settings, scanCb)
        scanning = true
    }

    private fun stopScan() {
        scanning = false
        try { scanner()?.stopScan(scanCb) } catch (_: Exception) {}
    }

    private fun seen(r: ScanResult) { main.post { decide(r) } }

    private fun decide(r: ScanResult) {
        val now = SystemClock.elapsedRealtime()
        if (now < openNowUntil) {
            if (openNowBest == null || r.rssi > openNowBest!!.rssi) openNowBest = r
            return
        }
        if (!Geo.shouldWatch(this) || busy || Store.cert == null || powerSave()) return
        val door = r.device.address
        val strong = r.rssi >= Store.rssiThreshold

        latchedNear[door]?.let { lastNear ->
            if (now - lastNear < AWAY_MS) {           // still latched: just keep track of whether it's near
                if (strong) latchedNear[door] = now
                return
            }
            latchedNear.remove(door)                  // been away long enough: re-armed
        }
        if (!strong) { firstStrong.remove(door); return }
        val first = firstStrong.getOrPut(door) { now }
        if (now - first < STAY_STRONG_MS) return
        firstStrong.remove(door)

        if (Store.requireUnlocked && getSystemService(KeyguardManager::class.java).isDeviceLocked) {
            latchedNear[door] = now - AWAY_MS + RETRY_MS
            Events.post("Unlock your phone to open the door")
            return
        }
        open(r.device, r.rssi)
    }

    private fun open(device: BluetoothDevice, rssi: Int) {
        val cert = Store.cert ?: return
        val door = device.address
        busy = true
        latchedNear[door] = SystemClock.elapsedRealtime()
        setNote("Opening…")
        DoorClient(this, device, cert) { code, text, ms ->
            busy = false
            val opened = code != null && DoorProto.RESULTS[code]?.first == true
            if (!opened) latchedNear[door] = SystemClock.elapsedRealtime() - AWAY_MS + RETRY_MS
            Events.post("$text  ($ms ms, signal $rssi dBm)")
            setNote(if (opened) "$text just now" else "Watching for doors")
            if (opened) buzz()
            if (!Geo.shouldWatch(this)) stopSelf() else applyPower()
        }.start()
    }

    private fun finishOpenNow() {
        val best = openNowBest
        openNowUntil = 0
        openNowBest = null
        if (best == null) {
            Events.post("No door found nearby")
            if (!Geo.shouldWatch(this)) stopSelf() else applyPower()
        } else if (!busy) {
            open(best.device, best.rssi)
        }
    }

    private fun buzz() {
        val v = getSystemService(VibratorManager::class.java).defaultVibrator
        v.vibrate(VibrationEffect.createOneShot(90, VibrationEffect.DEFAULT_AMPLITUDE))
    }
}

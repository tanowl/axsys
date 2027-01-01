package io.github.tanowl.axsys.door

import android.Manifest
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.net.Uri
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.text.DateFormat
import java.util.Date
import kotlin.concurrent.thread

class MainActivity : AppCompatActivity() {
    private lateinit var status: TextView
    private lateinit var card: TextView
    private lateinit var scanBtn: Button
    private lateinit var openBtn: Button
    private lateinit var removeBtn: Button
    private lateinit var handsFree: Switch
    private lateinit var unlocked: Switch
    private lateinit var rssiLabel: TextView
    private lateinit var rssiBar: SeekBar
    private lateinit var log: TextView
    private lateinit var batteryWarn: TextView
    private lateinit var batteryBtn: Button
    private lateinit var geoSwitch: Switch
    private lateinit var geoInfo: TextView
    private lateinit var geoHereBtn: Button
    private var afterLocation: (() -> Unit)? = null
    private var afterPermission: (() -> Unit)? = null

    private val scan = registerForActivityResult(ScanContract()) { r ->
        r.contents?.let { handleLink(it) }
    }

    private var afterDenied: (() -> Unit)? = null
    private val perms = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        // Notifications are optional; Bluetooth is not.
        if (BT.all { has(it) }) afterPermission?.invoke()
        else { toast("Bluetooth permission is needed to talk to doors"); afterDenied?.invoke() }
        afterPermission = null; afterDenied = null
    }

    // Location is asked in two steps, as Android requires: first "while using", then "all the time".
    private val fgLocation = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        if (has(Manifest.permission.ACCESS_FINE_LOCATION)) afterLocation?.invoke()
        else { toast("Location permission is needed for the site area"); afterLocation = null; refresh() }
    }
    private val bgLocation = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        if (!has(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
            toast("Without \"Allow all the time\" the app watches for doors everywhere")
        Geo.apply(this); refresh()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Store.init(this)
        buildUi()
        intent?.data?.let { handleLink(it.toString()) }
        if (Store.handsFree && Store.cert != null) withBluetooth { Geo.apply(this) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.data?.let { handleLink(it.toString()) }
    }

    override fun onResume() {
        super.onResume()
        Events.listener = { runOnUiThread { log.text = Events.recent(); geoInfo.text = Geo.describe(this) } }
        if (Store.handsFree && Store.cert != null && btPermissions().all { has(it) }) Geo.apply(this)   // picks up changes made in Settings
        refresh()
        Renew.schedule(this)
        if (Renew.due()) thread {
            try { Renew.runIfDue() } catch (_: Exception) {}
            runOnUiThread { refresh() }
        }
    }

    override fun onPause() {
        Events.listener = null
        super.onPause()
    }

    // ---- UI -------------------------------------------------------------------------------

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun buildUi() {
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(20), dp(20), dp(20)) }
        fun add(v: View, top: Int = 12) { col.addView(v, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(top) }) }

        status = TextView(this).apply { textSize = 22f; gravity = Gravity.CENTER_HORIZONTAL }
        card = TextView(this).apply { textSize = 15f; gravity = Gravity.CENTER_HORIZONTAL; alpha = 0.8f }
        scanBtn = Button(this).apply { text = "Scan setup code"; setOnClickListener { startScan() } }
        openBtn = Button(this).apply { text = "Open nearest door now"; setOnClickListener { openNow() } }
        handsFree = Switch(this).apply { text = "Open doors automatically when I walk up"; textSize = 16f }
        unlocked = Switch(this).apply { text = "Only when my phone is unlocked"; textSize = 16f }
        rssiLabel = TextView(this).apply { textSize = 14f; alpha = 0.8f }
        rssiBar = SeekBar(this).apply { max = 50 }   // -100 .. -50 dBm
        batteryWarn = TextView(this).apply {
            textSize = 14f; setTextColor(0xFFE0A030.toInt())
            text = "This phone may stop the app in the background to save battery, and doors won't open by themselves."
        }
        batteryBtn = Button(this).apply { text = "Let it run in the background"; setOnClickListener { askBattery() } }
        geoSwitch = Switch(this).apply { text = "Only watch for doors near the site (saves battery)"; textSize = 16f }
        geoInfo = TextView(this).apply { textSize = 14f; alpha = 0.8f }
        geoHereBtn = Button(this).apply { text = "Set the site to where I am now"; setOnClickListener { setSiteHere(null) } }
        removeBtn = Button(this).apply { text = "Remove pass from this phone"; setOnClickListener { confirmRemove() } }
        val logTitle = TextView(this).apply { text = "Recent"; textSize = 14f; alpha = 0.6f }
        log = TextView(this).apply { textSize = 13f; typeface = android.graphics.Typeface.MONOSPACE }

        add(status, 8); add(card, 4); add(scanBtn, 24); add(openBtn); add(handsFree, 24); add(batteryWarn, 8); add(batteryBtn, 4); add(geoSwitch, 16); add(geoInfo, 4); add(geoHereBtn, 4); add(unlocked, 16)
        add(rssiLabel, 20); add(rssiBar, 4); add(removeBtn, 24); add(logTitle, 24); add(log, 4)
        setContentView(ScrollView(this).apply { addView(col) })

        handsFree.setOnCheckedChangeListener { _, on ->
            if (on == Store.handsFree) return@setOnCheckedChangeListener
            if (on) withBluetooth({ handsFree.isChecked = false }) {
                Store.handsFree = true; Geo.apply(this); refresh()
                if (!batteryOk()) explainBattery()
            }
            else { Store.handsFree = false; Geo.apply(this); refresh() }
        }
        geoSwitch.setOnCheckedChangeListener { _, on ->
            if (on == Store.geoOnly) return@setOnCheckedChangeListener
            if (!on) { Store.geoOnly = false; Geo.apply(this); refresh(); return@setOnCheckedChangeListener }
            geoSwitch.isChecked = false              // set again once the steps below succeed
            val finish = { Store.geoOnly = true; askBackgroundLocation() }
            if (Geo.siteSet()) withLocation(finish) else setSiteHere(finish)
        }
        unlocked.setOnCheckedChangeListener { _, on -> Store.requireUnlocked = on }
        rssiBar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(s: SeekBar, p: Int, fromUser: Boolean) {
                if (fromUser) Store.rssiThreshold = p - 100
                showRssi()
            }
            override fun onStartTrackingTouch(s: SeekBar) {}
            override fun onStopTrackingTouch(s: SeekBar) {}
        })
    }

    private fun showRssi() {
        rssiLabel.text = "Open when the door's signal is at least ${Store.rssiThreshold} dBm (right = closer)"
    }

    private fun refresh() {
        val c = Store.cert?.let { runCatching { DoorProto.parseCert(it) }.getOrNull() }
        val enrolled = c != null && PhoneKey.exists()
        if (enrolled) {
            val until = DateFormat.getDateInstance().format(Date(c!!.notAfter * 1000))
            status.text = if (Store.name.isNotEmpty()) "Hello ${Store.name}" else "Pass ready"
            card.text = "Card ${DoorProto.cardLabel(c.wiegand)} · valid until $until\n${Store.server}" +
                if (Store.cancelled) "\n\nThis pass is no longer active. Ask for a new setup code." else ""
        } else {
            status.text = "Set up this phone"
            card.text = "In AXSYS, open the person, add a Phone token and press its QR button. Then scan the code here, or tap \"Open in the app\" on the setup page."
        }
        scanBtn.text = if (enrolled) "Scan a new setup code" else "Scan setup code"
        for (v in listOf(openBtn, handsFree, unlocked, rssiLabel, rssiBar, removeBtn)) v.visibility = if (enrolled) View.VISIBLE else View.GONE
        val geoVis = if (enrolled && Store.handsFree) View.VISIBLE else View.GONE
        geoSwitch.visibility = geoVis
        geoSwitch.isChecked = Store.geoOnly
        geoInfo.visibility = if (geoVis == View.VISIBLE && Store.geoOnly) View.VISIBLE else View.GONE
        geoInfo.text = Geo.describe(this)
        geoHereBtn.visibility = geoInfo.visibility
        handsFree.isChecked = Store.handsFree
        val warn = enrolled && Store.handsFree && !batteryOk()
        batteryWarn.visibility = if (warn) View.VISIBLE else View.GONE
        batteryBtn.visibility = batteryWarn.visibility
        unlocked.isChecked = Store.requireUnlocked
        rssiBar.progress = Store.rssiThreshold + 100
        showRssi()
        log.text = Events.recent()
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()

    // ---- Enrolment -------------------------------------------------------------------------

    private fun startScan() {
        scan.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setPrompt("Scan the setup code from AXSYS").setBeepEnabled(false).setOrientationLocked(false))
    }

    private fun handleLink(text: String) {
        val t = Enrol.parse(text) ?: return toast("That isn't an AXSYS setup code")
        val replacing = Store.cert != null
        AlertDialog.Builder(this)
            .setTitle("Set up a door pass?")
            .setMessage("This phone will get a door pass from ${t.host}." +
                if (replacing) "\n\nThe pass already on this phone will be replaced." else "")
            .setPositiveButton("Set up") { _, _ -> enrol(t) }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun enrol(t: Enrol.Target) {
        status.text = "Setting up…"
        thread {
            try {
                if (Store.cert != null) PhoneKey.delete()      // new pass, new key: the old pass stops working here
                val r = Enrol.enrol(t)
                Store.cert = r.cert
                Store.name = r.name
                Store.server = t.host
                Store.renewApi = t.renewApi
                Store.cancelled = false
                Renew.schedule(this)
                r.geofence?.let { Store.geoLat = it.lat; Store.geoLng = it.lng; Store.geoRadius = it.radius }
                Events.post("Pass set up from ${t.host}")
                runOnUiThread {
                    refresh()
                    AlertDialog.Builder(this)
                        .setTitle("You're set up")
                        .setMessage("Turn on automatic opening so doors open as you walk up?")
                        .setPositiveButton("Turn on") { _, _ -> handsFree.isChecked = true }
                        .setNegativeButton("Not now", null)
                        .show()
                }
            } catch (e: Exception) {
                runOnUiThread { refresh(); toast("Setup failed: ${e.message ?: e.javaClass.simpleName}") }
            }
        }
    }

    private fun confirmRemove() {
        AlertDialog.Builder(this)
            .setTitle("Remove the pass?")
            .setMessage("This phone will stop opening doors. To use it again you'll need a new setup code.")
            .setPositiveButton("Remove") { _, _ ->
                stopService(Intent(this, DoorService::class.java))
                Store.forget(); PhoneKey.delete(); Geo.apply(this)
                Events.post("Pass removed")
                refresh()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    // ---- Site area -------------------------------------------------------------------------

    private fun withLocation(then: () -> Unit) {
        if (has(Manifest.permission.ACCESS_FINE_LOCATION)) return then()
        afterLocation = { afterLocation = null; then() }
        fgLocation.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
    }

    private fun askBackgroundLocation() {
        if (has(Manifest.permission.ACCESS_BACKGROUND_LOCATION)) { Geo.apply(this); refresh(); return }
        AlertDialog.Builder(this)
            .setTitle("Allow location all the time")
            .setMessage("To switch door watching on as you arrive and off as you leave, the app needs your location " +
                "in the background. It is only used for that, on this phone, and never sent anywhere.\n\n" +
                "On the next screen choose \"Allow all the time\".")
            .setPositiveButton("Continue") { _, _ -> bgLocation.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION) }
            .setNegativeButton("Not now") { _, _ -> Geo.apply(this); refresh() }
            .show()
    }

    /** Pilot helper: make the phone's current position the site centre. */
    @android.annotation.SuppressLint("MissingPermission")
    private fun setSiteHere(then: (() -> Unit)?) = withLocation {
        geoInfo.text = "Finding where you are…"
        LocationServices.getFusedLocationProviderClient(this)
            .getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, null)
            .addOnSuccessListener { loc ->
                if (loc == null) { toast("Couldn't get your location: is location on?"); refresh(); return@addOnSuccessListener }
                Store.geoLat = loc.latitude; Store.geoLng = loc.longitude
                Store.inside = true
                Events.post("Site set here (±${loc.accuracy.toInt()} m), radius ${Store.geoRadius} m")
                if (then != null) then() else { Geo.apply(this); refresh() }
            }
            .addOnFailureListener { e -> toast("Couldn't get your location: ${e.message}"); refresh() }
    }

    // ---- Battery ---------------------------------------------------------------------------

    private fun batteryOk() = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

    private fun explainBattery() {
        AlertDialog.Builder(this)
            .setTitle("Keep doors opening")
            .setMessage("To open doors while the phone is in your pocket, the app has to keep running in the background. " +
                "Android will ask whether to allow that: choose Allow.\n\n" +
                "It pauses by itself while battery saver is on (\"Open nearest door now\" still works).")
            .setPositiveButton("Continue") { _, _ -> askBattery() }
            .setNegativeButton("Not now", null)
            .show()
    }

    @android.annotation.SuppressLint("BatteryLife")
    private fun askBattery() {
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (_: Exception) {
            // Some phones hide that screen: send them to the app's own settings page instead.
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }
    }

    // ---- Doors -----------------------------------------------------------------------------

    private val BT = listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
    private fun btPermissions(): List<String> =
        if (Build.VERSION.SDK_INT >= 33) BT + Manifest.permission.POST_NOTIFICATIONS else BT

    private fun has(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    private fun withBluetooth(denied: () -> Unit = {}, then: () -> Unit) {
        if (btPermissions().all { has(it) }) return then()
        afterPermission = then
        afterDenied = denied
        perms.launch(btPermissions().toTypedArray())
    }

    private fun openNow() = withBluetooth {
        startForegroundService(Intent(this, DoorService::class.java).setAction(DoorService.ACTION_OPEN_NOW))
    }
}

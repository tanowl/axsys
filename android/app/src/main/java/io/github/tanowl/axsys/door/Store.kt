package io.github.tanowl.axsys.door

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64

/** The saved pass and settings. */
object Store {
    private lateinit var p: SharedPreferences
    fun init(ctx: Context) { if (!::p.isInitialized) p = ctx.applicationContext.getSharedPreferences("door", Context.MODE_PRIVATE) }

    var cert: ByteArray?
        get() = p.getString("cert", null)?.let { Base64.decode(it, Base64.NO_WRAP) }
        set(v) = p.edit().putString("cert", v?.let { Base64.encodeToString(it, Base64.NO_WRAP) }).apply()
    /** The Keystore name of the key the saved pass belongs to. */
    val keyAlias: String get() = p.getString("keyAlias", null) ?: "axsys-door"     // the name used up to app 0.2
    /** A new pass and its key change together. Waits until they are on disk: the old key is deleted next. */
    fun savePass(cert: ByteArray, alias: String): Boolean =
        p.edit().putString("cert", Base64.encodeToString(cert, Base64.NO_WRAP)).putString("keyAlias", alias).commit()
    var name: String
        get() = p.getString("name", "") ?: ""
        set(v) = p.edit().putString("name", v).apply()
    var server: String
        get() = p.getString("server", "") ?: ""
        set(v) = p.edit().putString("server", v).apply()
    /** Where to renew the pass; empty for a pass set up before the app could renew. */
    var renewApi: String
        get() = p.getString("renewApi", "") ?: ""
        set(v) = p.edit().putString("renewApi", v).apply()
    /** AXSYS said this pass is no longer active. */
    var cancelled: Boolean
        get() = p.getBoolean("cancelled", false)
        set(v) = p.edit().putBoolean("cancelled", v).apply()

    /** Open automatically when a door is close. */
    var handsFree: Boolean
        get() = p.getBoolean("handsFree", false)
        set(v) = p.edit().putBoolean("handsFree", v).apply()
    /** Only open while the phone is unlocked. */
    var requireUnlocked: Boolean
        get() = p.getBoolean("requireUnlocked", false)
        set(v) = p.edit().putBoolean("requireUnlocked", v).apply()
    /** How strong the door's signal must be (dBm) to open hands-free. Distance tuning comes later. */
    var rssiThreshold: Int
        get() = p.getInt("rssi", -75)
        set(v) = p.edit().putInt("rssi", v).apply()

    /** The site's area: only watch for doors inside it (saves battery elsewhere). */
    var geoLat: Double?
        get() = p.getString("geoLat", null)?.toDoubleOrNull()
        set(v) = p.edit().putString("geoLat", v?.toString()).apply()
    var geoLng: Double?
        get() = p.getString("geoLng", null)?.toDoubleOrNull()
        set(v) = p.edit().putString("geoLng", v?.toString()).apply()
    var geoRadius: Int
        get() = p.getInt("geoRadius", 300)
        set(v) = p.edit().putInt("geoRadius", v).apply()
    var geoOnly: Boolean
        get() = p.getBoolean("geoOnly", false)
        set(v) = p.edit().putBoolean("geoOnly", v).apply()
    /** Last geofence answer: true inside, false outside, null not known (treated as inside). */
    var inside: Boolean?
        get() = if (p.contains("inside")) p.getBoolean("inside", true) else null
        set(v) = p.edit().apply { if (v == null) remove("inside") else putBoolean("inside", v) }.apply()

    fun forget() { p.edit().remove("cert").remove("keyAlias").remove("name").remove("server").remove("renewApi").remove("cancelled").remove("inside").putBoolean("handsFree", false).apply() }
}

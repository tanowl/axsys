package io.github.tanowl.axsys.door

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.LocationManager
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofenceStatusCodes
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices

/**
 * Decides whether door watching runs, and keeps the site geofence registered.
 * Outside the site the service is stopped altogether: no Bluetooth scanning, no notification.
 * If the geofence can't work (no permission, location off, no Play services) it watches all the time:
 * a door that doesn't open is worse than a little battery.
 */
object Geo {
    private const val ID = "axsys-site"

    fun siteSet() = Store.geoLat != null && Store.geoLng != null

    fun hasPermission(ctx: Context) =
        ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED &&
        ctx.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun locationOn(ctx: Context) = ctx.getSystemService(LocationManager::class.java).isLocationEnabled

    /** The geofence is wanted and able to work. */
    fun active(ctx: Context) = Store.geoOnly && siteSet() && hasPermission(ctx) && locationOn(ctx)

    /** Should the door-watching service be running right now? */
    fun shouldWatch(ctx: Context) =
        Store.handsFree && Store.cert != null && (!active(ctx) || Store.inside != false)

    /** Short line for the main screen. */
    fun describe(ctx: Context): String = when {
        !Store.geoOnly -> ""
        !siteSet() -> "No site location yet: watching everywhere."
        !hasPermission(ctx) -> "Location isn't allowed all the time: watching everywhere."
        !locationOn(ctx) -> "Location is off: watching everywhere."
        Store.inside == true -> "At the site: watching for doors."
        Store.inside == false -> "Away from the site: not watching (saves battery)."
        else -> "Checking whether you're at the site…"
    }

    private fun pending(ctx: Context): PendingIntent = PendingIntent.getBroadcast(
        ctx, 0, Intent(ctx, GeofenceReceiver::class.java),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)   // Play services fills in the event

    /** Bring everything in line with the settings. Safe to call often. */
    @SuppressLint("MissingPermission")
    fun apply(ctx: Context) {
        Store.init(ctx)
        val client = LocationServices.getGeofencingClient(ctx)
        if (Store.handsFree && Store.cert != null && active(ctx)) {
            val fence = Geofence.Builder()
                .setRequestId(ID)
                .setCircularRegion(Store.geoLat!!, Store.geoLng!!, Store.geoRadius.toFloat())
                .setExpirationDuration(Geofence.NEVER_EXPIRE)
                .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER or Geofence.GEOFENCE_TRANSITION_EXIT)
                .setNotificationResponsiveness(30_000)
                .build()
            val req = GeofencingRequest.Builder()
                .setInitialTrigger(GeofencingRequest.INITIAL_TRIGGER_ENTER or GeofencingRequest.INITIAL_TRIGGER_EXIT)
                .addGeofence(fence)
                .build()
            client.addGeofences(req, pending(ctx))
                .addOnFailureListener { e ->
                    Events.post("Site area unavailable (${e.message}): watching everywhere")
                    Store.inside = null
                    service(ctx)
                }
        } else {
            client.removeGeofences(pending(ctx))
            Store.inside = null
        }
        service(ctx)
    }

    /** Start or stop the service to match shouldWatch(). */
    fun service(ctx: Context) {
        val i = Intent(ctx, DoorService::class.java)
        if (shouldWatch(ctx)) {
            if (!DoorService.running) try { ctx.startForegroundService(i) } catch (e: Exception) {
                Events.post("Couldn't start door watching: open the app once")
            }
        } else if (DoorService.running) {
            ctx.stopService(i)
        }
    }
}

/** Entering or leaving the site area. Android lets an app start its service from this event. */
class GeofenceReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        Store.init(ctx)
        val ev = GeofencingEvent.fromIntent(intent) ?: return
        if (ev.hasError()) {
            if (ev.errorCode == GeofenceStatusCodes.GEOFENCE_NOT_AVAILABLE) {   // location turned off: fences are dropped
                Store.inside = null
                Events.post("Location is off: watching everywhere")
                Geo.service(ctx)
            }
            return
        }
        when (ev.geofenceTransition) {
            Geofence.GEOFENCE_TRANSITION_ENTER -> { Store.inside = true; Events.post("Arrived at the site") }
            Geofence.GEOFENCE_TRANSITION_EXIT -> { Store.inside = false; Events.post("Left the site: door watching off") }
            else -> return
        }
        Geo.service(ctx)
    }
}

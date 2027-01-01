package io.github.tanowl.axsys.door

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** After the phone restarts (or the app is updated), carry on watching for doors if that was switched on. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        Store.init(ctx)
        Store.inside = null          // geofences are wiped by a restart: re-register, it answers inside/outside
        Geo.apply(ctx)
        Renew.schedule(ctx)
    }
}

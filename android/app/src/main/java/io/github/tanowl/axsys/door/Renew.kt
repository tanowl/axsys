package io.github.tanowl.axsys.door

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.util.Base64
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * Keeps the pass from running out: with under 30 days left the app asks AXSYS for a new one for the
 * same card, signed with the phone's own key (POST <axsys>/api/mobile/renew). Tried once a day and
 * whenever the app is opened, so a few failures don't matter.
 */
object Renew {
    private const val BEFORE_S = 30 * 86400L
    private const val JOB_ID = 1
    private const val DAY_MS = 24 * 3600_000L
    private val DOMAIN = "AXSYS-RENEW-v1".toByteArray(Charsets.US_ASCII)

    /** Daily check, kept across restarts. Safe to call often. */
    fun schedule(ctx: Context) {
        val js = ctx.getSystemService(JobScheduler::class.java)
        if (Store.cert == null) { js.cancel(JOB_ID); return }
        if (js.getPendingJob(JOB_ID) != null) return
        js.schedule(JobInfo.Builder(JOB_ID, ComponentName(ctx, RenewJob::class.java))
            .setPeriodic(DAY_MS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .build())
    }

    fun due(): Boolean {
        val cert = Store.cert ?: return false
        if (Store.renewApi.isEmpty()) return false
        return DoorProto.parseCert(cert).notAfter - System.currentTimeMillis() / 1000 < BEFORE_S
    }

    /** Blocking: call off the main thread. True when the pass was renewed. */
    @Synchronized
    fun runIfDue(): Boolean {
        if (!due()) return false
        val cert = Store.cert ?: return false
        val body = JSONObject()
            .put("certificate", Base64.encodeToString(cert, Base64.NO_WRAP))
            .put("signature", Base64.encodeToString(PhoneKey.sign(DOMAIN + cert), Base64.NO_WRAP))
        val reply = Enrol.post(Store.renewApi, body)
        if (Store.cert?.contentEquals(cert) != true) return false      // set up again meanwhile: leave that pass alone
        if (reply.code == 403) { Store.cancelled = true; Events.post("This pass is no longer active"); return false }
        if (reply.code !in 200..299) return false
        val new = Base64.decode(reply.json.getString("certificate"), Base64.DEFAULT)
        val a = DoorProto.parseCert(cert)
        val b = DoorProto.parseCert(new)
        if (a.credId != b.credId || a.wiegand != b.wiegand || a.siteId != b.siteId || !a.phonePub.contentEquals(b.phonePub)) return false
        synchronized(Enrol) {                                          // a setup may have finished since the check above
            if (Store.cert?.contentEquals(cert) != true) return false
            Store.cert = new
            Store.cancelled = false
        }
        Events.post("Pass renewed")
        return true
    }
}

class RenewJob : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        Store.init(this)
        thread {
            try { Renew.runIfDue() } catch (_: Exception) {}           // no network or server: tomorrow will do
            jobFinished(params, false)
        }
        return true
    }
    override fun onStopJob(params: JobParameters) = false
}

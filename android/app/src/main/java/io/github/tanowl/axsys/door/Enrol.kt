package io.github.tanowl.axsys.door

import android.net.Uri
import android.os.Build
import android.util.Base64
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Setup with a one-time code from AXSYS (POST <axsys>/api/mobile/enrol). */
object Enrol {
    data class Target(val api: String, val code: String) {
        val host: String get() = Uri.parse(api).host ?: api
        val renewApi: String get() = if (api.endsWith("/enrol")) api.removeSuffix("/enrol") + "/renew" else ""
    }

    /**
     * Accepts what the AXSYS QR code holds (https://<axsys>/axsys/phone/#code=XYZ)
     * and the web page's app link (axsysdoor://enrol?api=<enrol URL>&code=XYZ).
     */
    fun parse(text: String): Target? {
        val u = Uri.parse(text.trim())
        val codeOk = { c: String? -> c != null && Regex("^[A-Za-z0-9_-]{4,64}$").matches(c) }
        if (u.scheme == "axsysdoor" && u.host == "enrol") {
            val api = u.getQueryParameter("api")
            val code = u.getQueryParameter("code")
            if (api == null || !codeOk(code)) return null
            val a = Uri.parse(api)
            if ((a.scheme != "https" && a.scheme != "http") || a.host.isNullOrEmpty()) return null
            return Target(api, code!!)
        }
        if ((u.scheme == "https" || u.scheme == "http") && !u.host.isNullOrEmpty()) {
            val code = Regex("(?:^|&)code=([A-Za-z0-9_-]+)").find(u.fragment ?: "")?.groupValues?.get(1)
            val path = u.path ?: return null
            if (!codeOk(code) || !path.contains("/phone")) return null
            val base = path.substringBefore("/phone")
            val port = if (u.port > 0) ":${u.port}" else ""
            return Target("${u.scheme}://${u.host}$port$base/api/mobile/enrol", code!!)
        }
        return null
    }

    data class Geofence(val lat: Double, val lng: Double, val radius: Int)
    data class Result(val name: String, val label: String, val geofence: Geofence?)

    data class Reply(val code: Int, val json: JSONObject)

    /** Blocking POST of a JSON body. Throws when the server can't be reached. */
    fun post(url: String, body: JSONObject): Reply {
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 10000
            c.readTimeout = 15000
            c.doOutput = true
            c.setRequestProperty("Content-Type", "application/json")
            c.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = c.responseCode
            val text = (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            return Reply(code, try { JSONObject(text) } catch (_: Exception) { JSONObject() })
        } finally {
            c.disconnect()
        }
    }

    /**
     * Blocking: call off the main thread. Saves the new pass; throws with a readable message on
     * failure, in which case the pass already on this phone is left as it was.
     */
    @Synchronized
    fun enrol(t: Target): Result {
        val alias = PhoneKey.create()
        try {
            val pub = PhoneKey.publicRaw(alias)
            val body = JSONObject()
                .put("code", t.code)
                .put("public_key", DoorProto.hex(pub))
                .put("device_name", "${Build.MANUFACTURER} ${Build.MODEL} (app)".take(64))
            val (status, json) = post(t.api, body)
            if (status !in 200..299) throw IllegalStateException(json.optString("error").ifEmpty { "The server said $status" })
            val cert = Base64.decode(json.getString("certificate"), Base64.DEFAULT)
            require(DoorProto.parseCert(cert).phonePub.contentEquals(pub)) { "The server sent a pass for a different key" }
            val g = json.optJSONObject("geofence")?.let {
                if (it.has("lat") && it.has("lng")) Geofence(it.getDouble("lat"), it.getDouble("lng"), it.optInt("radius_m", 300)) else null
            }
            check(Store.savePass(cert, alias)) { "The pass could not be saved on this phone" }
            PhoneKey.keepOnly(alias)
            return Result(json.optString("name"), json.optString("label"), g)
        } catch (e: Exception) {
            if (Store.keyAlias != alias) PhoneKey.delete(alias)
            throw e
        }
    }
}

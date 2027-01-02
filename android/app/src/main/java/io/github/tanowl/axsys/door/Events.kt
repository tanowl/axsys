package io.github.tanowl.axsys.door

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Recent activity, shown on the main screen. */
object Events {
    @Volatile var listener: (() -> Unit)? = null
    private val items = ArrayDeque<String>()
    private val fmt = SimpleDateFormat("HH:mm:ss", Locale.getDefault())

    fun post(msg: String) {
        synchronized(items) {
            items.addFirst("${fmt.format(Date())}  $msg")
            while (items.size > 30) items.removeLast()
        }
        listener?.invoke()
    }

    fun recent(): String = synchronized(items) { items.joinToString("\n") }
}

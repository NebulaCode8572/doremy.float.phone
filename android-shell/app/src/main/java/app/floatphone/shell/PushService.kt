package app.floatphone.shell

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Base64
import android.util.Log
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.graphics.drawable.IconCompat
import androidx.core.app.NotificationManagerCompat
// RemoteInput 必须用 androidx 版：NotificationCompat.Action.addRemoteInput()
// 收的是 androidx.core.app.RemoteInput，与框架的 android.app.RemoteInput
// 是两个类型（同名不同源），混用会直接编译失败。
import androidx.core.app.RemoteInput
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.time.Instant
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * 推送前台服务：不依赖 Google 服务的自建长连接。
 *
 * 原理：用 WebView 里已登录的站点 Cookie 调用站点接口拿到
 * Supabase 地址 / anon key / 当前用户 id，然后用 OkHttp WebSocket
 * 直连 Supabase Realtime，订阅个人频道 shellpush:<userId>。
 * 服务端（push-generate / 测试按钮）发离线消息时会向该频道广播一份，
 * 本服务收到即弹系统通知——App 被杀也能收（前台服务存活期间）。
 */
class PushService : Service() {

    companion object {
        private const val CH_KEEPALIVE = "shell_keepalive"
        private const val CH_MESSAGES = "shell_messages"
        private const val CH_CALLS = "shell_calls"
        private const val NOTIF_FG_ID = 1
        private const val TAG_CALL_PRESENTATION = "CallPresentation"
        const val ACTION_DAILY_ALARM_RETRY = "app.floatphone.shell.DAILY_ALARM_RETRY"
        private var running = false

        fun startDailyAlarmCall(context: Context, sessionId: String, characterName: String, alarmInstanceId: String, attempt: Int): Boolean {
            val intent = Intent(context, PushService::class.java)
                .setAction(ACTION_DAILY_ALARM_RETRY)
                .putExtra(DailyAlarmCallScheduler.EXTRA_SESSION_ID, sessionId)
                .putExtra(DailyAlarmCallScheduler.EXTRA_CHARACTER_NAME, characterName)
                .putExtra(DailyAlarmCallScheduler.EXTRA_CALL_TS, System.currentTimeMillis())
                .putExtra(DailyAlarmCallScheduler.EXTRA_ALARM_INSTANCE_ID, alarmInstanceId)
                .putExtra(DailyAlarmCallScheduler.EXTRA_ATTEMPT, attempt)
            return runCatching {
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
                true
            }.getOrDefault(false)
        }

        fun start(context: Context) {
            if (running) return
            val intent = Intent(context, PushService::class.java)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
            else context.startService(intent)
        }
    }

    private val client = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    /** 拉取远程头像用；超时压短，拿不到就退回默认图标，绝不能拖住通知。 */
    private val avatarClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .build()

    /**
     * 回传箱补扫专用：外层长连接 client 的 readTimeout=0（WebSocket 需要），
     * 拿它发普通 HTTP 请求时，休眠/网络切换造成的半开连接会让补扫线程永久卡死，
     * 之后周期性补扫再也不会执行。补扫必须带总超时，失败了下次再扫。
     */
    private val outboxClient = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .callTimeout(25, TimeUnit.SECONDS)
        .build()

    private var socket: WebSocket? = null
    private var stopped = false
    private var msgSeq = 2
    private var notifId = 100
    private var shellSubRegisteredUserId: String? = null

    /** 断线期间补发过的回传箱 id；只弹通知，不标记 consumed，聊天合并仍由 App 打开时完成。 */
    private val caughtUpOutboxIds = ArrayDeque<String>()
    /** 本次进程内实时广播已弹过的正文，避免补发与实时广播重复弹同一条。 */
    private val recentBroadcastBodies = ArrayDeque<String>()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        createChannels()
        startForeground(NOTIF_FG_ID, buildKeepAliveNotification("等待连接…"))
        thread(name = "shell-push-loop") { connectionLoop() }
        // Realtime broadcast 是「发完即忘」：手机休眠/网络切换时连接可能还显示已连上，
        // 但广播已经丢了，只有等下次重连才会补扫。再加一层周期性补扫兜底，
        // 每 3 分钟从回传箱补弹漏掉的通知，不必等用户打开 App 才看到消息。
        thread(name = "shell-push-periodic-catchup") {
            while (!stopped) {
                sleepSec(180)
                if (stopped) break
                catchUpMissedOutbox()
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_DAILY_ALARM_RETRY) {
            val name = intent.getStringExtra(DailyAlarmCallScheduler.EXTRA_CHARACTER_NAME).orEmpty().ifBlank { "角色" }
            val sessionId = intent.getStringExtra(DailyAlarmCallScheduler.EXTRA_SESSION_ID).orEmpty()
            val alarmInstanceId = intent.getStringExtra(DailyAlarmCallScheduler.EXTRA_ALARM_INSTANCE_ID).orEmpty()
            val callTs = intent.getLongExtra(DailyAlarmCallScheduler.EXTRA_CALL_TS, System.currentTimeMillis())
            val attempt = intent.getIntExtra(DailyAlarmCallScheduler.EXTRA_ATTEMPT, 2)
            try {
                runCatching { showIncomingCallNotification(name, sessionId, callTs, alarmInstanceId, attempt) }
                    .onFailure { DailyAlarmCallScheduler.onDeliveryFailure(this, sessionId, name, alarmInstanceId, attempt) }
            } finally {
                if (attempt >= 2) DailyAlarmCallScheduler.clearRetryDispatch(this, alarmInstanceId)
            }
        } else {
            // A sticky service restart or a normal push can resume a retry that was persisted
            // just before the process died.
            DailyAlarmCallScheduler.restoreRetryDispatch(this)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopped = true
        running = false
        socket?.cancel()
        super.onDestroy()
    }

    // ── 连接循环：拿配置 → 连 WS → 断线退避重连 ──
    private fun connectionLoop() {
        var backoffSec = 5L
        while (!stopped) {
            val config = fetchConfig()
            if (config == null) {
                updateKeepAlive("未登录或站点不可达，稍后重试")
                sleepSec(60); continue
            }
            updateKeepAlive("正在连接推送服务…")
            val closedNormally = runSocket(config)
            if (stopped) break
            updateKeepAlive("连接断开，重连中…")
            sleepSec(if (closedNormally) 3 else backoffSec)
            backoffSec = (backoffSec * 2).coerceAtMost(120)
            if (closedNormally) backoffSec = 5
        }
    }

    private data class PushConfig(val supabaseUrl: String, val anonKey: String, val userId: String)

    /** 借 WebView 的登录 Cookie 调站点接口获取连接参数。 */
    private fun fetchConfig(): PushConfig? = runCatching {
        // 单机模式（NEXT_PUBLIC_SELF_HOSTED_MODE=true）不走登录流程，WebView 里
        // 可能完全没有 Cookie。此前这里 `?: return null` 把这种正常情况直接判成
        // 「未登录」，壳于是永远拿不到配置、常驻通知停在「未登录或站点不可达」。
        // 改为：Cookie 缺失也照常请求，放不放行交给服务端裁决。
        val cookie = CookieManager.getInstance().getCookie(MainActivity.SITE_URL).orEmpty()

        fun getJson(path: String): JSONObject? {
            val builder = Request.Builder()
                .url("${MainActivity.SITE_URL}$path")
                .header("Accept", "application/json")
            // 空 Cookie 头可能被服务端/WAF 拒绝，为空时干脆不带这个头。
            if (cookie.isNotEmpty()) builder.header("Cookie", cookie)
            val request = builder.build()
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return null
                return JSONObject(response.body?.string() ?: return null)
            }
        }

        val me = getJson("/api/auth/me") ?: return null
        val userId = me.optJSONObject("account")?.optString("id").orEmpty()
        if (userId.isEmpty()) return null
        val online = getJson("/api/online/config") ?: return null
        if (!online.optBoolean("configured")) return null
        val url = online.optString("supabaseUrl")
        val key = online.optString("anonKey")
        if (url.isEmpty() || key.isEmpty()) return null
        registerShellSubscription(cookie, userId)
        PushConfig(url.trimEnd('/'), key, userId)
    }.getOrNull()

    /**
     * 在站点注册一条合成推送订阅（endpoint = shell:<userId>）。
     * 作用是让离线消息排期的"账号已订阅"门控放行，并让服务端知道
     * 要往 shellpush 频道广播；服务端不会对它做 Web Push 投递。
     */
    private fun registerShellSubscription(cookie: String, userId: String) {
        if (shellSubRegisteredUserId == userId) return
        runCatching {
            val body = JSONObject()
                .put("endpoint", "shell:$userId")
                .put(
                    "keys",
                    JSONObject().put("p256dh", "shell").put("auth", "shell"),
                )
                .toString()
                .toRequestBody("application/json".toMediaType())
            val builder = Request.Builder()
                .url("${MainActivity.SITE_URL}/api/push/subscribe")
                .post(body)
            if (cookie.isNotEmpty()) builder.header("Cookie", cookie)
            val request = builder.build()
            client.newCall(request).execute().use { response ->
                if (response.isSuccessful) shellSubRegisteredUserId = userId
            }
        }
    }

    /** 跑一条 WebSocket 直到断开；返回是否属于正常关闭。 */
    private fun runSocket(config: PushConfig): Boolean {
        val wsUrl = config.supabaseUrl.replaceFirst("http", "ws") +
            "/realtime/v1/websocket?apikey=${config.anonKey}&vsn=1.0.0"
        val topic = "realtime:shellpush:${config.userId}"
        val lock = Object()
        val openedAtMs = System.currentTimeMillis()
        val lastServerMsgAt = java.util.concurrent.atomic.AtomicLong(openedAtMs)
        var normal = false
        var done = false

        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val join = JSONObject()
                    .put("topic", topic)
                    .put("event", "phx_join")
                    .put("ref", "1")
                    .put(
                        "payload",
                        JSONObject().put(
                            "config",
                            JSONObject()
                                .put("broadcast", JSONObject().put("self", false))
                                .put("presence", JSONObject().put("key", "")),
                        ),
                    )
                webSocket.send(join.toString())
                // Phoenix 心跳（OkHttp pingInterval 是 TCP 层，这里是协议层）
                thread(name = "shell-push-heartbeat") {
                    while (!done && !stopped) {
                        sleepSec(25)
                        if (done || stopped) break
                        // 连接假死（心跳发出去但服务端 90 秒没有任何回执/消息）时主动断开，
                        // 让外层退避重连并重跑 catchUpMissedOutbox；否则会把广播静默丢掉。
                        if (System.currentTimeMillis() - lastServerMsgAt.get() > 90_000L) {
                            webSocket.close(1001, "heartbeat stalled")
                            break
                        }
                        runCatching {
                            webSocket.send(
                                JSONObject()
                                    .put("topic", "phoenix")
                                    .put("event", "heartbeat")
                                    .put("payload", JSONObject())
                                    .put("ref", (msgSeq++).toString())
                                    .toString(),
                            )
                        }
                    }
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                lastServerMsgAt.set(System.currentTimeMillis())
                runCatching {
                    val msg = JSONObject(text)
                    // Supabase Realtime 的 phx_join 成功回执才代表频道真正订阅成功；
                    // WebSocket onOpen 仅表示 TCP/WebSocket 建立，不能提前报「已连接」。
                    if (msg.optString("event") == "phx_reply" && msg.optString("ref") == "1") {
                        val reply = msg.optJSONObject("payload")
                        if (reply?.optString("status") == "ok") {
                            updateKeepAlive("已连接，等待角色消息")
                            // Supabase Realtime broadcast 是「发完即忘」：壳休眠/断线期间
                            // 服务端生成的消息只会落在 push_outbox，广播直接丢弃。
                            // 每次频道订阅成功主动补一次回传箱，把断线期间漏掉的消息补弹通知；
                            // 不标记 consumed，App 打开时照常合并进聊天记录。
                            catchUpMissedOutbox(openedAtMs)
                        } else {
                            val reason = reply?.optJSONObject("response")?.optString("reason").orEmpty()
                            updateKeepAlive(if (reason.isNotEmpty()) "频道订阅失败：$reason" else "频道订阅失败，稍后重试")
                            // 加入频道失败就结束本次连接，让外层退避后重新取配置并重连。
                            synchronized(lock) { done = true; lock.notifyAll() }
                            webSocket.close(1000, "channel join failed")
                        }
                        return
                    }
                    if (msg.optString("event") != "broadcast") return
                    val payload = msg.optJSONObject("payload") ?: return
                    if (payload.optString("event") != "notify") return
                    val body = payload.optJSONObject("payload") ?: return
                    val title = body.optString("title").ifEmpty { "小手机" }
                    val text2 = body.optString("body").ifEmpty { "有新消息" }
                    // 来电：全屏来电通知（任何一步失败回落普通通知，主路不受影响）
                    if (body.optString("kind") == "call") {
                        val characterName = body.optString("characterName").ifEmpty { title }
                        val sessionId = body.optString("sessionId")
                        val alarmInstanceId = body.optString("alarmInstanceId")
                        val alarmAttempt = body.optInt("alarmAttempt", 1)
                        val shown = runCatching {
                            showIncomingCallNotification(
                                characterName,
                                sessionId,
                                body.optLong("callTs", System.currentTimeMillis()),
                                alarmInstanceId,
                                alarmAttempt,
                                body.optString("avatar"),
                            )
                        }.isSuccess
                        if (shown) return
                        if (alarmInstanceId.isNotBlank()) {
                            // A failed native notification is a failed call delivery: retry once,
                            // then use the native alarm if the second presentation also fails.
                            DailyAlarmCallScheduler.onDeliveryFailure(
                                this@PushService, sessionId, characterName, alarmInstanceId, alarmAttempt,
                            )
                            return
                        }
                    }
                    synchronized(recentBroadcastBodies) {
                        recentBroadcastBodies.addLast(text2)
                        while (recentBroadcastBodies.size > 200) recentBroadcastBodies.removeFirst()
                    }
                    showMessageNotification(title, text2, body.optString("sessionId"), body.optString("avatar"))
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                normal = true
                synchronized(lock) { done = true; lock.notifyAll() }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                synchronized(lock) { done = true; lock.notifyAll() }
            }
        }

        socket = client.newWebSocket(
            Request.Builder().url(wsUrl).build(),
            listener,
        )
        synchronized(lock) {
            while (!done && !stopped) runCatching { lock.wait(30_000) }
        }
        socket?.cancel()
        socket = null
        return normal
    }

    // ── 断线补发：Realtime broadcast 不排队，重连后从回传箱补弹漏掉的通知 ──
    private fun catchUpMissedOutbox(nowMs: Long = System.currentTimeMillis()) {
        thread(name = "shell-push-catchup") {
            // 休眠刚醒时 CPU 可能很快又被冻结，拿一把短时 WakeLock 保住这次补扫，
            // 确保请求发出去、通知弹出来之后再释放（25s 超时兜底防漏放）。
            val wakeLock = getSystemService(PowerManager::class.java)
                ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FloatShell:outboxCatchup")
            runCatching {
                wakeLock?.acquire(25_000L)
                val prefs = getSharedPreferences("shell_push_catchup", Context.MODE_PRIVATE)
                val connectedAtMs = nowMs
                val storedAt = prefs.getLong("last_catchup_at", 0L)
                // 首次安装只补最近 24 小时，避免把更早的历史消息一口气全弹出来；
                // 之后只补「上次补发之后、本次重连之前」这一段，进程重启也不会重播。
                val windowStart = if (storedAt > 0L) storedAt - 60_000L else connectedAtMs - 24 * 60 * 60 * 1000L

                val cookie = CookieManager.getInstance().getCookie(MainActivity.SITE_URL).orEmpty()
                val builder = Request.Builder()
                    .url("${MainActivity.SITE_URL}/api/push/outbox")
                    .header("Accept", "application/json")
                // 空 Cookie 头可能被服务端/WAF 拒绝，为空时干脆不带这个头。
                if (cookie.isNotEmpty()) builder.header("Cookie", cookie)
                // 只有成功拉取且未被单批 20 条上限截断时才推进水位；否则保留旧水位，
                // 下次重连继续补扫（caughtUpOutboxIds 挡住已弹条目），避免漏通知。
                var canAdvanceWatermark = false
                outboxClient.newCall(builder.build()).execute().use { response ->
                    if (!response.isSuccessful) return@use
                    val json = JSONObject(response.body?.string().orEmpty())
                    if (!json.optBoolean("ok")) return@use
                    val entries = json.optJSONArray("entries") ?: return@use
                    canAdvanceWatermark = entries.length() < 20
                    for (i in 0 until entries.length()) {
                        if (stopped) return@use
                        val entry = entries.optJSONObject(i) ?: continue
                        val id = entry.optString("id")
                        if (id.isEmpty()) continue
                        val createdMs = runCatching {
                            Instant.parse(entry.optString("created_at")).toEpochMilli()
                        }.getOrDefault(0L)
                        // 只补上次补发之后、本次连接建立之前生成的条目：
                        // 本次连接之后的走实时广播，避免重复弹。
                        if (createdMs <= 0L || createdMs < windowStart || createdMs > connectedAtMs) continue
                        val already = synchronized(caughtUpOutboxIds) {
                            if (caughtUpOutboxIds.contains(id)) true
                            else {
                                caughtUpOutboxIds.addLast(id)
                                while (caughtUpOutboxIds.size > 500) caughtUpOutboxIds.removeFirst()
                                false
                            }
                        }
                        if (already) continue

                        val meta = entry.optJSONObject("meta")
                        val title = meta?.optString("characterName").orEmpty()
                            .ifEmpty { meta?.optString("notifyTitle").orEmpty() }
                            .ifEmpty { "小手机" }
                        val sessionId = meta?.optString("sessionId").orEmpty()
                            .ifEmpty { entry.optString("session_id") }
                            .takeIf { it.isNotEmpty() && it != "null" }
                        val avatar = meta?.optString("avatar").orEmpty()
                        for (part in splitOutboxForNotification(entry.optString("raw_text"))) {
                            val alreadyBroadcast = synchronized(recentBroadcastBodies) {
                                recentBroadcastBodies.contains(part)
                            }
                            if (alreadyBroadcast) continue
                            showMessageNotification(title, part, sessionId, avatar)
                            synchronized(recentBroadcastBodies) {
                                recentBroadcastBodies.addLast(part)
                                while (recentBroadcastBodies.size > 500) recentBroadcastBodies.removeFirst()
                            }
                        }
                    }
                }
                if (canAdvanceWatermark) {
                    prefs.edit().putLong("last_catchup_at", connectedAtMs).apply()
                }
            }.onFailure { Log.w("PushService", "catchUpMissedOutbox failed", it) }
                .also {
                    runCatching { if (wakeLock?.isHeld == true) wakeLock.release() }
                }
        }
    }

    /** 与服务端 splitResponseForPushPreview 同口径的轻量分段，最多 6 段、每段 200 字。 */
    private fun splitOutboxForNotification(raw: String): List<String> {
        val cleaned = raw
            .replace(Regex("\\[(?:状态栏|内心|状态)[:：][^\\]]*\\]"), "")
            .replace(Regex("\\n{3,}"), "\n\n")
            .trim()
        if (cleaned.isEmpty()) return listOf("发来一条消息")
        return cleaned.split(Regex("\\n\\n+"))
            .map { it.replace(Regex("\\s+"), " ").trim() }
            .filter { it.isNotEmpty() }
            .take(6)
            .map { it.take(200) }
    }

    // ── 通知 ──
    private fun createChannels() {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CH_KEEPALIVE, "后台连接", NotificationManager.IMPORTANCE_MIN).apply {
                description = "维持角色消息接收通道（可在此关闭常驻通知的显示）"
                setShowBadge(false)
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(CH_MESSAGES, "角色消息", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "角色发来的离线消息"
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(CH_CALLS, "角色来电", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "角色打来的语音电话（只振动，不响铃）"
                setSound(null, null)
                enableVibration(false) // 振动由 CallAlert 循环控制，渠道自带的一次性振动关掉
            },
        )
    }

    /**
     * 点通知的落点：带 sessionId 时经深链直达对应会话，否则回首页。
     * 深链与 MainActivity 共用 EXTRA_OPEN_URL 通道。
     */
    private fun contentIntent(sessionId: String? = null): PendingIntent {
        val intent = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val id = sessionId?.trim().orEmpty()
        if (id.isNotEmpty()) {
            intent.putExtra(
                MainActivity.EXTRA_OPEN_URL,
                "${MainActivity.SITE_URL.trimEnd('/')}/#open-chat=${android.net.Uri.encode(id)}",
            )
        }
        return PendingIntent.getActivity(
            this, 0, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun buildKeepAliveNotification(text: String): Notification =
        NotificationCompat.Builder(this, CH_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("小手机")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(contentIntent())
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()

    private fun updateKeepAlive(text: String) {
        getSystemService(NotificationManager::class.java)
            .notify(NOTIF_FG_ID, buildKeepAliveNotification(text))
    }

    /**
     * 全屏来电通知：锁屏/熄屏直接弹 IncomingCallActivity，亮屏时是带
     * 接听/拒接按钮的 heads-up。振动循环 + 55s 超时未接由 CallAlert 管。
     */
    private fun showIncomingCallNotification(
        characterName: String,
        sessionId: String,
        callTs: Long,
        alarmInstanceId: String = "",
        alarmAttempt: Int = 1,
        avatarUrl: String = "",
    ) {
        // Persist the timeout before exposing the notification. Duplicate deliveries for an
        // existing instance/attempt are ignored; attempt 2 replaces attempt 1.
        if (alarmInstanceId.isNotBlank()) {
            // A disabled/replaced or substantially delayed occurrence must not resurrect a call.
            if (!DailyAlarmWatchdogScheduler.isOccurrenceActive(this, alarmInstanceId)) {
                DailyAlarmCallScheduler.markTerminal(this, alarmInstanceId)
                return
            }
            val accepted = DailyAlarmCallScheduler.schedule(this, sessionId, characterName, callTs, alarmInstanceId, alarmAttempt)
            if (!accepted) return
        }
        val fullScreen = Intent(this, IncomingCallActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(IncomingCallActivity.EXTRA_SESSION_ID, sessionId)
            putExtra(IncomingCallActivity.EXTRA_CHARACTER_NAME, characterName)
            putExtra(IncomingCallActivity.EXTRA_CALL_TS, callTs)
            putExtra(IncomingCallActivity.EXTRA_ALARM_INSTANCE_ID, alarmInstanceId)
        }
        val fullScreenPending = PendingIntent.getActivity(
            this, 60, fullScreen,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        fun buildAction(actionName: String, code: Int): PendingIntent = PendingIntent.getBroadcast(
            this, code,
            Intent(this, CallActionReceiver::class.java).apply {
                action = actionName
                putExtra(CallActionReceiver.EXTRA_SESSION_ID, sessionId)
                putExtra(CallActionReceiver.EXTRA_CALL_TS, callTs)
                putExtra(CallActionReceiver.EXTRA_ALARM_INSTANCE_ID, alarmInstanceId)
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val declinePending = buildAction(CallActionReceiver.ACTION_DECLINE, 61)
        val answerPending = buildAction(CallActionReceiver.ACTION_ANSWER, 62)
        val builder = NotificationCompat.Builder(this, CH_CALLS)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(characterName)
            .setContentText("邀请你语音通话…")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(true)
            .setAutoCancel(false)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setFullScreenIntent(fullScreenPending, true)
            .setContentIntent(fullScreenPending)

        // Android 12+ 使用系统 CallStyle：由系统绘制桌面/锁屏来电卡片，
        // 包含来电者身份、拒接与接听按钮；旧系统保留兼容的 heads-up action。
        val callerAvatar = loadAvatarBitmap(avatarUrl)
        if (Build.VERSION.SDK_INT >= 31) {
            val callerBuilder = Person.Builder()
                .setName(characterName)
                .setImportant(true)
            callerAvatar?.let { callerBuilder.setIcon(IconCompat.createWithBitmap(it)) }
            builder.setStyle(
                NotificationCompat.CallStyle.forIncomingCall(callerBuilder.build(), declinePending, answerPending),
            )
        } else {
            builder.addAction(0, "拒接", declinePending)
                .addAction(0, "接听", answerPending)
        }
        callerAvatar?.let { builder.setLargeIcon(it) }
        val notification = builder.build()
        val notificationManager = getSystemService(NotificationManager::class.java)
        notificationManager.notify(CallAlert.NOTIF_CALL_ID, notification)
        // 来电主流程必须先启动；诊断代码即使在个别 ROM 上异常，也不能阻断响铃。
        if (alarmInstanceId.isNotBlank()) {
            CallAlert.start(this, sessionId, characterName, timeoutMs = 0L)
        } else {
            CallAlert.start(this, sessionId, characterName) {
                // 普通来电超时：收场并显示未接来电通知。
                CallAlert.stop(this)
                runCatching { showMissedCallNotification(characterName) }
            }
        }
        runCatching { logCallPresentationDiagnostics(notificationManager) }
            .onFailure { Log.w(TAG_CALL_PRESENTATION, "diagnostics failed", it) }
    }

    /**
     * Records the OS-side conditions that determine whether Android can launch the
     * full-screen incoming-call Activity or downgrade it to a heads-up notification.
     * This is diagnostic only: it does not change notification behavior or permissions.
     */
    private fun logCallPresentationDiagnostics(notificationManager: NotificationManager) {
        val notificationsEnabled = NotificationManagerCompat.from(this).areNotificationsEnabled()
        val fullScreenIntentAllowed = if (Build.VERSION.SDK_INT >= 34) {
            runCatching { notificationManager.canUseFullScreenIntent() }.getOrNull()
        } else {
            null // Android 13 and below do not expose this runtime query.
        }
        val channelImportance = notificationManager.getNotificationChannel(CH_CALLS)?.importance ?: -1
        val notificationPosted = runCatching {
            notificationManager.activeNotifications.any { it.id == CallAlert.NOTIF_CALL_ID }
        }.getOrDefault(false)
        val screenInteractive = runCatching {
            getSystemService(PowerManager::class.java).isInteractive
        }.getOrDefault(false)

        Log.i(
            TAG_CALL_PRESENTATION,
            "call notification posted; sdk=${Build.VERSION.SDK_INT}, " +
                "notificationsEnabled=$notificationsEnabled, " +
                "fullScreenIntentAllowed=$fullScreenIntentAllowed, " +
                "channelImportance=$channelImportance, " +
                "activeNotification=$notificationPosted, " +
                "screenInteractive=$screenInteractive, category=CALL, fullScreenIntent=true",
        )
    }

    private fun showMissedCallNotification(characterName: String) {
        val notification = NotificationCompat.Builder(this, CH_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(characterName)
            .setContentText("未接来电")
            .setAutoCancel(true)
            .setContentIntent(contentIntent())
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        getSystemService(NotificationManager::class.java).notify(CallAlert.NOTIF_MISSED_ID, notification)
    }

    private fun showMessageNotification(title: String, body: String, sessionId: String? = null, avatarUrl: String? = null) {
        val builder = NotificationCompat.Builder(this, CH_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(contentIntent(sessionId))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
        // 角色头像当通知大图标（服务端随广播带的 avatar：data URL 或直链）。
        // 取不到就退回默认图标——头像只是锦上添花，绝不能拖住或搞丢通知。
        loadAvatarBitmap(avatarUrl)?.let { builder.setLargeIcon(it) }
        // 带「回复」按钮：用户可以直接在通知横幅上回一句，不用点开 App。
        // 没有 sessionId 的通知（系统提醒类）挂了也没处送，所以只在有时才加。
        val sid = sessionId?.trim().orEmpty()
        if (sid.isNotEmpty()) builder.addAction(buildReplyAction(sid))
        getSystemService(NotificationManager::class.java).notify(notifId++, builder.build())
        if (notifId > 400) notifId = 100
    }

    /**
     * 构造通知上的「回复」动作（系统级快捷回复）。
     *
     * PendingIntent 必须是 MUTABLE：用户输入要先被系统填进 RemoteInput，
     * 不可变的 PendingIntent 装不下这个结果，回复框会打不开。
     */
    private fun buildReplyAction(sessionId: String): NotificationCompat.Action {
        val remoteInput = RemoteInput.Builder(NotificationReplyReceiver.KEY_REPLY_TEXT)
            .setLabel("回复")
            .build()
        val intent = Intent(this, NotificationReplyReceiver::class.java).apply {
            action = NotificationReplyReceiver.ACTION_REPLY
            putExtra(NotificationReplyReceiver.EXTRA_SESSION_ID, sessionId)
        }
        // requestCode 用 sessionId 的哈希：不同会话各自一个 PendingIntent，
        // 否则 FLAG_UPDATE_CURRENT 会让后一条通知顶掉前一条的回复目标。
        val pending = PendingIntent.getBroadcast(
            this,
            sessionId.hashCode(),
            intent,
            PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Action.Builder(R.drawable.ic_stat, "回复", pending)
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(true)
            .build()
    }

    /**
     * 把广播里的头像串变成通知大图标。支持 data:image/... 内联与 http(s) 直链；
     * 解析失败或超时一律返回 null，调用方退回应用图标。
     */
    private fun loadAvatarBitmap(avatarUrl: String?): Bitmap? {
        val value = avatarUrl?.trim().orEmpty()
        if (value.isEmpty()) return null
        // 老壳不认识 avatar 字段时这里是空串，自然跳过；异常也绝不能影响通知。
        return runCatching {
            if (value.startsWith("data:image/")) decodeDataUrlBitmap(value) else fetchRemoteAvatar(value)
        }.getOrNull()
    }

    /** 解 data:image/png;base64,xxxx 形式的内联头像。 */
    private fun decodeDataUrlBitmap(dataUrl: String): Bitmap? = runCatching {
        val comma = dataUrl.indexOf(',')
        if (comma < 0) return@runCatching null
        val header = dataUrl.substring(0, comma)
        if (!header.contains("base64", ignoreCase = true)) return@runCatching null
        val bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    }.getOrNull()

    /** 拉取远程头像。可能是站点上的受保护资源，这里带上 WebView 的登录 Cookie；失败返回 null。 */
    private fun fetchRemoteAvatar(url: String): Bitmap? = runCatching {
        if (!url.startsWith("http://") && !url.startsWith("https://")) return@runCatching null
        val builder = Request.Builder().url(url)
        val cookie = CookieManager.getInstance().getCookie(url)
        if (!cookie.isNullOrEmpty()) builder.header("Cookie", cookie)
        avatarClient.newCall(builder.build()).execute().use { response ->
            if (!response.isSuccessful) return@runCatching null
            val bytes = response.body?.bytes() ?: return@runCatching null
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        }
    }.getOrNull()

    private fun sleepSec(sec: Long) {
        runCatching { Thread.sleep(sec * 1000) }
    }
}

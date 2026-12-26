import { NextResponse } from "next/server";

import { getCurrentAccount } from "@/lib/server/account-auth";
import { broadcastShellNotify, getOrCreateVapidConfig } from "@/lib/server/push-service";
import { encodeSupabaseFilter, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";
import { encodeOutboxUserScope, getOutboxUserScope } from "@/lib/server/outbox-user-scope";

/**
 * 离线推送全链路自检。
 *
 * 为什么需要这个：离线推送是一条很长的链（站点配置 → 账号 → 订阅 → 建任务 →
 * 服务端扫描 → 调模型 → 写回传箱 → 广播 → 壳长连接 → 系统通知），任何一段断了
 * 的现象都一样：收不到消息。过去链上没有观测点，只能猜。
 *
 * 这里把链拆成若干可独立判定的段，逐段给出「通过 / 未通过 / 需注意」和下一步该
 * 做什么。默认还会真发一条广播到壳通道，把「服务端能不能推到这台设备」这件事
 * 直接变成可观测的结果。
 *
 * 只读查询 + 一条测试广播，不会改动任何业务数据。
 */

type StepStatus = "ok" | "warn" | "fail";

type Step = {
  key: string;
  label: string;
  status: StepStatus;
  detail: string;
  hint?: string;
};

const SHELL_PREFIX = "shell:";

export async function GET(request: Request) {
  const url = new URL(request.url);
  // 自检默认只读；只有用户明确点击「发送测试通知」时传 ?probe=1。
  const probe = url.searchParams.get("probe") === "1";
  const steps: Step[] = [];

  // ── ① 站点配置 ──
  const supabase = getSupabaseServerConfig();
  if (!supabase) {
    steps.push({
      key: "site",
      label: "站点 Supabase 配置",
      status: "fail",
      detail: "缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY。",
      hint: "在部署平台环境变量里补齐后重新部署。",
    });
    return NextResponse.json({ ok: false, steps, summary: "站点未配置 Supabase，后续步骤无法进行。" });
  }
  steps.push({ key: "site", label: "站点 Supabase 配置", status: "ok", detail: `已配置：${supabase.url}` });

  // NEXT_PUBLIC_SELF_HOSTED_MODE 是构建期注入，服务端读到的就是打包时的值。
  const selfHosted = process.env.NEXT_PUBLIC_SELF_HOSTED_MODE === "true";
  steps.push({
    key: "mode",
    label: "单机模式开关",
    status: selfHosted ? "ok" : "fail",
    detail: selfHosted
      ? "NEXT_PUBLIC_SELF_HOSTED_MODE=true，离线任务接口已开放。"
      : "/api/push/jobs 与 /api/push/outbox 会直接返回 503，任务永远建不起来。",
    hint: selfHosted ? undefined : "设为 true 后必须重新部署（该变量是构建期注入，改完不部署不生效）。",
  });

  // ── ② 账号身份 ──
  const account = await getCurrentAccount(request).catch(() => null);
  if (!account) {
    steps.push({
      key: "account",
      label: "账号身份",
      status: "fail",
      detail: "未取得当前账号。",
      hint: "确认已登录。壳的订阅与任务是挂在站点账号 id 下的，身份拿不到后面全断。",
    });
    return NextResponse.json({ ok: false, steps, summary: "没有账号身份，无法继续。" });
  }
  steps.push({ key: "account", label: "账号身份", status: "ok", detail: account.id });
  // 单机模式下任务/回传箱同时属于 local_user 与 owner，统计不能只查当前站点账号。
  const userScope = encodeOutboxUserScope(getOutboxUserScope(account.id));

  // ── ③ 推送订阅 ──
  const subs = await supabaseRestFetch<{ endpoint: string }[]>(
    `push_subscriptions?user_id=eq.${encodeSupabaseFilter(account.id)}&select=endpoint&limit=50`,
  );
  if (!subs.ok) {
    steps.push({ key: "subs", label: "推送订阅", status: "fail", detail: `查询失败：${subs.error}` });
  } else {
    // 壳订阅的 endpoint 是合成的 shell:<账号id>，服务端凭前缀分流，不走 Web Push。
    const shellCount = subs.data.filter(row => row.endpoint.startsWith(SHELL_PREFIX)).length;
    const webCount = subs.data.length - shellCount;
    if (subs.data.length === 0) {
      steps.push({
        key: "subs",
        label: "推送订阅",
        status: "fail",
        detail: "该账号名下没有任何订阅——这是「收不到任何消息」最常见的原因。",
        hint: "壳需要成功连过一次长连接才会注册。通知栏常驻通知显示「已连接，等待角色消息」即已注册；显示「未登录或站点不可达」则还没注册成功。",
      });
    } else {
      steps.push({
        key: "subs",
        label: "推送订阅",
        status: shellCount > 0 ? "ok" : "warn",
        detail: `共 ${subs.data.length} 条：壳通道 ${shellCount} 条，Web Push ${webCount} 条。`,
        hint: shellCount === 0 ? "没有 shell: 订阅，离线消息不会被广播到壳的长连接。" : undefined,
      });
    }
  }

  // ── ④ 离线任务表 ──
  const jobs = await supabaseRestFetch<{ trigger_key: string; kind: string; status: string; execute_at: string }[]>(
    `push_jobs?user_id=in.(${userScope})&select=trigger_key,kind,status,execute_at&order=execute_at.desc&limit=20`,
  );
  if (!jobs.ok) {
    steps.push({ key: "jobs", label: "离线任务表 push_jobs", status: "fail", detail: `查询失败：${jobs.error}` });
  } else {
    const pending = jobs.data.filter(row => row.status === "pending");
    steps.push({
      key: "jobs",
      label: "离线任务表 push_jobs",
      status: jobs.data.length > 0 ? "ok" : "warn",
      detail: jobs.data.length === 0
        ? "一条记录都没有——说明预约根本没建起来，不是投递失败。"
        : `最近 ${jobs.data.length} 条，其中待执行 ${pending.length} 条：${jobs.data.slice(0, 5).map(row => row.kind).join("、")}`,
      hint: jobs.data.length === 0
        ? "依次查：主动消息规则建了吗？订阅门控过了吗？触发时刻是否落在安静时段？"
        : undefined,
    });
  }

  // ── ④b 定时扫描器活性 ──
  // 只建任务、不派发，症状和「收不到主动消息」完全一样。到点超过 5 分钟仍 pending
  // 就说明 pg_cron 的扫描器没把请求送到 Cloud 函数（最常见是 URL 里残留
  // __PROJECT_REF__ 占位符，每分钟 DNS 解析失败），必须显式报出来。
  const overdueCutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const overdue = await supabaseRestFetch<{ trigger_key: string; execute_at: string }[]>(
    `push_jobs?user_id=in.(${userScope})&status=eq.pending&execute_at=lt.${encodeSupabaseFilter(overdueCutoff)}&select=trigger_key,execute_at&limit=5`,
  );
  if (overdue.ok && overdue.data.length > 0) {
    steps.push({
      key: "cron",
      label: "服务端定时扫描器",
      status: "fail",
      detail: `有 ${overdue.data.length} 条任务到点超过 5 分钟仍是 pending，服务端没有派发。`,
      hint: "在 Supabase SQL Editor 检查 cron.job 中 ai-phone-personal-push-jobs-scan 的 URL：__PROJECT_REF__ 必须替换成真实项目 ref，否则每分钟 DNS 解析失败。",
    });
  } else if (overdue.ok) {
    steps.push({
      key: "cron",
      label: "服务端定时扫描器",
      status: "ok",
      detail: "没有逾期未派发的任务。",
    });
  }

  // ── ④c 近 24 小时生成失败 ──
  // 「任务到点了、cron 也派发了，但云函数里 LLM 报错」同样是收不到主动消息，
  // 且 cron 活性检查（只看 pending 逾期）完全看不到，必须单独报出来。
  const failSince = new Date(Date.now() - 24 * 3600_000).toISOString();
  const recentFailed = await supabaseRestFetch<{ trigger_key: string; result_note: string | null }[]>(
    `push_jobs?user_id=in.(${userScope})&status=eq.failed&execute_at=gte.${encodeSupabaseFilter(failSince)}&select=trigger_key,result_note&limit=5`,
  );
  if (recentFailed.ok) {
    const firstNote = (recentFailed.data[0]?.result_note || "").slice(0, 140);
    steps.push({
      key: "recentFailed",
      label: "近 24 小时生成失败",
      status: recentFailed.data.length > 0 ? "fail" : "ok",
      detail: recentFailed.data.length === 0
        ? "没有失败任务。"
        : `${recentFailed.data.length} 条任务到点后生成失败：${firstNote || "无错误详情"}`,
      hint: recentFailed.data.length > 0
        ? "常见原因是模型接口额度/密钥失效或返回空内容；点开 push_jobs 的 result_note 看完整报错。"
        : undefined,
    });
  }

  // ── ④d 最近投递结果 ──
  // 生成成功、outbox 也写了，但广播/Web Push 报错时 result_note 会带 errors:。
  // 这时聊天里可能有消息、通知却没弹，属于「打开 App 才看到」的同类根因。
  const recentDone = await supabaseRestFetch<{ result_note: string | null }[]>(
    `push_jobs?user_id=in.(${userScope})&status=eq.done&select=result_note&order=execute_at.desc&limit=10`,
  );
  if (recentDone.ok) {
    const errored = recentDone.data.filter(row => /errors:/.test(row.result_note || ""));
    steps.push({
      key: "delivery",
      label: "最近投递结果",
      status: errored.length > 0 ? "fail" : "ok",
      detail: errored.length === 0
        ? `最近 ${recentDone.data.length} 条已完成任务投递正常。`
        : `最近 ${recentDone.data.length} 条里有 ${errored.length} 条投递报错：${(errored[0].result_note || "").slice(0, 140)}`,
      hint: errored.length > 0
        ? "检查 Supabase Realtime 广播与 Web Push 订阅；若长期报错，在「设置 → 云服务部署」重新部署一次个人云。"
        : undefined,
    });
  }

  // ── ⑤ 回传箱积压 ──
  const outbox = await supabaseRestFetch<{ id: string }[]>(
    `push_outbox?user_id=in.(${userScope})&consumed_at=is.null&select=id&limit=50`,
  );
  if (outbox.ok) {
    steps.push({
      key: "outbox",
      label: "回传箱 push_outbox",
      status: "ok",
      detail: outbox.data.length === 0
        ? "没有积压。"
        : `有 ${outbox.data.length} 条已生成但还没合并进聊天（打开 App 应会自动取回）。`,
    });
  }

  // ── ⑥ Web Push 密钥自举 ──
  try {
    const vapid = await getOrCreateVapidConfig();
    steps.push({
      key: "vapid",
      label: "Web Push 密钥",
      status: vapid.publicKey ? "ok" : "fail",
      detail: vapid.publicKey ? "push_server_config 就绪。" : "未取得 VAPID 公钥。",
    });
  } catch (err) {
    steps.push({
      key: "vapid",
      label: "Web Push 密钥",
      status: "fail",
      detail: `自举失败：${err instanceof Error ? err.message : String(err)}`,
      hint: "检查 push_server_config 表是否存在（docs/Push-Supabase 建表脚本）。",
    });
  }

  // ── ⑦ 真发一条广播：服务端 → 壳长连接 ──
  if (probe) {
    const sent = await broadcastShellNotify(account.id, {
      title: "链路自检",
      body: "自检广播：看到这条说明服务端→壳长连接是通的。",
      url: "/",
    });
    steps.push({
      key: "broadcast",
      label: "服务端 → 壳长连接广播",
      status: sent ? "ok" : "fail",
      detail: sent ? "已向 shellpush:<账号id> 频发送出一条广播。" : "广播请求失败。",
      hint: sent
        ? "若此刻没收到系统通知，问题在壳侧：长连接是否活着、系统通知权限是否给了。"
        : "检查 Supabase Realtime 是否可用（项目是否被暂停、Realtime 是否被关）。",
    });
  }

  const failed = steps.filter(step => step.status === "fail");
  return NextResponse.json({
    ok: failed.length === 0,
    steps,
    summary: failed.length === 0
      ? "各段均通过。若仍收不到消息，问题在客户端触发或系统通知权限。"
      : `有 ${failed.length} 段未通过：${failed.map(step => step.label).join("、")}。`,
  });
}

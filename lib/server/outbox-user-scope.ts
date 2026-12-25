import { encodeSupabaseFilter } from "./supabase-rest";

const SELF_HOSTED_OWNER_ID = "owner";

/**
 * 单机自部署站点有两个只属于同一主人的逻辑身份：
 * - local_user：站点自己的推送任务与回传箱；
 * - owner：个人 Supabase 的 push-generate 任务与回传箱。
 *
 * 广播投递早已按“项目唯一主人”绕过 user_id 过滤，回传箱读取也必须保持同一口径，
 * 否则个人 Supabase 生成的消息会“通知能弹、聊天拉不到”。多用户/共享模式仍严格
 * 按当前账号隔离，绝不能读取其他账号的回传。
 */
export function getOutboxUserScope(accountId: string): string[] {
  const ids = process.env.NEXT_PUBLIC_SELF_HOSTED_MODE === "true"
    ? [accountId, SELF_HOSTED_OWNER_ID]
    : [accountId];
  return Array.from(new Set(ids.map(id => id.trim()).filter(Boolean)));
}

/** Supabase PostgREST 的 in.(...) 过滤器；值统一加双引号，避免特殊字符破坏语法。 */
export function encodeOutboxUserScope(ids: string[]): string {
  return ids.map(id => encodeSupabaseFilter(`"${id.replace(/"/g, "")}"`)).join(",");
}

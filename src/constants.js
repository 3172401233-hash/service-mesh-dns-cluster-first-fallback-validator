/**
 * 状态机共享常量。所有值都是纯字符串，便于直接写入 JSON 缓存文件。
 */

/** 答案来源：本地集群（cluster-first 的主答案）。 */
export const SOURCE_LOCAL = 'local';
/** 答案来源：远端集群（回退答案，永远带有有限 TTL，不能永久顶替本地答案）。 */
export const SOURCE_REMOTE = 'remote';
/** 答案来源：无可用端点时写入的负缓存（错误缓存）。 */
export const SOURCE_ERROR = 'error';

/** 回退策略：本地集群服务不存在或全部不健康时，允许跨集群回退。 */
export const POLICY_AUTOMATIC = 'automatic';
/** 回退策略：只做 cluster-first 解析，永不跨集群，本地不可用即返回错误。 */
export const POLICY_NEVER = 'never';

/** 本地服务完全无法使用的原因：服务在本地集群不存在。 */
export const LOCAL_ABSENT = 'local_service_absent';
/** 本地服务完全无法使用的原因：服务存在但所有端点都不健康。 */
export const LOCAL_ALL_UNHEALTHY = 'local_all_unhealthy';

/** 默认正向答案 TTL（秒）。 */
export const DEFAULT_TTL_SECONDS = 30;
/** 默认负缓存（错误缓存）TTL（秒），负缓存通常更短。 */
export const DEFAULT_NEGATIVE_TTL_SECONDS = 5;

/** 内存中恢复动作流水的最大保留条数，防止长时间运行后无限增长。 */
export const ACTION_HISTORY_LIMIT = 1000;

/** 集群事件类型。 */
export const EVENT_TYPES = Object.freeze({
  ENDPOINT_HEALTHY: 'endpoint_healthy',
  ENDPOINT_UNHEALTHY: 'endpoint_unhealthy',
  ENDPOINT_ADDED: 'endpoint_added',
  ENDPOINT_REMOVED: 'endpoint_removed',
  SERVICE_ADDED: 'service_added',
  SERVICE_REMOVED: 'service_removed',
});

/** 状态机产出的恢复/切换动作类型。 */
export const ACTION_TYPES = Object.freeze({
  INVALIDATE_FALLBACK: 'invalidate_fallback_cache',
  INVALIDATE_ERROR: 'invalidate_error_cache',
  INVALIDATE_LOCAL: 'invalidate_local_cache',
  SWITCH_BACK_LOCAL: 'switch_back_to_local',
  REMOTE_FAILOVER: 'remote_failover',
  NEGATIVE_CACHE: 'negative_cache',
});

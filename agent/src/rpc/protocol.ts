/**
 * NDJSON 协议帧定义与 type guard。
 *
 * 帧格式：
 * - 握手：{"type":"ready"}
 * - 请求：{"id":1,"method":"tool.run","params":{...}}
 * - 成功：{"id":1,"result":{...}}
 * - 失败：{"id":1,"error":{"type":"...","message":"..."}}
 */

export interface ReadyFrame {
  readonly type: "ready";
}

export interface RpcSuccessResponse<T = unknown> {
  readonly id: number;
  readonly result: T;
}

export interface RpcErrorBody {
  readonly type: string;
  readonly message: string;
}

export interface RpcErrorResponse {
  readonly id: number;
  readonly error: RpcErrorBody;
}

export type RpcResponse<T = unknown> = RpcSuccessResponse<T> | RpcErrorResponse;

/**
 * 判断一个已解析的 JSON 值是否为 ready 帧。
 *
 * Args:
 *   value: JSON.parse 后的任意值。
 *
 * Returns:
 *   boolean: 是否为 {"type":"ready"}。
 */
export function isReadyFrame(value: unknown): value is ReadyFrame {
  return isRecord(value) && value.type === "ready";
}

/**
 * 判断一个已解析的 JSON 值是否为合法 RPC 响应。
 *
 * Args:
 *   value: JSON.parse 后的任意值。
 *
 * Returns:
 *   boolean: 是否同时具备数字 id 与 result/error 之一。
 */
export function isRpcResponse(value: unknown): value is RpcResponse {
  if (!isRecord(value) || typeof value.id !== "number") {
    return false;
  }
  if ("result" in value) {
    return true;
  }
  if (!("error" in value) || !isRecord(value.error)) {
    return false;
  }
  return (
    typeof value.error.type === "string" &&
    typeof value.error.message === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

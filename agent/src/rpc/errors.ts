/**
 * RPC 调用错误。
 *
 * type 是稳定判别字段：Python 侧的业务错误（如 UnknownTool、TypeError）
 * 与 TS 侧的基础设施错误（Timeout、WorkerExited）共用这一结构。
 */
export class RpcError extends Error {
  readonly type: string;
  readonly rpcId: number | undefined;

  /**
   * @param type 错误类型，供调用方按类型分流。
   * @param message 可读错误信息。
   * @param rpcId 关联的请求 id（若可定位）。
   */
  constructor(type: string, message: string, rpcId?: number) {
    super(message);
    this.name = "RpcError";
    this.type = type;
    this.rpcId = rpcId;
  }
}

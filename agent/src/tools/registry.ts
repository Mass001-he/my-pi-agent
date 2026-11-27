import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type Static } from 'typebox';
import type { RpcClient } from '../rpc/client.js';

/** echo 工具的参数 schema：与 Python 侧 tools/registry.py 保持一致。 */
const ECHO_PARAMETERS = Type.Object(
	{
		text: Type.String({ description: '要回显的文本' }),
	},
	{ additionalProperties: false },
);

type EchoParameters = Static<typeof ECHO_PARAMETERS>;

/** Python worker 对 tool.run 的成功响应结构（与 worker.py 对齐）。 */
interface ToolRunResult {
	content: Array<{ type: 'text'; text: string }>;
}

/**
 * 创建 pi Agent 使用的工具列表。
 *
 * 每个工具的 execute 都是 RPC 代理：把调用转给 Python worker 执行，
 * 再把结果原样返回给 Agent。业务逻辑全部留在 Python 侧。
 *
 * Args:
 *   rpc: 已启动的 Python worker 客户端。
 *
 * Returns:
 *   AgentTool<any>[]: 可直接传给 Agent 的工具数组。
 */
export function createTools(rpc: RpcClient): AgentTool<any>[] {
	const echo: AgentTool<typeof ECHO_PARAMETERS> = {
		name: 'echo',
		label: 'Echo',
		description: '回显输入的文本，用于验证 LLM → 工具 → LLM 的完整链路。',
		parameters: ECHO_PARAMETERS,
		async execute(
			_toolCallId: string,
			params: EchoParameters,
			signal?: AbortSignal,
		) {
			// signal 目前仅透传给 rpc.call 占位；真实中断链路在 Step 4 接入。
			const result = await rpc.call<ToolRunResult>(
				'tool.run',
				{ name: 'echo', arguments: params },
				{ signal },
			);
			return { content: result.content, details: {} };
		},
	};

	return [echo];
}

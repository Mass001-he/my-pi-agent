import { createInterface, type Interface } from 'node:readline';
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
} from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
	createModel,
	createStreamFn,
	loadProjectEnv,
	resolveLlmConfig,
} from './llm.js';
import { RpcClient } from './rpc/client.js';
import { createTools } from './tools/registry.js';

const SYSTEM_PROMPT =
	'你是一个简洁的助手。需要外部能力时调用提供的工具，并用中文如实转述工具返回的内容。';

/**
 * Step 4 入口：REPL 多轮对话 + 输入队列，支持 -p 单次模式。
 */
async function main(): Promise<void> {
	loadProjectEnv();

	const llm = resolveLlmConfig();
	const model = createModel(llm);
	console.log(
		`[llm] provider=${llm.provider} model=${llm.modelId} api=${llm.api} baseUrl=${llm.baseUrl} key=${maskKey(llm.apiKey)}`,
	);

	// 先解析参数，避免非法参数也去启动 Python 子进程。
	const singlePrompt = readSinglePrompt(process.argv.slice(2));

	const rpc = new RpcClient();
	await rpc.start();
	console.log('✅ Python worker ready');

	const agent = new Agent({
		initialState: {
			systemPrompt: SYSTEM_PROMPT,
			model,
			tools: createTools(rpc),
		},
		// 0.85 起 Agent 必须显式提供 streamFn（不再内置 provider 目录）。
		streamFn: createStreamFn(llm),
		// 自定义 provider 不一定有约定俗成的 key 环境变量，这里显式注入本次配置。
		getApiKey: () => llm.apiKey,
	});

	agent.subscribe(printAgentEvent);

	// REPL 模式下由 runRepl 创建；单次模式下保持 null。
	let rl: Interface | null = null;
	let shutdownPromise: Promise<void> | null = null;

	/**
	 * 优雅关闭：只执行一次，关闭 readline、中断 Agent、停止 Python worker。
	 *
	 * Args:
	 *   code: 进程退出码。
	 *
	 * Returns:
	 *   Promise<void>: 关闭完成后 resolve。
	 */
	const shutdown = (code = 0): Promise<void> => {
		if (!shutdownPromise) {
			shutdownPromise = (async () => {
				rl?.close();
				agent.abort();
				await rpc.stop();
				process.exitCode = code;
			})();
		}
		return shutdownPromise;
	};

	const onSigint = (): void => {
		console.log('\n[agent] 收到 SIGINT，正在关闭...');
		void shutdown(130);
	};
	process.on('SIGINT', onSigint);

	try {
		if (singlePrompt !== undefined) {
			await agent.prompt(singlePrompt);
			printFinalReply(agent);
			return;
		}

		rl = createInterface({
			input: process.stdin,
			output: process.stdout,
			prompt: 'Agent > ',
		});
		await runRepl(agent, rl, shutdown);
	} finally {
		process.off('SIGINT', onSigint);
		await shutdown();
	}
}

/**
 * 运行交互式 REPL，串行消费输入队列。
 *
 * Args:
 *   agent: 已就绪的 Agent 实例。
 *   rl: 绑定 stdin/stdout 的 readline 接口。
 *   shutdown: 优雅关闭回调；REPL 内的 Ctrl-C 直接复用。
 *
 * Returns:
 *   Promise<void>: readline 关闭（exit/quit/EOF）且队列处理完后 resolve。
 */
async function runRepl(
	agent: Agent,
	rl: Interface,
	shutdown: (code?: number) => Promise<void>,
): Promise<void> {
	const queue: string[] = [];
	let running = false;
	let closed = false;
	let exiting = false;

	let settleFinished: () => void = () => {};
	const finished = new Promise<void>((resolve) => {
		settleFinished = resolve;
	});
	let finishedSettled = false;
	const finish = (): void => {
		if (finishedSettled) {
			return;
		}
		finishedSettled = true;
		settleFinished();
	};

	/**
	 * 按 FIFO 串行执行队列：Agent 正在执行时新输入只入队，避免并发 prompt。
	 */
	const drainQueue = async (): Promise<void> => {
		if (running) {
			return;
		}

		running = true;
		try {
			// exiting 后不再消费新输入；EOF 关闭时仍把已排队输入处理完。
			while (!exiting && queue.length > 0) {
				const input = queue.shift();
				if (input === undefined) {
					break;
				}
				try {
					await agent.prompt(input);
				} catch (error) {
					console.error(
						`[agent] 处理输入失败: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		} finally {
			running = false;
			if (closed) {
				finish();
			} else {
				rl.prompt();
			}
		}
	};

	rl.on('close', () => {
		closed = true;
		if (running) {
			// 等当前这一轮结束、drainQueue 的 finally 收尾。
			return;
		}
		if (queue.length > 0) {
			void drainQueue();
			return;
		}
		finish();
	});

	// 注册了 rl 的 SIGINT 监听后，Ctrl-C 不会再冒泡到 process；
	// 这里直接复用统一的 shutdown，确保停止消费队列并结束 Python 子进程。
	rl.on('SIGINT', () => {
		exiting = true;
		console.log('\n[agent] 收到 SIGINT，正在关闭...');
		void shutdown(130);
	});

	rl.on('line', (line: string) => {
		const input = line.trim();
		if (!input) {
			// 空行只需要重新显示提示符；Agent 执行期间不打断当前输出。
			if (!running) {
				rl.prompt();
			}
			return;
		}

		if (input === 'exit' || input === 'quit') {
			exiting = true;
			rl.close();
			return;
		}

		queue.push(input);
		void drainQueue();
	});

	rl.prompt();
	await finished;
}

/**
 * 解析单次模式参数：npm run dev -- -p "prompt"。
 *
 * Args:
 *   args: process.argv.slice(2)。
 *
 * Returns:
 *   string | undefined: prompt 内容；未传 -p 时返回 undefined。
 *
 * Raises:
 *   Error: 传了 -p 但没有提供有效内容。
 */
function readSinglePrompt(args: readonly string[]): string | undefined {
	const index = args.indexOf('-p');
	if (index === -1) {
		return undefined;
	}

	const value = args[index + 1];
	if (!value || !value.trim()) {
		throw new Error(
			'单次模式需要 prompt，用法：npm run dev -- -p "你的问题"',
		);
	}
	return value;
}

/**
 * 打印最后一次 LLM 回复（仅单次模式使用；REPL 由事件监听实时打印）。
 *
 * Args:
 *   agent: 已就绪的 Agent 实例。
 */
function printFinalReply(agent: Agent): void {
	const lastAssistant = findLastAssistant(agent.state.messages);
	const reply = lastAssistant ? textOfContent(lastAssistant.content) : '';
	console.log(`\n[llm] 最终回复:\n${reply || '(空回复)'}`);

	if (lastAssistant?.stopReason === 'error') {
		console.error(
			`[llm] 调用失败: ${lastAssistant.errorMessage ?? '未知错误'}`,
		);
	}
}

/**
 * 订阅并打印 Agent 生命周期事件，便于观察循环过程。
 *
 * Args:
 *   event: pi-agent-core 发出的 AgentEvent。
 */
function printAgentEvent(event: AgentEvent): void {
	switch (event.type) {
		case 'agent_start':
			console.log('\n[agent] 开始');
			return;
		case 'message_end': {
			printMessage(event.message);
			return;
		}
		case 'tool_execution_start':
			console.log(
				`[tool] 调用 ${event.toolName} args=${JSON.stringify(event.args)}`,
			);
			return;
		case 'tool_execution_end':
			console.log(
				`[tool] 结果 ${event.toolName} isError=${event.isError}: ${textOfContent(event.result.content)}`,
			);
			return;
		case 'agent_end':
			console.log(`[agent] 结束（共 ${event.messages.length} 条消息）\n`);
			return;
		default:
			// 其余事件（turn/message_start/message_update 等）不打印，避免输出噪声。
			return;
	}
}

/**
 * 打印一条已完成的消息。
 *
 * toolResult 消息由 tool_execution_end 负责展示，这里跳过以避免重复。
 *
 * Args:
 *   message: Agent 消息。
 */
function printMessage(message: AgentMessage): void {
	if (message.role === 'user') {
		console.log(`[user] ${textOfContent(message.content)}`);
		return;
	}

	if (message.role === 'assistant') {
		console.log(`[llm] assistant（stopReason=${message.stopReason}）`);
		const text = textOfContent(message.content);
		if (text) {
			console.log(text);
		}
		for (const call of toolCallsOf(message.content)) {
			console.log(
				`[llm] tool_use ${call.name} ${JSON.stringify(call.arguments)}`,
			);
		}
		return;
	}
}

/**
 * 从消息列表中取出最后一条 assistant 消息。
 *
 * Args:
 *   messages: Agent 当前 transcript。
 *
 * Returns:
 *   AssistantMessage | undefined: 最后一条 assistant 消息。
 */
function findLastAssistant(
	messages: readonly AgentMessage[],
): AssistantMessage | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.role === 'assistant') {
			return message;
		}
	}
	return undefined;
}

/**
 * 提取消息 content 中的纯文本。
 *
 * Args:
 *   content: string 或 content block 数组。
 *
 * Returns:
 *   string: 拼接后的文本（已去掉首尾空白）。
 */
function textOfContent(content: unknown): string {
	if (typeof content === 'string') {
		return content.trim();
	}
	if (!Array.isArray(content)) {
		return '';
	}

	const parts: string[] = [];
	for (const block of content) {
		if (
			isRecord(block) &&
			block.type === 'text' &&
			typeof block.text === 'string'
		) {
			parts.push(block.text);
		}
	}
	return parts.join('').trim();
}

/**
 * 提取消息 content 中的工具调用。
 *
 * Args:
 *   content: content block 数组。
 *
 * Returns:
 *   Array<{ name: string; arguments: unknown }>: 工具名与原始参数。
 */
function toolCallsOf(
	content: unknown,
): Array<{ name: string; arguments: unknown }> {
	if (!Array.isArray(content)) {
		return [];
	}

	return content
		.filter(
			(block): block is Record<string, unknown> =>
				isRecord(block) && block.type === 'toolCall',
		)
		.map((block) => ({
			name: String(block.name),
			arguments: block.arguments,
		}));
}

/**
 * 判断值是否为普通对象，用于安全读取 content block。
 *
 * Args:
 *   value: 任意值。
 *
 * Returns:
 *   boolean: 是否为非 null 的对象。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

/**
 * 脱敏 API key，只保留少量首尾字符用于确认配置来源。
 *
 * Args:
 *   key: 原始 API key。
 *
 * Returns:
 *   string: 脱敏后的字符串。
 */
function maskKey(key: string): string {
	if (key.length <= 10) {
		return '***';
	}
	return `${key.slice(0, 5)}...${key.slice(-4)}`;
}

main().catch((error: unknown) => {
	console.error(
		`[agent] 启动失败: ${error instanceof Error ? error.message : String(error)}`,
	);
	process.exitCode = 1;
});

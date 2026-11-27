import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolveWorkerConfig, type WorkerConfig } from '../config.js';
import { RpcError } from './errors.js';
import { LineSplitter } from './framing.js';
import {
	isReadyFrame,
	isRpcResponse,
	type RpcErrorResponse,
	type RpcResponse,
	type RpcSuccessResponse,
} from './protocol.js';

export type RpcClientOptions = Partial<WorkerConfig>;

export interface CallOptions {
	/** 单次调用超时，默认取配置中的 rpcTimeoutMs（30s）。 */
	timeoutMs?: number;
	/**
	 * 上游取消信号（来自 pi 的 AbortSignal）。
	 *
	 * Step 3 仅占位：真实的中断/取消链路在 Step 4 接入，
	 * 当前版本即使收到 abort 也不会提前结束本次 RPC。
	 */
	signal?: AbortSignal;
}

interface PendingCall {
	readonly id: number;
	readonly method: string;
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer: NodeJS.Timeout;
}

interface ExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
}

/** 等待 ready 握手的结果类型。 */
type ReadyControl = {
	succeed: () => void;
	fail: (error: Error) => void;
};

/**
 * TS 侧的 Python worker 客户端。
 *
 * 负责子进程生命周期、NDJSON 帧解析、按 id 配对请求与响应，
 * 以及超时/退出时的 pending 清理。
 */
export class RpcClient {
	private readonly config: WorkerConfig;
	private child: ChildProcessWithoutNullStreams | null = null;
	private exitPromise: Promise<ExitInfo> | null = null;
	private readyPromise: Promise<void> | null = null;
	private nextId = 1;
	private readonly pending = new Map<number, PendingCall>();

	constructor(options: RpcClientOptions = {}) {
		this.config = resolveWorkerConfig(options);
	}

	/**
	 * 启动 worker 并等待 ready 帧。
	 *
	 * Returns:
	 *   Promise<void>: 收到 {"type":"ready"} 后 resolve。
	 *
	 * Raises:
	 *   Error: 进程启动失败、提前退出或握手超时。
	 */
	start(): Promise<void> {
		if (this.readyPromise) {
			return this.readyPromise;
		}

		const child = spawn(
			this.config.pythonBin,
			['-u', this.config.workerScript],
			{
				cwd: this.config.cwd,
				stdio: ['pipe', 'pipe', 'pipe'],
				windowsHide: true,
				env: {
					...process.env,
					PYTHONUNBUFFERED: '1',
					PYTHONIOENCODING: 'utf-8',
				},
			},
		);
		this.child = child;

		const ready = this.createReadyControl();
		this.readyPromise = ready.promise;

		// 退出/启动失败只结算一次；stop() 依赖这个 Promise 判断是否需要强杀。
		this.exitPromise = new Promise<ExitInfo>((resolve) => {
			let settled = false;
			const finish = (info: ExitInfo): void => {
				if (settled) {
					return;
				}
				settled = true;
				resolve(info);
			};

			child.once('exit', (code, signal) => {
				console.error(
					`[worker] 进程已退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`,
				);
				const error = new RpcError(
					'WorkerExited',
					`worker 已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
				);
				ready.fail(error);
				this.rejectAllPending(error);
				finish({ code, signal });
			});

			child.once('error', (error) => {
				console.error(`[worker] 启动或运行失败: ${error.message}`);
				const rpcError = new RpcError(
					'WorkerUnavailable',
					error.message,
				);
				ready.fail(rpcError);
				this.rejectAllPending(rpcError);
				finish({ code: null, signal: null });
			});
		});

		// stderr 原样透传，保证 Python 日志不会混入 stdout 协议通道。
		child.stderr.pipe(process.stderr);

		// worker 退出后继续写 stdin 会触发 EPIPE，这里兜底避免进程崩溃。
		child.stdin.on('error', (error) => {
			console.error(`[worker] stdin 写入失败: ${error.message}`);
		});

		this.attachStdoutHandler(child, ready);

		return this.readyPromise;
	}

	/**
	 * 发送一次 RPC 调用并等待响应。
	 *
	 * Args:
	 *   method: 方法名，当前为 "tool.run"。
	 *   params: 请求参数，会原样序列化到一行 JSON。
	 *   options: 单次调用选项，可覆盖超时时间。
	 *
	 * Returns:
	 *   Promise<T>: 成功响应中的 result。
	 *
	 * Raises:
	 *   RpcError: 超时、worker 不可用，或 Python 返回 error 响应。
	 */
	call<T = unknown>(
		method: string,
		params: unknown,
		options: CallOptions = {},
	): Promise<T> {
		const child = this.child;
		if (
			!child ||
			child.stdin.destroyed ||
			child.exitCode !== null ||
			child.signalCode !== null
		) {
			return Promise.reject(
				new RpcError('WorkerUnavailable', 'worker 未启动或已退出'),
			);
		}

		const id = this.nextId++;
		const timeoutMs = options.timeoutMs ?? this.config.rpcTimeoutMs;
		const line = `${JSON.stringify({ id, method, params })}\n`;

		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(
					new RpcError(
						'Timeout',
						`RPC ${method} 超时（${timeoutMs}ms）`,
						id,
					),
				);
			}, timeoutMs);

			this.pending.set(id, {
				id,
				method,
				resolve: (value: unknown) => {
					resolve(value as T);
				},
				reject,
				timer,
			});

			try {
				child.stdin.write(line);
			} catch (error) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		});
	}

	/**
	 * 优雅关闭 worker：关闭 stdin 触发 Python EOF 退出，超时后强制终止。
	 *
	 * Args:
	 *   graceMs: 等待进程自行退出的宽限时间。
	 */
	async stop(graceMs = 3_000): Promise<void> {
		const child = this.child;
		const exitPromise = this.exitPromise;
		if (!child || !exitPromise) {
			return;
		}

		if (child.exitCode !== null || child.signalCode !== null) {
			this.child = null;
			return;
		}

		child.stdin.end();

		const exited = await new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				resolve(false);
			}, graceMs);

			void exitPromise.then(() => {
				clearTimeout(timer);
				resolve(true);
			});
		});

		if (!exited) {
			console.error(`[worker] ${graceMs}ms 内未退出，强制终止`);
			child.kill();
			await exitPromise;
		}

		this.child = null;
	}

	/**
	 * 创建 ready 控制器：超时与重复结算都在这里统一处理。
	 *
	 * Returns:
	 *   ReadyControl & { promise: Promise<void> }: 控制句柄与对外 Promise。
	 */
	private createReadyControl(): ReadyControl & { promise: Promise<void> } {
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		let resolveReady: () => void = () => {};
		let rejectReady: (error: Error) => void = () => {};

		const promise = new Promise<void>((resolve, reject) => {
			resolveReady = resolve;
			rejectReady = reject;
		});

		const succeed = (): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer) {
				clearTimeout(timer);
			}
			resolveReady();
		};

		const fail = (error: Error): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer) {
				clearTimeout(timer);
			}
			rejectReady(error);
		};

		timer = setTimeout(() => {
			fail(
				new RpcError(
					'ReadyTimeout',
					`等待 worker ready 超时（${this.config.readyTimeoutMs}ms）`,
				),
			);
		}, this.config.readyTimeoutMs);

		return { promise, succeed, fail };
	}

	/**
	 * 持续消费 worker stdout：ready 帧用于握手，其余按 id 配对 pending。
	 *
	 * Args:
	 *   child: 已启动的子进程。
	 *   ready: ready 控制器。
	 */
	private attachStdoutHandler(
		child: ChildProcessWithoutNullStreams,
		ready: ReadyControl,
	): void {
		const splitter = new LineSplitter();

		child.stdout.on('data', (chunk: Buffer) => {
			let lines: string[];
			try {
				lines = splitter.push(chunk);
			} catch (error) {
				const parseError =
					error instanceof Error ? error : new Error(String(error));
				ready.fail(parseError);
				this.rejectAllPending(
					new RpcError('ProtocolError', parseError.message),
				);
				child.kill();
				return;
			}

			for (const line of lines) {
				let frame: unknown;
				try {
					frame = JSON.parse(line);
				} catch {
					console.error(`[worker] 忽略非法 JSON 帧: ${line}`);
					continue;
				}

				if (isReadyFrame(frame)) {
					ready.succeed();
					continue;
				}

				if (isRpcResponse(frame)) {
					this.settlePending(frame);
					continue;
				}

				console.error(`[worker] 忽略未知帧: ${line}`);
			}
		});
	}

	/**
	 * 按 id 结算 pending：result 走 resolve，error 走 reject。
	 *
	 * Args:
	 *   response: 已通过 type guard 校验的响应帧。
	 */
	private settlePending(response: RpcResponse): void {
		const call = this.pending.get(response.id);
		if (!call) {
			console.error(`[worker] 收到未知 id 的响应: ${response.id}`);
			return;
		}

		this.pending.delete(response.id);
		clearTimeout(call.timer);

		if ('error' in response) {
			const { error } = response as RpcErrorResponse;
			call.reject(new RpcError(error.type, error.message, response.id));
			return;
		}

		call.resolve((response as RpcSuccessResponse).result);
	}

	/**
	 * worker 退出/协议破坏时拒绝所有未完成调用，避免永久挂起。
	 *
	 * Args:
	 *   cause: 作为拒绝原因的根错误。
	 */
	private rejectAllPending(cause: RpcError): void {
		for (const call of this.pending.values()) {
			clearTimeout(call.timer);
			call.reject(
				new RpcError(
					cause.type,
					`${cause.message}（RPC ${call.method} #${call.id}）`,
					call.id,
				),
			);
		}
		this.pending.clear();
	}
}

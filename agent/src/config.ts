import path from "node:path";
import { fileURLToPath } from "node:url";

/** 仓库根目录：agent/src/config.ts 向上两级。 */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export interface WorkerConfig {
  /** Python 解释器命令，可通过 PYTHON_BIN 覆盖（python / python3 / 虚拟环境绝对路径）。 */
  pythonBin: string;
  /** tools/worker.py 的绝对路径。 */
  workerScript: string;
  /** 子进程工作目录，固定为仓库根目录。 */
  cwd: string;
  /** 等待 ready 帧的超时时间。 */
  readyTimeoutMs: number;
  /** 单次 RPC 调用的默认超时时间。 */
  rpcTimeoutMs: number;
}

/**
 * 解析 worker 启动配置。
 *
 * Args:
 *   overrides: 显式覆盖项，优先级高于环境变量，便于测试注入。
 *
 * Returns:
 *   WorkerConfig: 归一化后的配置。
 */
export function resolveWorkerConfig(
  overrides: Partial<WorkerConfig> = {},
): WorkerConfig {
  const pythonBin =
    overrides.pythonBin ??
    process.env.PYTHON_BIN ??
    (process.platform === "win32" ? "python" : "python3");

  return {
    pythonBin,
    workerScript:
      overrides.workerScript ?? path.join(REPO_ROOT, "tools", "worker.py"),
    cwd: overrides.cwd ?? REPO_ROOT,
    readyTimeoutMs:
      overrides.readyTimeoutMs ??
      parsePositiveInt(process.env.WORKER_READY_TIMEOUT_MS, DEFAULT_READY_TIMEOUT_MS),
    rpcTimeoutMs:
      overrides.rpcTimeoutMs ??
      parsePositiveInt(process.env.RPC_TIMEOUT_MS, DEFAULT_RPC_TIMEOUT_MS),
  };
}

/**
 * 解析正整数环境变量，非法值回退到默认值。
 *
 * Args:
 *   raw: 原始环境变量字符串。
 *   fallback: 兜底值。
 *
 * Returns:
 *   number: 解析结果。
 */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? String(fallback), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

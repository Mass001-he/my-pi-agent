"""Python tool worker。

职责：
1. 启动后向协议通道写一行 ``{"type":"ready"}``，完成握手；
2. 从 stdin 逐行读取 JSON 请求，分发 ``tool.run`` 并写回响应；
3. stdin EOF 时优雅退出。

协议通道是原始 stdout 的副本，只有本文件可以写；所有日志与 print 都被
重定向到 stderr，避免污染 newline-delimited JSON 通道。
"""

from __future__ import annotations

import json
import logging
import os
import sys
from pathlib import Path
from typing import Any, TextIO

# 允许以 `python tools/worker.py` 方式直接运行，同时支持 `tools.registry` 导入。
REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.registry import REGISTRY  # noqa: E402

logger = logging.getLogger("worker")


def _setup_channels() -> TextIO:
    """建立协议写通道，并把常规输出全部导向 stderr。

    Returns:
        TextIO: 仅用于写协议帧的 stdout 副本，按行缓冲。
    """
    # 先复制原始 stdout 的 fd，保留一个不经过 sys.stdout 的写句柄。
    protocol_out = os.fdopen(
        os.dup(sys.stdout.fileno()),
        "w",
        encoding="utf-8",
        newline="\n",
        buffering=1,
    )

    # 再把 fd 1 指向 stderr：这样即使第三方库直接写 os.write(1, ...)，
    # 也不会破坏协议通道。
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr

    # 统一 stdin/stderr 编码，避免 Windows 默认代码页影响 JSON 中的中文。
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")

    logging.basicConfig(
        stream=sys.stderr,
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    return protocol_out


def _write_frame(protocol_out: TextIO, frame: dict[str, object]) -> None:
    """向协议通道写入一行紧凑 JSON 并立即刷新。

    Args:
        protocol_out: 专用于协议输出的文件对象。
        frame: 待发送的帧。
    """
    protocol_out.write(
        json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n"
    )
    protocol_out.flush()


def _error_response(request_id: int, error_type: str, message: str) -> dict[str, object]:
    """构造错误响应。

    Args:
        request_id: 对应请求的 id。
        error_type: 稳定的错误类型，供 TS 侧分流。
        message: 可读错误信息。

    Returns:
        协议规定的错误响应对象。
    """
    return {
        "id": request_id,
        "error": {"type": error_type, "message": message},
    }


def _handle_request(request: dict[str, Any]) -> dict[str, object] | None:
    """处理单条请求。

    Args:
        request: 已解析的 JSON 对象。

    Returns:
        响应对象；若请求缺少合法 id 则返回 None（无法配对响应）。

    Raises:
        Exception: 不会向外抛出，handler 异常会被捕获并转成错误响应。
    """
    request_id = request.get("id")
    if not isinstance(request_id, int) or isinstance(request_id, bool):
        logger.warning("忽略缺少合法 id 的请求: %r", request)
        return None

    method = request.get("method")
    if method != "tool.run":
        return _error_response(request_id, "UnknownMethod", f"未知 method: {method}")

    params = request.get("params")
    if not isinstance(params, dict):
        return _error_response(request_id, "InvalidParams", "params 必须是对象")

    name = params.get("name")
    if not isinstance(name, str):
        return _error_response(request_id, "InvalidParams", "params.name 必须是字符串")

    tool = REGISTRY.get(name)
    if tool is None:
        return _error_response(request_id, "UnknownTool", f"未知工具: {name}")

    arguments = params.get("arguments", {})
    if not isinstance(arguments, dict):
        return _error_response(
            request_id, "InvalidParams", "params.arguments 必须是对象"
        )

    try:
        value = tool["handler"](**arguments)
    except Exception as exc:  # noqa: BLE001 - 工具异常必须转成协议错误，不能杀进程
        logger.warning("tool %s 执行失败: %s: %s", name, type(exc).__name__, exc)
        return _error_response(request_id, type(exc).__name__, str(exc))

    return {
        "id": request_id,
        "result": {"content": [{"type": "text", "text": str(value)}]},
    }


def main() -> int:
    """启动 worker，完成握手后进入请求循环。

    Returns:
        int: 进程退出码，正常 EOF 退出为 0。
    """
    protocol_out = _setup_channels()
    logger.info("worker starting pid=%s, tools=%s", os.getpid(), sorted(REGISTRY))

    _write_frame(protocol_out, {"type": "ready"})

    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue

            try:
                request = json.loads(line)
            except json.JSONDecodeError as exc:
                logger.warning("忽略非法 JSON 行: %s", exc)
                continue

            if not isinstance(request, dict):
                logger.warning("忽略非对象请求: %r", request)
                continue

            response = _handle_request(request)
            if response is not None:
                _write_frame(protocol_out, response)
    except KeyboardInterrupt:
        logger.info("worker interrupted by user")
    finally:
        protocol_out.flush()
        protocol_out.close()
        logger.info("worker exiting after stdin EOF")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

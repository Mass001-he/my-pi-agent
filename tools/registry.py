"""工具注册表。

每个工具注册为 ``name -> {handler, description, parameters}``：
- handler: 可调用对象，参数通过 ``handler(**arguments)`` 传入；
- description: 给 LLM 看的工具说明；
- parameters: 参数的 JSON Schema。
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, TypedDict


class ToolSpec(TypedDict):
    """单个工具的注册信息。"""

    handler: Callable[..., Any]
    description: str
    parameters: dict[str, Any]


REGISTRY: dict[str, ToolSpec] = {}


def register(
    name: str,
    *,
    description: str,
    parameters: dict[str, Any],
) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """把处理函数注册到全局 REGISTRY。

    Args:
        name: 工具名，必须全局唯一。
        description: 工具说明。
        parameters: 参数的 JSON Schema。

    Returns:
        装饰器，原样返回被装饰函数。

    Raises:
        ValueError: 同名工具被重复注册。
    """

    def decorator(handler: Callable[..., Any]) -> Callable[..., Any]:
        if name in REGISTRY:
            raise ValueError(f"工具重复注册: {name}")
        REGISTRY[name] = {
            "handler": handler,
            "description": description,
            "parameters": parameters,
        }
        return handler

    return decorator


@register(
    "echo",
    description="回显输入文本，用于验证 RPC 链路。",
    parameters={
        "type": "object",
        "properties": {
            "text": {"type": "string", "description": "要回显的文本"},
        },
        "required": ["text"],
        "additionalProperties": False,
    },
)
def echo(text: str) -> str:
    """回显文本。

    Args:
        text: 任意字符串。

    Returns:
        形如 ``echo: {text}`` 的字符串。
    """
    return f"echo: {text}"

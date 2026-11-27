在现有项目基础上，实现 TS ↔ Python 的双向 RPC 请求/响应链路。仍不接入 pi-agent-core 和 LLM。

【协议约定（必须严格遵守）】

- 一行一个 JSON 对象，newline-delimited
- 请求：{"id":<number>,"method":"tool.run","params":{"name":"<str>","arguments":<object>}}
- 成功响应：{"id":<number>,"result":{"content":[{"type":"text","text":"<str>"}]}}
- 错误响应：{"id":<number>,"error":{"type":"<str>","message":"<str>"}}

【Python 侧（tools/worker.py）】

1. 新增 tools/registry.py，注册工具函数到一个 dict：name -> {handler, description, parameters(JSON Schema dict)}
2. 先只实现一个工具：echo(text: str) -> str，返回 "echo: " + text
3. worker.py 收到 method=="tool.run" 时：
    - 按 params.name 从 registry 取 handler
    - 找不到 → 回 error 响应（type: "UnknownTool"）
    - handler 抛异常 → 捕获，回 error 响应（type 用异常类名，message 用 str(e)）
    - 正常 → 回成功响应
4. 所有响应写完必须 flush

【TS 侧（agent/src/rpc/client.ts）】

1. 维护 nextId 计数器和 pending: Map<number, {resolve, reject, timer}>
2. 新增 call(method, params, options?): Promise<any>
    - 分配 id，写一行 JSON 到子进程 stdin
    - 存 pending，启动超时定时器（默认 30s，可配置）
    - stdout 收到行 → 解析 → 按 id 找到 pending → 有 result 则 resolve，有 error 则 reject 一个带 type/message 的错误 → 清掉 pending 和 timer
    - 超时 → reject Timeout 错误，并清理 pending
3. 子进程 exit 时，把所有 pending 全部 reject，避免永久挂起

【index.ts 验证流程】

- ready 后，调用两次 rpc.call("tool.run", {name:"echo", arguments:{text:"hello"}})
  和 rpc.call("tool.run", {name:"echo", arguments:{text:"world"}})
- 用 Promise.all 并发发送，打印两个结果
- 再调用一次不存在的工具，打印收到的 error
- 全部完成后退出

【验收标准】
`npm run dev` 输出：

- echo hello → echo: hello
- echo world → echo: world
- 未知工具 → 打印 error（type 应为 UnknownTool）
- 进程正常退出

【不要做】

- 不要接入 pi、不要接入 LLM
- 不要加 readline
- 不要为 echo 之外的业务写任何工具

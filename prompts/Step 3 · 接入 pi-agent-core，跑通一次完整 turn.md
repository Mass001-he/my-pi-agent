在现有项目上接入 pi-agent-core，让 Agent 能通过 RPC 调用 Python 的 echo 工具，完成一次完整的“LLM → 工具 → LLM”循环。

【重要：先确认 pi 的 API】

- 去 npm 查询 pi-agent-core 的当前包名、最新版本、README 和类型定义
- 不要假设 API 签名，以你查到的实际类型定义为准
- 如果包名与我下面写的不一致，以 npm 上实际为准，并在代码注释里写明你用的版本

【TS 侧实现】

1. 新建 agent/src/tools/registry.ts：
    - 导出一个函数，接收 rpc 客户端，返回 AgentTool 数组
    - 当前只生成一个工具 echo：name "echo"，description 写清楚，parameters 用 TypeBox 定义 {text: string}
    - 其 execute 函数体只做一件事：rpc.call("tool.run", {name, arguments: params})，把返回的 result 直接返回
    - execute 要接收并透传 signal（AbortSignal），至少在 rpc.call 的 options 里占位，具体 abort 处理 Step 4 再做
2. 修改 index.ts：
    - 从环境变量读 LLM 的 API key 和 base_url（用 OpenAI 兼容接口即可），缺失时报错退出
    - 用 pi 提供的模型接入方式创建模型实例（按你查到的 API 写）
    - 创建 Agent，tools 传入 registry 生成的数组
    - 监听 Agent 的消息/工具事件并打印（方便观察循环过程）
    - 硬编码一句 prompt：请调用 echo 工具，参数 text 为 "hello from pi"，然后把工具返回的内容告诉我
    - await agent.prompt(...) 后打印最终回复，然后退出

【Python 侧】

- 不需要改动，echo 已经在 Step 2 实现

【验收标准】
`npm run dev` 能看到：

1. 打印 LLM 的第一次响应（包含 tool_use）
2. 打印 Python echo 的执行结果
3. 打印 LLM 的最终回复，且最终回复中提到了 "echo: hello from pi"
4. 进程正常退出

【不要做】

- 不要加 REPL
- 不要实现 cancel / 超时中断的 Python 侧逻辑（TS 侧超时保留即可）
- 不要新增 echo 以外的工具
- 不要写 README、不要写测试

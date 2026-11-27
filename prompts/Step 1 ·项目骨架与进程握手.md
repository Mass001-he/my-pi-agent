请帮我搭建一个最小项目骨架，目标是验证 TypeScript 进程能启动并管理一个 Python 子进程，完成握手。

【目录结构】
my-pi-agent/
├─ package.json # 根脚本：dev / build / test / contract:check
├─ tsconfig.json
├─ pyproject.toml # uv 管理
├─ .env.example
├─ agent/
│ ├─ src/
│ │ ├─ index.ts # 唯一入口：配置 → 启动 worker → 建 Agent → REPL
│ │ ├─ config.ts # env 解析与校验
│ │ ├─ agent/create-agent.ts # 封装 new Agent(...)，注册 afterToolCall / subscribe
│ │ ├─ rpc/
│ │ │ ├─ client.ts # RpcClient：spawn / 握手 / request / cancel / stop
│ │ │ ├─ framing.ts # StringDecoder 行切分，防粘包/半包/CRLF
│ │ │ ├─ protocol.ts # 帧类型 + type guard
│ │ │ └─ errors.ts # 错误码与错误类
│ │ ├─ tools/
│ │ │ ├─ contracts.ts # TypeBox 工具定义（name/description/parameters）
│ │ │ ├─ registry.ts # 注册表 + 启动时与 Python manifest 比对
│ │ │ └─ proxy.ts # createRpcTool：execute = RPC 代理
│ │ └─ ui/render.ts # 只写 stdout 的终端渲染
│ └─ test/ # vitest
├─ tools/
│ ├─ worker.py # 极薄的 main：fd 重定向 + 启动 server
│ ├─ rpc/
│ │ ├─ protocol.py # 帧模型 / 错误码
│ │ ├─ transport.py # 行读取线程 + asyncio.Queue + 串行写
│ │ ├─ server.py # 分发、任务表、取消、超时看门狗
│ │ ├─ context.py # ToolContext：cancel token / progress / logger
│ │ └─ errors.py
│ └─ handlers/
│ ├─ **init**.py # 显式注册，保证 name 唯一
│ └─ echo.py # 第一个打通链路的工具
└─ tests/ # pytest

【技术栈】

- Node.js >= 20，TypeScript，ESM 模块（package.json 里 "type": "module"）
- 用 tsx 或 ts-node/esm 跑 TS，不要引入复杂构建工具
- Python 3.10+，只用标准库

【实现要求】

1. tools/worker.py：
    - 入口在 if **name** == "**main**": 分支
    - 启动后立即向 stdout 写一行：{"type":"ready"} 并 flush
    - 然后进入 for line in sys.stdin 循环，暂时收到任何行都只回一个 {"error":"not_implemented"}，读到 EOF（stdin 关闭）时优雅退出
    - 关键：把 sys.stdout 换成 sys.stderr 之外的方案——所有日志/print 必须走 stderr，stdout 只用于写协议行。请用明确的写法保证这一点（例如保留原 stdout 句柄专用于写协议，其余 logging 配置到 stderr）

2. agent/src/rpc/client.ts：
    - 用 child_process.spawn 启动 python tools/worker.py（命令用环境变量或常量集中定义，方便我改 python/python3）
    - stdio: ["pipe","pipe","pipe"]
    - 监听 stdout，按行解析 JSON；收到 {"type":"ready"} 时 resolve 一个 ready Promise
    - 监听 stderr，原样转发到 console.error
    - 监听子进程 exit，打印退出码

3. agent/src/index.ts：
    - 唯一入口：new RpcClient() → await ready → 打印 "✅ Python worker ready" → 主动关闭（先给 stdin 写个 EOF 或 kill 子进程）→ 进程退出

【验收标准】
我执行 `cd agent && npm install && npm run dev` 后，终端应依次看到：

- ✅ Python worker ready
- Python 进程正常退出，无残留

【不要做】

- 不要接入 pi-agent-core
- 不要实现 RPC 请求/响应，只做 ready 握手
- 不要加 readline、不要加任何业务逻辑

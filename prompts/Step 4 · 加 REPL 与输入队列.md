把 index.ts 从“单次硬编码 prompt”改造为终端 REPL，支持多轮对话。

【实现要求】

1. 用 node:readline 创建接口，prompt 设为 "Agent > "，input 为 process.stdin，output 为 process.stdout
2. 主循环：显示提示符 → 接收一行 → 交给 Agent → 回到提示符
3. 输入队列：
    - 维护 queue: string[] 和 isRunning: boolean
    - rl.on("line") 里把非空输入 push 到 queue；若 !isRunning 则触发 drainQueue
    - drainQueue 串行 await agent.prompt(input)，队列清空后 isRunning=false 并重新 rl.prompt()
    - 这样 Agent 执行期间用户输入不会丢失，也不会并发调用 prompt
4. 特殊命令：
    - 输入 exit 或 quit → 关闭 readline、结束子进程、退出
    - 空行 → 直接重新 rl.prompt()
5. 同时支持单次模式：如果 process.argv 里存在 -p "<prompt>"，跳过 REPL，执行一次 agent.prompt 后退出（方便脚本化和测试）
6. Ctrl-C：捕获 SIGINT，优雅关闭 Python 子进程后退出，不要留孤儿进程

【验收标准】

1. `npm run dev` 进入交互，连续输入两句不同的话，Agent 都能正常回复，提示符正常回归
2. Agent 执行期间快速输入下一句，执行完后该句会被处理，不丢失
3. 输入 exit 正常退出，`ps` 里没有残留的 python worker.py
4. `npm run dev -- -p "请调用 echo 工具"` 能单次执行后退出

【不要做】

- 不要新增业务工具
- 不要实现 Python 侧的 cancel 协议（后续再做）
- 不要美化输出、不要加颜色库（保持依赖最小）

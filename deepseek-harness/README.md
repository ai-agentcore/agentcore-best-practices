# 在 AgentCore 上运行 DeepSeek Harness

这是一套可复用的 TypeScript Agent 运行代码。多个 Agent 可以使用同一份镜像或 ZIP 包，在 AgentCore 中分别配置模型、提示词、Skill 和 MCP。运行时通过 AgentCore SDK 加载配置，由 DeepSeek Harness（DSH）执行对话和工具调用。

## 代码目录

```text
deepseek-harness/
├── src/
│   ├── main.ts          # 启动服务，装配 SDK、运行时和身份解析
│   ├── lifecycle.ts     # 管理请求取消、同会话并发和停机
│   ├── agent-config.ts  # 加载 Agent 配置，切换生效版本
│   ├── endpoint/        # AG-UI 和 OpenAI 入口、身份校验、协议响应
│   ├── dsh-adapter/     # DSH 进程、事件转换、模型和工具插件
│   ├── session/         # 会话快照与恢复
│   └── context/         # MemoryStore 记忆读写
├── profile.patch.yml    # DSH 插件装配
├── Dockerfile           # 构建部署镜像
├── scripts/             # 从镜像生成 ZIP 代码包
└── tests/               # 自动化测试和测试用 Skill
    └── e2e/verify.mjs   # 已部署 Endpoint 的端到端验收脚本
```

## 目前支持的能力

| 能力 | 使用效果 |
| --- | --- |
| 模型与 Agent 配置 | 从 Workspace 加载模型连接、提示词和 Skill。发布配置后，同会话的下一轮使用新版本。 |
| 协议与流式输出 | 支持 AG-UI 和 OpenAI Chat Completions。推理和正文分别流式返回，输出截断时保留已生成的正文，并返回结束原因和可用的 token 用量。 |
| 身份与工具权限 | 支持固定 API Key 和用户 JWT 入口。会话按调用者隔离，MCP 可按 Agent、工具名和用户授权。 |
| 会话持久化 | 成功完成的一轮写入 NAS。实例替换后，同一用户可用原会话 ID 继续对话。 |
| 跨会话记忆 | 已接入 MemoryStore 的写入和召回，记忆按用户和 Agent 隔离。部署后按「验证跨会话记忆」一节的两步脚本自行复现写入与独立会话召回。 |

## 在 AgentCore 中部署和使用

1. **构建部署包。** 从仓库根目录执行以下命令，生成一个可上传到 AgentCore 的 ZIP 文件。选择镜像部署时，将第一条 Docker 命令生成的镜像推送到 Workspace 可访问的镜像仓库，在控制台填写镜像地址即可。

   ```bash
   cd deepseek-harness
   docker build --platform linux/amd64 -t dsh-practice .
   bash scripts/package-code.sh dsh-practice /tmp/dsh-practice.zip
   ```

2. **创建 Agent。** 在目标 Workspace 准备一个支持工具调用的 OpenAI 兼容模型连接，创建自定义代码或镜像 Agent。代码包部署选择 Node.js 24，上传 ZIP，设置 `DSH_LISTEN_HOST=0.0.0.0`。两种部署的启动命令均为 `node dist/main.js`，端口为 `9000`，就绪检查路径为 `/readyz`（就绪返回什么、503 怎么排查见「就绪检查与 503 排查」一节）。

3. **配置模型和存储。** 设置 `AGENTCORE_MODEL_CONNECTION` 和 `AGENTCORE_MODEL_NAME`。为 Agent 开启 VPC，在专用 NAS 接入点下创建可读写的 `state` 子目录，将它挂到 `/mnt/agenticfs/dsh`。设置 `DSH_NAS_MOUNT=/mnt/agenticfs/dsh`、`DSH_BACKUP_ROOT=/mnt/agenticfs/dsh/checkpoints`，并授予资源角色所需的挂载、读写和资源访问权限。按需设置业务提示词 `DSH_INSTRUCTION`、版本化 Skill 列表 `AGENTCORE_SKILLS` 和工具授权 `DSH_AGENT_TOOLS`。

4. **发布并开放 Endpoint。** 首次试用可选择仅供一个业务身份使用的固定 API Key 入口，设置 `DSH_IDENTITY_MODE=single` 和稳定的 `DSH_OWNER_ID`，由平台网关鉴权。多用户部署选择 USER 入口和 `wat` 模式，另配置 `AGENTCORE_WORKSPACE_ID`、`DSH_WAT_WORKLOAD_ARN`、`DSH_WAT_JWKS_URI` 和固定身份的 `DSH_OWNER_ID`。按需配置协议路由并发布 Agent，等就绪检查通过。

   | 协议类型 | 路由 |
   | --- | --- |
   | `agui` | `/ag-ui/agent` |
   | `openai-chat-completion` | `/openai/v1/chat/completions` |

5. **发送第一条消息。** 对于固定 API Key 入口，在终端环境中设置 `AGENTCORE_ENDPOINT` 为控制台给出的 Agent 基础地址（含完整 Agent 路径），并注入 `AGENTCORE_ENDPOINT_API_KEY`。下面的请求通过 OpenAI 入口流式返回正文。追问时沿用两个会话请求头中的同一 ID。

   ```bash
   curl --proto "=https" -fsS -N "${AGENTCORE_ENDPOINT%/}/openai/v1/chat/completions" \
     -H "x-api-key: $AGENTCORE_ENDPOINT_API_KEY" \
     -H 'Content-Type: application/json' \
     -H 'X-AgentCore-Session-ID: demo-1' \
     -H 'x-session-id: demo-1' \
     -d '{"model":"agentcore","stream":true,"messages":[{"role":"user","content":"用一句话介绍你自己。"}]}'
   ```

## 就绪检查与 503 排查

平台的就绪检查打的是 `/readyz`，由运行进程自己回答，不需要业务凭证：返回 200 和 `{"ready":true}`，表示已加载有效 Agent 配置、可以接业务请求；返回 503 和 `{"ready":false}`，表示进程还在但当前不满足就绪条件。同级的 `/healthz` 固定返回 200，只能说明进程活着，不能代替就绪判断。就绪条件见 `src/endpoint/server.ts` 的 `readiness`：服务不在停机流程中，并且运行时已用当前环境投影成功装配过一次 Agent 配置（`src/agent-config.ts` 里的 `ConfiguredHarness.ready`）。不就绪时业务请求的提示分两种：配置装配失败报 `Agent configuration is unavailable`，停机期间的新请求报 `Service is stopping`。

拿到 503 先分清是哪一类：

- 实例正在停机或替换。服务收到 `SIGTERM`/`SIGINT` 后先转为不就绪，再等在途请求结束，所以重新发布、缩容、实例替换期间的短暂 503 属预期；等新实例就绪后应自行恢复。
- 已就绪实例的运行中刷新失败。`ConfiguredHarness` 每 2 秒重读一次 Agent 环境投影，实例已经就绪后读到无法装配的输入，就会转为 503；改正后下一轮重读成功即回到 200，不需要重启。这种情况和下面的启动期失败，都要按顺序核对同样几项输入：
  - 环境投影本身是否可用：`AGENTCORE_ENV_PATH` 指向的文件缺失或为空时，加载直接失败。
  - 模型输入是否齐全合法：`AGENTCORE_MODEL_NAME` 必填，并且要能确定模型连接（`AGENTCORE_MODEL_CONNECTION`，或形如 `mc-xxx` 的 `AGENTCORE_MODEL_CONNECTION_ID`）；模型连接必须是 OpenAI 兼容的。
  - 结构化配置能否解析：`DSH_AGENT_TOOLS` 必须是合法 JSON，`skill` 为布尔值，`mcp` 为可选数组，每个 binding 的 `server` 唯一、`tools` 非空，`allowedOwners` 形如 `user-` 加 64 位十六进制；`AGENTCORE_SKILLS` 必须是数组，元素带合法 `name`。
  - 可选输入是否成对、取值合法：模板/规格的名称与版本要成对出现，`DSH_MAX_TOKENS`、`DSH_CONTEXT_SIZE`、`DSH_THINKING_LEVEL` 只接受有效取值。

启动期的配置错误不会给出 503。首次启动或重启时，同样的输入问题发生在 `startup` 阶段：SDK 先等运行时装配成功才开始监听（`src/endpoint/server.ts` 把 `runtime.prepare()` 作为 `startup` 传给 `AgentCoreServer`），`ConfiguredHarness.prepare` 遇到装配错误直接抛出，`src/main.ts` 随后退出，进程以非零码结束、端口始终没打开，就绪探针只会连接失败。这类问题要看实例启动日志里 `node dist/main.js` 的退出码和抛出的错误（例如 `DSH_AGENT_TOOLS` 不是合法 JSON 时的 `SyntaxError`）；SDK 里对应的事件是 `agentcore.server.lifecycle.startup.failed`，但本示例没有注入 logger，默认不会输出，需要自己接入日志才能看到。

日志方面，`dsh.config.applied` 带 `revision`，表示一次配置装配生效；已就绪的实例在刷新失败时还会出现 `dsh.config.refresh_failed`。这条警告不带具体原因，具体错误要回到上面几项输入逐项核对。改好配置不用重启，下一轮重读成功后 `/readyz` 会自动回到 200。

仓库测试覆盖了其中两种 200/503 行为，可以当作核对依据，但不是所有 503 的唯一原因：`tests/endpoint.test.mjs` 里服务启动后 `/readyz` 返回 200；`tests/agent-config.test.mjs` 里在实例运行中把 `DSH_AGENT_TOOLS` 发布成非法 JSON，等运行时重读后 `/readyz` 变成 503，改回合法配置又回到 200（启动期出现同样的错误会让进程退出而不返回 503，仓库测试没有覆盖这一情况）。平台网关或入口自己摘流时也可能给出 503，那种响应不一定来自本进程——如果连接不上，或者响应体不是 `{"ready":false}`，先确认进程是否真的在运行、有没有在启动阶段退出，再查网关是否摘流。就绪检查也不探测 MCP：`tests/agent-tools.test.mjs` 断言启动就绪时不向 MCP 发请求，所以 MCP 不可达不会表现为 503，工具相关的问题要看对话响应和运行日志。

在实例内部检查时，直接访问服务的监听地址即可，不需要业务凭证。下面的 `<listen-host>` 和 `<port>` 是占位值，对应部署时的 `DSH_LISTEN_HOST` 和 `PORT`；镜像默认监听 `0.0.0.0:9000`，在容器里可以用 `127.0.0.1:9000`。镜像基于 `node:24-bookworm-slim`，没有附带 `curl`，用 `node` 取状态码和响应体最直接：

```bash
# 在运行环境内部执行，访问本实例的监听地址
node -e 'fetch("http://<listen-host>:<port>/readyz").then(async r => console.log(r.status, await r.text()))'
```

环境里装了 `curl` 的话，等价命令是 `curl -sS -w '\nHTTP %{http_code}\n' "http://<listen-host>:<port>/readyz"`。

## 验证跨会话记忆

跨会话记忆由 MemoryStore 承载：一轮对话结束后，运行时把这一轮的问答写入 MemoryStore，再由其异步提取偏好；召回时按当前用户和 Agent 检索相关记忆并拼进系统提示。所以验证要分两次运行仓库自带的 `tests/e2e/verify.mjs`：先写入（`memory-seed`），再在另一个会话里召回（`memory-recall`）。

开始前确认两件事：目标 Agent 已开启 MemoryStore，写入和召回用的是同一份记忆存储；两步使用同一个调用者身份（固定 API Key 入口即同一个 `DSH_OWNER_ID`），因为记忆按用户和 Agent 隔离，换身份就查不到刚写入的内容。

`AGENTCORE_ENDPOINT` 指向已部署 Agent 的基础地址，即控制台给出的、含完整 Agent 路径的地址，不要写到 `ag-ui/agent` 这一级；下面的值都是占位，替换成自己的。`AGENTCORE_ENDPOINT_API_KEY` 对应固定 API Key 入口，多用户部署改用 `AGENTCORE_USER_JWT`；两者只要带凭证，脚本就要求 HTTPS（localhost 除外）。

每一批验证都要新生成 `TEST_THREAD` 和 `TEST_MARKER`，不要沿用示例值或上一批的值：脚本把 `TEST_THREAD` 直接当作请求的会话 ID（AG-UI 的 `threadId` 与 `x-agentcore-session-id`），每次运行只换新的 `runId`，会话 ID 不变时运行时按同一会话读取并恢复历史。也就是说，用同一个 `TEST_THREAD` 重跑，上一轮的回答仍在上下文里，召回没生效也可能因为旧回答含 `TEST_MARKER` 而通过。同批的 `memory-seed` 和 `memory-recall` 之间必须保持不变。

```bash
cd deepseek-harness
export AGENTCORE_ENDPOINT="https://<agent-endpoint-host>/<agent-path>"
export AGENTCORE_ENDPOINT_API_KEY="<api-key>"
# 每一批验证都生成一组新值；同批的 seed 和 recall 共用这一组，中途不要改
export TEST_THREAD="dsh-memory-$(node -e 'console.log(require("node:crypto").randomUUID())')"
export TEST_MARKER="周报配色-$(node -e 'console.log(require("node:crypto").randomUUID())')"
```

`TEST_THREAD` 是会话 ID 前缀，也会出现在对话内容里，用来区分不同批次的验证；`TEST_MARKER` 是要被记住的偏好内容，取值随机，避免被猜中或与历史回答重合。然后按顺序执行：

```bash
node tests/e2e/verify.mjs memory-seed
sleep 120   # 偏好提取是异步的，留出提取时间再召回
node tests/e2e/verify.mjs memory-recall
```

- `memory-seed` 用 `TEST_THREAD` 作会话 ID 发起一轮 AG-UI 对话，请 Agent 记住 `TEST_MARKER`。这一步只要求整轮正常结束，不会断言回复内容，也不代表写入已经成功。
- `memory-recall` 用 `TEST_THREAD-recall` 发起另一轮对话，问同一项目下的偏好，并断言回答里包含 `TEST_MARKER`。这个会话 ID 在本批里是第一次使用，没有历史可依赖，答对才说明召回走的是 MemoryStore，而不是上一轮的上下文。

两条命令都以退出码 0 结束，各打印一行 JSON，`passed` 为 `true` 即验证通过：

```json
{"phase":"memory-seed","thread":"dsh-memory-<uuid>","passed":true}
{"phase":"memory-recall","thread":"dsh-memory-<uuid>-recall","passed":true}
```

召回失败时脚本以非零退出码结束并抛出 `The separate session did not recall the preference`。这句只说明召回会话的最终回答里没有出现 `TEST_MARKER`，既不能断定写入或提取失败，也不能断定记忆没有被检索到。按日志和证据分步排查：

- 日志出现 `dsh.memory.record_failed`：这一轮写入失败或结果无法确认（MemoryStore 未确认两条事件都已存储时，运行时按失败处理）。该轮对话本身仍算成功，所以 seed 阶段不会有报错。
- 日志出现 `dsh.memory.recall_failed`：召回调用本身抛错，本轮不注入检索到的记忆；回答里没有 marker 属预期，先解决这个异常。
- 两条日志都没有：不能直接归为“已检索到、模型未使用”。检索正常返回空列表时同样不报错也不记录日志，所以“无异常日志”区分不了未命中与命中后未用。只有拿到独立的命中证据（例如同一问题的检索结果或链路上确实出现了该记忆条目）之后，才把这种情况归为模型没在回答里使用记忆，再去调提示词。

两类日志都没有时，先确认两步是否同一身份、Agent 是否开启 MemoryStore、以及从 seed 到 recall 之间是否留足了提取时间。连接失败或 401/403 则先核对 `AGENTCORE_ENDPOINT` 是否包含完整 Agent 路径、凭证是否属于该 Agent；如果对话本身报错，脚本会带出 AG-UI `RUN_ERROR` 的 code 和 message。

首次召回失败、怀疑只是提取偏慢时，可以保持这组变量重跑一次 `memory-recall` 看是否转为通过。但这等于在同一个 `TEST_THREAD-recall` 会话里续跑，不是新的独立验收；要重新验收，换一组全新的 `TEST_THREAD` 和 `TEST_MARKER`，从 `memory-seed` 开始完整重跑。

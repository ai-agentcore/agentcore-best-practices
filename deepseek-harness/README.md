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

2. **创建 Agent。** 在目标 Workspace 准备一个支持工具调用的 OpenAI 兼容模型连接，创建自定义代码或镜像 Agent。代码包部署选择 Node.js 24，上传 ZIP，设置 `DSH_LISTEN_HOST=0.0.0.0`。两种部署的启动命令均为 `node dist/main.js`，端口为 `9000`，就绪检查路径为 `/readyz`。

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

## 验证跨会话记忆

跨会话记忆由 MemoryStore 承载：一轮对话结束后，运行时把这一轮的问答写入 MemoryStore，再由其异步提取偏好；召回时按当前用户和 Agent 检索相关记忆并拼进系统提示。所以验证要分两次运行仓库自带的 `tests/e2e/verify.mjs`：先写入（`memory-seed`），再在另一个会话里召回（`memory-recall`）。

开始前确认两件事：目标 Agent 已开启 MemoryStore，写入和召回用的是同一份记忆存储；两步使用同一个调用者身份（固定 API Key 入口即同一个 `DSH_OWNER_ID`），因为记忆按用户和 Agent 隔离，换身份就查不到刚写入的内容。

`AGENTCORE_ENDPOINT` 指向已部署 Agent 的基础地址，即控制台给出的、含完整 Agent 路径的地址，不要写到 `ag-ui/agent` 这一级；下面的值都是占位，替换成自己的。`AGENTCORE_ENDPOINT_API_KEY` 对应固定 API Key 入口，多用户部署改用 `AGENTCORE_USER_JWT`；两者只要带凭证，脚本就要求 HTTPS（localhost 除外）。

```bash
cd deepseek-harness
export AGENTCORE_ENDPOINT="https://<agent-endpoint-host>/<agent-path>"
export AGENTCORE_ENDPOINT_API_KEY="<api-key>"
export TEST_THREAD="dsh-memory-check-1"
export TEST_MARKER="周报用深蓝配色"
```

`TEST_THREAD` 是会话 ID 前缀，也会出现在对话内容里，用来区分不同批次的验证；`TEST_MARKER` 是要被记住的偏好内容。两个阶段读同一组变量，中途不要改，否则新会话里问的内容和写进去的对不上。然后按顺序执行：

```bash
node tests/e2e/verify.mjs memory-seed
node tests/e2e/verify.mjs memory-recall
```

- `memory-seed` 用 `TEST_THREAD` 作会话 ID 发起一轮 AG-UI 对话，请 Agent 记住 `TEST_MARKER`。这一步只要求整轮正常结束，不会断言回复内容。
- `memory-recall` 不复用原会话 ID，而是用 `TEST_THREAD-recall` 另起独立会话，问同一项目下的偏好，并断言回答里包含 `TEST_MARKER`。会话是新的，答对说明召回走的是 MemoryStore，而不是上一轮的上下文。

偏好提取是异步的。第一次召回答不上来，先保持这组变量等几十秒再重跑一次 `memory-recall`：召回只读，重跑不会重复写入记忆。

两条命令都以退出码 0 结束，各打印一行 JSON，`passed` 为 `true` 即验证通过：

```json
{"phase":"memory-seed","thread":"dsh-memory-check-1","passed":true}
{"phase":"memory-recall","thread":"dsh-memory-check-1-recall","passed":true}
```

召回失败时脚本以非零退出码结束并抛出 `The separate session did not recall the preference`，说明写入或提取没进入 MemoryStore，按顺序排查：两步身份是否一致、Agent 是否开启 MemoryStore、等待时间是否足够。连接失败或 401/403 则先核对 `AGENTCORE_ENDPOINT` 是否包含完整 Agent 路径、凭证是否属于该 Agent；如果对话本身报错，脚本会带出 AG-UI `RUN_ERROR` 的 code 和 message。

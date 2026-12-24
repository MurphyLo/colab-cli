# colab-vscode 上游跟踪

本文档跟踪 colab-cli 对 colab-vscode 上游实现的同步状态。每次审查后记录基准 commit、需要同步的变更、以及已完成的同步操作。

上游仓库本地路径：`/Users/lorne/dev26/colab-runtime-2/colab-vscode`

同时参考另一个官方项目 [google-colab-cli](https://github.com/googlecolab/google-colab-cli)（Python），本地路径：`/Users/lorne/dev26/colab-runtime-2/google-colab-cli`。它不是移植来源，只用来核对后端行为（`shell` 使用的 `/colab/ssh` 端点也是参考它得知的）。

---

## 当前基准

| 项 | colab-vscode | google-colab-cli |
|---|---|---|
| 基准 commit | `1454c53` test: support 3p test clients for e2e auth (#769) | `8ba63ff` fix(automation): propagate kernel exit codes… (#343) |
| 基准日期 | 2026-12-18 | 2026-12-15 |
| 审查日期 | 2026-12-24 | 2026-12-24 |

> 下次审查从上述 commit 起 diff 即可。

---

## 待同步变更

### 依赖安全告警（2026-12-24 `npm audit --omit=dev`，未处理）

- `ws` ≤ 8.22.2（high，GHSA-37g9-w4hg-h9qr）、`qs` ≤ 6.16.0（moderate）：`npm audit fix` 可在现有 semver 范围内修复。
- `zod` < 4.6.6（high，GHSA-mrhx-c7xc-m3w5）：需要升级到 zod 4（breaking）。上游已在 `5b2ce9f` (#746) 升级。
- `uuid`：结论同 2026-07-28，不受影响。

### P3：`5ea91f4` fix: failing `upload file` E2E test (#622)

功能部分：`unassignServer` 前的会话清理抽成 `deleteSessions()`，用 `Promise.allSettled` + 吞异常改为尽力而为；列举 unowned 会话加 3s 超时。

colab-cli 的 `RuntimeManager.destroy()` 目前直接删除 runtime，不做会话清理。CLI 无 VS Code notebook 附着场景，收益有限，可选。

---

## 不影响 colab-cli 的变更

以下变更经审查确认无需同步（VS Code 特有功能、纯 build/CI/test、或 colab-cli 已有不同实现）：

| commit | 说明 | 跳过原因 |
|---|---|---|
| `b135a6c` refactor: client middleware (#505) | `ColabClient` 改为 middleware chain 架构 | colab-cli 用原生 fetch，架构不同 |
| `b13a5ce` feat: additional scopes to auth provider (#486) | incremental auth（`includeGrantedScopes`/`loginHint`） | CLI 一次性授权，暂不需要 |
| `e301bd1` fix: update drive scopes (#498) | Drive scope 改为 `drive.file` | colab-cli 用独立 OAuth client + `drive` 全权限 |
| `3ec9ea6` feat: add DriveClient (#503) | 裸 fetch 实现的 Drive client | colab-cli 已有 `googleapis` 包的实现 |
| `3735364` fix: unassign order (#525) | 先删 sessions 再 unassign | VS Code 特有状态管理 |
| `f24e86e` fix: revoke managed connections (#559) | `return` → `continue` 修复 | VS Code `JupyterConnectionManager` 特有 |
| `a54b347` fix: sort scopes (#517) | 排序 scopes | VS Code auth provider 特有 |
| `9e53188` fix: server not found event (#548) | provider 事件处理 | VS Code provider 特有 |
| `5e3de6a` fix: log process errors (#543) | extension 错误日志 | VS Code extension 特有 |
| `29c2542` feat: ConsumptionPoller (#530) | 消费轮询响应 assignment 变化 | VS Code UI 特有 |
| `b690ccc` feat: consumption status bar (#524) | 消费信息状态栏 | VS Code UI 特有 |
| `557d2e2` feat: enable terminal by default (#521) | package.json 开关 | VS Code 配置 |
| `92ddc04` feat: import notebook from URL (#463) | notebook 导入命令 | VS Code 命令 |
| `fbdfe57` feat: import deep-linking (#519) | URI handler 深度链接 | VS Code 特有 |
| `881d921` refactor: ExperimentStateProvider (#540) | 使用 SequentialTaskRunner | VS Code 特有 |
| `93d98e3` refactor: ResourceTreeProvider.getChildren (#523) | LatestCancelable | VS Code tree view |
| `cbb25b2` fix: guard disposed access (#514) | VS Code Disposable 生命周期 | VS Code 特有 |
| `9a075c1` refactor: resource error handling (#512) | 资源监控错误处理 | VS Code 特有 |
| `c24df57` / `f7bb8eb` / `3c0ddb5` / `1a2db3a` / `a5822a4` | ResourceTreeProvider 系列 | VS Code tree view |
| `8319ccc` refactor: OAuth timeout (#565) | e2e 测试超时 | 测试 |
| build/CI/deps/chore commits | 版本号、依赖升级、lint 配置等 | 无功能影响 |
| `e2227d0` fix: preserve Request headers in colabProxyFetch (#558) | 代理 fetch 保留调用方 header、proxy header 优先 | colab-cli 用 openapi middleware（`AddProxyToken`）已经 `.set()` 覆盖并保留原 header；该修复针对 node-fetch 的 `Request` 兼容，CLI 不涉及 |
| `312c085` fix: tolerate orphan assignment deletion races in getServers (#587) | 枚举外部 server 时对 listSessions 404 容错 | VS Code tree view 专用：CLI 的 `list()` 只调 `listAssignments()`，不逐个 `listSessions` 补 label |
| `d8c80db` fix: concurrent getChildren empty list (#588) | 并发 getChildren 返回空列表修复 | VS Code tree view 专用 |
| `50d6f31` refactor: split extension.ts into per-feature modules (#572) | activation 拆模块 | VS Code extension 专用 |
| `52c6395` feat: enrich assign_server_event (#577) | assign 流程加 outcome/configuration telemetry | VS Code telemetry；assign 错误处理逻辑本身未变，CLI 无 telemetry |
| `2a674b3` feat: telemetry for low/depleted CCU balance (#578) | CCU 余额通知 telemetry | VS Code telemetry |
| `e27c447` feat: telemetry for downloads (#576) | 下载 telemetry | VS Code telemetry |
| `26543dd` feat: telemetry for content browser file ops (#575) | 文件操作 telemetry | VS Code telemetry |
| `d0dbe15` feat: telemetry for opening terminal (#574) | 终端 telemetry | VS Code telemetry |
| `9717c1b` feat: telemetry for uploads (#573) | 上传 telemetry | VS Code telemetry |
| `a8bbf5e` feat: telemetry for notebook imports (#567) | notebook 导入 telemetry | VS Code telemetry |
| `e2280f9` / `efb8498` / `f07bfe8` / `e3dfe4d` test 系列 (#599/#581/#586/#583) | e2e/单测稳定性 | 测试 |
| `d5c7a9c` chore: upgrade actions node24 (#580) | CI runner 升级 | CI |
| `c45188e` chore: clean up generated Jupyter client (#629) | 生成物精简 + gitignore | colab-cli 不使用生成式 Jupyter 客户端 |
| `95c4ea3` / `e7826a5` OpenAPI JSON 排序 (#633/#634) | prettier `jsonRecursiveSort` | 格式化 |
| `e0923e8` fix: make Prettier checks work on Windows (#641) | 构建脚本 | 构建 |
| `fb86c39` test: update e2e test email selector (#613) | e2e 选择器 | 测试 |
| `57c92ef` chore: bump `google-auth-library` and `uuid` (#643) | 依赖升级 | 无功能影响 |
| `4c56dde` / `ae4b0be` / `243a778` / `aed87c6` / `e65ea50` / `3c019de` / `14f04d2` / `eb3f877` / `ddf32b6` / `5671ffb` 系列 | telemetry、任务取消与错误上报 | VS Code telemetry / 任务框架；`5671ffb` 中凭据传播的部分 CLI 语义不变 |
| `ab4d682` fix: drop kernel input replies when the socket has closed (#684) | socket 关闭时丢弃 input reply | `KernelConnection.sendInputReply` 已检查 readyState，并在恢复后补发 |
| `3c96ac0` / `ed7dcb6` auth session 系列 (#691/#730) | 刷新期间登出、只存一个 session | CLI 每进程一个 profile，不会并发登出 |
| `dc7fc3b` / `c19f44f` / `c6924be` 上传系列 (#702/#759/#762) | 并发上传、分块上传、独立临时文件 | `transfer/upload.ts` 已有自己的分块并发实现，临时目录按 transferId 隔离并校验大小 |
| `fec5349` fix: back off consumption polling (#698) | 用量轮询退避 | CLI 不轮询用量 |
| `f698fe9` refactor: key Colab servers off `id` (#711) | 用 runtime ID 作键 | CLI 有意以 `endpoint` 为准，见 2026-12-24 同步记录 |
| `c27a12c` feat: multi select remove server (#738) | 多选删除 | VS Code UI |
| `d881954` / `7b5eee6` / `90d15c3` / `ded7f53` / `42c1e36` / `9153e8a` / `d238503` | 文件系统 authority、打包、OpenAPI 生成、工具链 | VS Code / 构建 |
| 2026-08 ~ 2026-12 其余 build/deps/test/docs/ci commits | 版本号、依赖、e2e、README | 无功能影响 |
| `af9192a` / `9cda526` / `7996763` / `dfead29` / `279bfb1` / `254cdef` / `9a688d4` / `4896141` deps 系列 | linkify-it、fast-uri、js-yaml、markdown-it、ws、undici、form-data、esbuild 等 | 依赖升级 |

---

## 已完成的同步

### 2026-12-24 同步公共 API 迁移系列

上游 `enable_public_api_vscode`、`enable_op_credprop_api_vscode` 已全量，且旧路径已删除（#681、#710），满足此前约定的切换条件。整体切换，不保留 v1/v2 双路径。

涉及上游 commit：`3570773` `a266653` `d77df24` `eabab9f` `8c50022` `67e416a` `9d84329` `d8952a6` `3093eb0` `32017d0` `a52b48f`（#623–#644），`0fcb0d8` (#652)、`5734c2b` (#653)、`c98cba5` (#660)、`cfb891f` (#674)、`ece98d7` (#692)、`6ed6d7e` (#705)、`c258a64` (#706)、`83cfd13` (#681)、`2882bf9` (#709)、`ddd48e6` (#710)、`1e60764` (#718)、`96e2358` (#734)。

- 创建 / 列出 / 查询 / 删除运行时、可用规格：改用 `colaboratory.googleapis.com/v1beta`。手写 fetch + zod，没有引入生成的客户端
- 凭据传播：改用 `POST colab.pa.googleapis.com/v1/credential-propagation:enable`，授权链接从 400 的 `ErrorInfo` 中取
- 删除 keep-alive 心跳。上游称它已是 no-op，google-colab-cli 也于 2026-09-25 删除（未实测闲置回收行为）。它兼有的释放检测并入 `ConnectionRefresher`（每 5 分钟 `GetRuntime`）
- `/tun/m/*` 已全部移除

与上游有意不同之处：

- **以 `endpoint` 而非 runtime ID 识别 VM**，ID 不落盘。网页创建的 runtime 的 ID 是 notebook 哈希，回收后重连会以同一 ID 指向新 VM，按旧 ID 删除会误删。`servers.json` 格式因此不变
- **等待创建时分段轮询**（每次 30s，上限 200s，断线与 5xx 重试），上游是单次 200s
- **保留 `v1/runtime-proxy-token`** 用于端口转发：公共 API 没有端口参数

验证：用真实账号创建 CPU（含 High-RAM + 指定版本）、exec、resources、端口令牌、凭据传播 dry run、销毁、绕过 CLI 删除后的释放检测。**未验证**：GPU/TPU 创建、配额/并发上限/加速器缺货的真实报错（仅单元测试）、完成授权后的凭据传播。

### 2026-12-24 同步 `6cc7e37` fix: drop stored servers this version cannot read (#704)

- `storage.ts` 逐条解析 `servers.json`。此前任一条无法解析会让整个列表读成空，下次写入即清空全部记录
- 另将写入改为临时文件 + rename：并发读到写了一半的文件会触发同样的清空

### 2026-12-24 同步 `def5864` fix: answer a malformed redirect instead of throwing (#715)

- `auth/loopback-server.ts`：处理函数抛错时返回 400，不再以未捕获异常中断登录

### 2026-12-25 机型与公共 API 一致

- 删除 `isHighMemOnlyAccelerator`。公共 API 把 G4、H100、L4、TPU v5e-1 / v6e-1 的唯一规格标为 `SHAPE_STANDARD`；此前 CLI 把它们当作 High-RAM，迁移后创建时仍发送 `SHAPE_HIGHMEM`，与 API 提供的规格不符
- 行为变化：这些加速器显示为 Standard，创建时应省略 `--shape` 或传 `standard`。规格依据 `GET v1beta/runtimespecs` 的实际返回。G4 以 `SHAPE_STANDARD` 创建成功；H100、L4、TPU 未实际创建

### 2026-12-24 `shell` 不再沿用上游的 `/colab/tty`

- 改为 SSH（`/colab/ssh`）加远端 tmux，`terminal/terminal-connection.ts`、`terminal/terminal-buffer.ts` 已删除。原因与设计见 [DEVELOPMENT.md](DEVELOPMENT.md) §4.10
- 上游 `src/colab/terminal/` 的后续变更不再需要同步
- 依赖：新增 `ssh2`，移除 `@xterm/headless`
- 同时清理无引用代码。其中 `KernelSchema` / `Kernel` 在 2026-07-28 曾为便于比对而保留，上游仍有（`src/colab/client/v1/api.ts`），比对时忽略这项差异
- 已在 CPU runtime 上验证：并行打开、输入、退出码、attach、杀掉 daemon 后找回、断线与休眠后恢复。**未验证**：旧版本镜像、GPU/TPU runtime、其他订阅等级的 SSH 连接数

### 2026-12-24 其他

- `runtime-versions.ts` 增加 `2026.10` 环境信息

### 2026-07-28 同步 `aa4d563` fix: `removeServer` to call Jupyter `sessions.list` instead of TFE (#646)

- 修改文件：`src/colab/client.ts`、`src/colab/api.ts`
- 删除 `ColabClient.listSessions()`（走 TFE 隧道 `tun/m/{endpoint}/api/sessions`，colab-cli 中无任何调用点）
- 删除随之悬空的 `SessionSchema` / `Session` 类型
- 保留 `TUN_ENDPOINT`（`assign`/`unassign`/`keep-alive`/凭据传播仍在用）与 `COLAB_TUNNEL_HEADER`（`sendKeepAlive` 仍在用）
- 保留 `KernelSchema`：删除 `SessionSchema` 后已无使用者，但上游同样保留，跟随上游以便后续比对
- 删除范围与上游 `aa4d563` 一致；未跟进"改为经 runtime proxy 直连 Jupyter"的部分，因为 CLI 无对应调用场景
- 备注：`colab runtime list` 走的是 `listAssignments()`，与本次删除无关，已实跑确认未受影响

### 2026-07-28 依赖安全修复（由上游 dependabot commit 触发的连带跟进）

上游 `279bfb1`(ws) / `6394d51`(qs) / `57c92ef`(uuid) 等 dependabot 提交本身无功能影响，但其指向的漏洞 colab-cli 因使用同批依赖而同样存在。经 `npm audit` 核实后处理：

- `ws` 8.19.0 → 8.21.1：修复 GHSA-58qx-3vcg-4xpx（未初始化内存泄露）、GHSA-96hv-2xvq-fx4p（小分片内存耗尽 DoS）。severity high，且 `ws` 位于 `terminal/terminal-connection.ts`、`jupyter/kernel-connection.ts` 核心路径（`colab exec` / `colab shell`）
- `qs` 6.15.0 → 6.15.3：修复 GHSA-q8mj-m7cp-5q26（`qs.stringify` DoS），传递依赖
- `uuid` 保持 10.0.0 **不升级**：漏洞 GHSA-w5hq-g745-h8pq 仅影响 v3/v5/v6 传 `buf` 参数的场景，colab-cli 三处导入（`auth-manager.ts`、`background-auth.ts`、`kernel-connection.ts`）**全部只用 v4 且不传 `buf`**，不受影响。修复需 `--force` 升至 uuid@14（breaking），代价大于收益。`gaxios` 的告警亦源于此，同样保留
- 仅 `package-lock.json` 变更，`package.json` 未动（均在既有 semver 范围内）
- 验证：`tsc --noEmit` 通过、`npm run build` 通过、`colab runtime list` 实跑正常。**`exec`/`shell` 的 WebSocket 路径未验证**（需活跃运行时），下次使用时留意

### 2026-04-20 同步 `98163e2` fix: amend free usage info API response (#547)

- 修改文件：`src/colab/api.ts`、`src/commands/usage.ts`
- `remainingTokens` 和 `nextRefillTimestampSec` 加 `.optional()`，schema transform 处理 undefined
- `usage.ts` 所有访问点加 nullish 保护

### 2026-04-20 同步 `6d599b3` feat: fallback to available accelerator(s) (#511)（仅 503 检测）

- 修改文件：`src/colab/client.ts`
- 新增 `AcceleratorUnavailableError` 错误类
- `assign()` 方法捕获 503 响应并抛出 `AcceleratorUnavailableError`
- 未实现加速器自动回退逻辑

### 2026-04-20 同步 `ae8ab3c` + `a5822a4` feat/refactor: resource monitoring API (#494, #504)

- 修改文件：`src/colab/api.ts`、`src/colab/client.ts`、`src/commands/runtime.ts`、`src/index.ts`
- 新增 `MemorySchema`、`GpuInfoSchema`、`FilesystemSchema`、`DiskSchema`、`ResourcesSchema` 及对应类型
- 新增 `getResources(proxyUrl, token)` 方法
- 新增 `colab runtime resources` 命令，展示 RAM / 磁盘 / GPU 使用情况

<!-- 模板：
### YYYY-MM-DD 同步 `<commit>` <title>

- 修改文件：...
- colab-cli commit：`<hash>`
- 备注：...
-->

# dsh-subagent-cleaner

清理会话面板里一直挂着的「已完成」以及「超过 3 天未完成」的子智能体条目。

## 安装（GitHub）

在 DSH 会话中让助手调用 `plugin_manager` 工具安装（会话需为 `danger-full-access` 权限）：

```
action: install_bundle
target: github:cwett00865/dsh-subagent-cleaner
```

也可以在界面里打开 **插件 → 添加插件**，填入同样的 `github:cwett00865/dsh-subagent-cleaner`。需要固定版本时在末尾加 `#<40 位完整 commit>`。安装完成后按提示刷新页面或重启 DSH。

私有网络下若 `git`/`pnpm` 需要代理，请先在那台机器的环境里配置好代理与 GitHub 凭据。

## 清理方式：仅隐藏 vs 归档 vs 永久删除

- **仅隐藏（默认）**：只从右侧 Session 面板的「子智能体」列表里收起条目，不动会话记录、不归档工作区条目、不影响面包屑切换器或会话搜索。运行中的子智能体不会被自动隐藏。
- **归档并移出面板**：调用 DSH 官方 `archiveSession(id, { stopActivity: true })`，把工作区里的子会话归档（从侧边栏收起、停止残留活动）并同时从面板列表移出。**归档是可逆的**，在侧边栏「已归档」筛选里可随时取消归档恢复；不会删除会话日志文件。
- **永久删除（不可恢复）**：真正删除子智能体会话在本机的落盘数据——`<会话根目录>/<项目>/<会话目录>/`（含完整历史消息、工具调用与输出）以及对应的投影缓存 `<DSH home>/storages/session_projcache/sessions/<会话>.json`。会话根目录取自当前运行中的 `sessionPersistence` 服务（即本机实际使用的目录，如 `~/.dsh/sessions` 或 `%DSH_HOME%/sessions`），不再写死某台机器的路径。删除后无法通过「撤销」或工作区归档找回，父会话日志里已生成的消息不会被改写，但该子智能体条目会从面板消失（id 记入 `purgedIds`，即使父会话的子智能体目录仍列着它也不再显示）。

「超过 3 天未完成」指状态不是「已完成」（`done`）也不是「运行中」（`running`）（例如 `inactive` 挂起、429 限流中断、异常中止等），且最后活动时间距今超过 3 天（取条目时间戳、会话 `updatedAt`、最后一轮结束时间中的最新值）。**运行中的子智能体永远不会被自动隐藏、归档或永久删除。**

## 永久删除的安全约束

永久删除只会删「已确认完成/失败等非运行状态」的子智能体，并且由 host 侧再次校验：

1. 会话 id 必须合法（仅 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`），杜绝路径穿越。
2. 该 id 不能在 `agents` 或 `sessions` 服务中存活/驻留（`live` 的会被拒绝，稍后重试）；每删除一个目录前都会再次复查，发现它已恢复活动就立即停止并返回 `live`（此前已删的目录列在 `removed` 里）。
3. 逐个读取会话目录中的日志头（zstd 或明文 jsonl），要求 `header.id === id` 且 `origin === 'subagent'` 或 `delegationDepth >= 1` 或存在 `parentSession`；**根会话/普通会话/身份不符的日志一律拒绝**（`not-subagent`），且只有全部校验通过后才开始删除。
4. 客户端点击后必须弹出 `RiskConfirmation` 对话框：勾选「我明白：删除后无法恢复…」并点击「永久删除（N）」才会发出请求；取消、关闭或未勾选都不会发出请求；每次打开都需要重新勾选。
5. 自动隐藏/自动归档逻辑永远不会调用删除接口；删除只由用户手动触发。
6. `purgedIds` 只增不减：隐藏后的「撤销」、旧标签页或迟到的保存都不会让已删条目重新出现（客户端取并集，host 写状态时也与磁盘已有值取并集）。

> 注意：永久删除作用于本机磁盘。若某个子智能体在删除时仍有活动或仍被 DSH 进程持有，会返回失败提示（不删除）；建议对已完成且不再运行的子智能体使用。
>
> 返回 `notFound: true` 的条目表示本机已经没有它的会话文件（例如父会话目录里残留的悬挂条目），客户端只会把它从面板隐藏，并在提示里单独说明「未找到本机会话文件」，不会计为「已永久删除」。

## 使用方式

1. **顶栏清理按钮**：会话标题栏操作区会出现清理图标按钮（旁边数字表示当前可清理条目数）。点击弹出菜单：
   - 隐藏已完成的子智能体（N）
   - 隐藏失败 / 已停止（N）
   - 隐藏超过 3 天未完成的子智能体（N）
   - 归档并移出面板：超过 3 天未完成（N）——可逆归档，同时在面板移除
   - 永久删除已完成的子智能体（N）…——不可恢复，需在确认框中勾选确认
   - 恢复本会话手动隐藏的条目（N）
   - 清空全部手动隐藏名单（N）
   - 自动隐藏新完成的子智能体（开关）
   - 自动隐藏失败 / 已停止的子智能体（开关）
   - 自动隐藏超过 3 天未完成的（不含运行中）——**默认开启**，纯隐藏不删不动归档
   - 自动归档超过 3 天未完成的非运行项——**默认关闭**，开启后后台每 1 分钟检查并自动归档
2. **单行右键**：在会话面板「子智能体」分组中右键任意一行，可单独隐藏该行、恢复显示，或对非运行中的子智能体单独执行「永久删除此子智能体的对话（不可恢复）…」。
3. **撤销**：每次隐藏或切换自动隐藏后，底部提示条会提供「撤销」按钮（永久删除不提供撤销）。

## 路径解析（跨机器通用）

- 会话根目录：优先取运行中的 `sessionPersistence` 服务的 `root`（在每次删除请求时惰性获取，避免插件加载早于持久化服务）；也可用环境变量 `DSH_SUBAGENT_CLEANER_SESSIONS_ROOT` 或插件配置 `sessionsRoot` 显式指定。
- 投影缓存目录：默认取会话根目录同级的 `storages/session_projcache/sessions`；可用 `DSH_SUBAGENT_CLEANER_PROJCACHE_ROOT` 或配置 `projCacheRoot` 覆盖。
- DSH home：`DSH_HOME`（支持 `~` 展开），未设置时为当前系统用户主目录下的 `.dsh`（与 `@deepseek-ai/dsh-home-paths` 一致）。
- 服务端状态文件：`<DSH home>/profiles/<DSH_PROFILE 或 desktop>/data/subagent-cleaner-state.json`；可用 `DSH_SUBAGENT_CLEANER_STATE_FILE` 或配置 `stateFile` 覆盖。
- `GET /subagent-cleaner/api/health` 返回的 `paths.sessionsRoot` / `paths.projCacheRoot` 可用于删除前核对实际生效的目录。

## HTTP API（host 侧）

- `GET /subagent-cleaner/api/health` → `{ ok: true, name: 'dsh-subagent-cleaner', version: '1.2.2', paths: { sessionsRoot, projCacheRoot } }`
- `GET /subagent-cleaner/api/state` / `POST /subagent-cleaner/api/state` → 读写偏好（`hiddenIds`、`purgedIds`、自动开关；写入时 `purgedIds` 与磁盘已有值取并集）
- `POST /subagent-cleaner/api/purge`，body `{ "ids": ["<sessionId>", ...] }`（单次最多 500 个，超过返回 400 `too-many-ids`，不会静默截断；客户端对大批量自动按每批 100 个分块发送并汇总结果）→ `{ ok: true, results: [{ id, ok, error?, notFound?, removed? }] }`；`error` 取值：`invalid-id` / `live` / `not-subagent` / `unreadable-log` / `delete-failed` / `sessions-root-unreadable`。已不存在的目录返回 `ok: true, notFound: true`（客户端据此隐藏父目录里的悬挂条目，并单独提示未找到本机会话文件）。

## 数据存放

- 本地缓存：浏览器 `localStorage`（键 `dsh-subagent-cleaner:state:v1`；两个超过 3 天开关额外保存在 `dsh-subagent-cleaner:stale-prefs:v1`，兼容未重启的旧版 host）
- 服务端持久化：`<DSH home>/profiles/<DSH_PROFILE 或 desktop>/data/subagent-cleaner-state.json`（通过 `/subagent-cleaner/api/state` 读写）

## 卸载 / 回滚

1. 从 profile `package.json` 的 `dependencies` 与 `dsh.profile.bundles` 中移除 `dsh-subagent-cleaner`（或删除 profile `cordis.patch.yml` 中对应条目）。
2. 删除 `profile/node_modules/dsh-subagent-cleaner` 链接，重启 DSH。被隐藏的条目会立即全部重新显示；被永久删除的会话文件不会回来。

## 本地测试

```bash
ELECTRON_RUN_AS_NODE=1 "/d/DSH/DSH/DeepSeek Harness.exe" test/run.mjs
```

测试覆盖：host 偏好 API、路径解析（`DSH_HOME`/默认 `~/.dsh`/`DSH_PROFILE`/`~` 展开、惰性取 `sessionPersistence.root`、健康检查返回生效目录）、host purge 接口（删除 + 投影缓存清理、幂等 notFound、legacy `session-` 子会话、根会话/无 parent/身份不符拒绝、live 拒绝、删除前逐目录复查 live、超量批次 400 拒绝、路径穿越拒绝、state 保留并单调累积 `purgedIds`）、客户端纯函数（`purgedIds` 清理、purged 项始终隐藏且优先于 override）、以及完整 `apply()` 集成流程（菜单入口与计数、运行中不可删、RiskConfirmation 勾选前后、取消、成功后隐藏与持久化、部分失败提示与重试、notFound 不谎报为已删除、混合结果分别提示、230 条分 3 批发送且每条只发一次、单个分块失败不丢其他分块、撤销不会复活已删 id）。

# 兼容边界与验证范围

## 当前状态

| 层次 | 已核事实 | 尚未验证 |
| --- | --- | --- |
| CCR 宿主 | 3.1.6 在 [Linux ARM64 容器](isolated-host.md)加载插件，14 组请求通过真实网关与自建模拟上游完成往返 | 生产接入、配置迁移、其他系统与版本、真实服务商 |
| 插件 | 离线合成回合，隔离实例上的 Responses、Chat Completions、Messages 与一组模拟流式响应 | 高并发、真实视觉和计费 |
| [请求诊断](diagnostics.md) | 五类请求结构、图片位置、调用 ID、文本大小和先后顺序 | 协议全量校验、真实请求覆盖率与模型行为 |
| Doctor | 合成 SQLite、临时 HOME、字面量export文件、模拟 HTTP 边界 | 真实wrapper通常含额外shell，可能因不支持而FAIL |
| 运行平台 | macOS 上使用 Node 24.10.0，分别配合 Python 3.9.6、3.11.9 和 3.15.3 运行完整离线套件 | 各提交在 Ubuntu 的离线检查见对应 Actions 任务 |
| 独立复核 | 早期复核覆盖首版五项修复和后续三项边界修复 | 0.2.0 与 0.3.0 新增内容未独立送审，未做完整安全审计 |

Node 20+、Python 3.9+ 是代码预期最低要求，不代表每个版本已测试。默认套件无需安装第三方依赖。选做的容器集成测试需要预先准备发行包与镜像，摘要校验的范围见[准备步骤](isolated-host.md)。

## 插件语义

`setup({pluginConfig, logger})` 默认返回两个 `gatewayRequestTransforms`。仅显式选择 `split-tool-followups` 时追加第三个。每项 `transform({body,routedModel})` 在需要修改时返回 `{body: 新对象}`；不需要时返回 `undefined`，不修改输入。

- `providers`：数组或逗号分隔字符串，必须明确配置。默认空列表，即不改任何请求。
- `transforms` 接受数组或逗号分隔字符串。省略或空列表沿用 `strip-tool-images` 和 `fix-partial-tool-rounds`。若选择 `lift-tool-images`，第一个注册项改为移动图片，第二个回合修复项仅在明确选中时才生效。移除与移动不能同时启用。禁用全部操作时应清空 `providers`。
- `routedModel`：当前仅接受 `provider/model`，provider 为字母、数字、点、下划线、连字符；model 另允许冒号。多段路径和逗号形式不变换，给固定诊断。较窄的语法是保守 no-op，不代表 CCR 所有合法模型都受支持。
- 未匹配 provider 或 route 异常：不变换，按原因每 5 分钟限频日志，实例内数字计数；不记录 route、body、会话或真实 provider 值。
- 阈值需为 1 到 16 MiB 的安全整数；占位符最多 512 字符，不允许控制字符。错误配置抛 `TypeError`，由宿主决定插件加载失败后的行为。
- 输入必须是 JSON 消息对象。克隆用 JSON 序列化，不支持循环引用或任意 JS 对象；这是兼容变换，不是通用内容安全过滤器。

### `strip-tool-images`

只扫描 `messages[].content[]` 内的 `tool_result`：

- `image/document/audio/video/file/container_upload` 换文本占位；小媒体也替换。
- 嵌套结构化二进制字段和较大的文本内 base64/data URL 按启发式检测；阈值衡量编码字符串字节，而不是解码后文件字节。
- 结构化字段达到 `maxInlinePayloadBytes` 就可替换；普通文本仅超过 `maxTextPayloadBytes` 才扫描。
- `tool_reference` 保留，空/null/missing 结果换空结果占位。
- 顶层 user 图片不变，普通文本不变；类 base64 的长字符串可能被误判。需要保留二进制原文时不要启用此 transform。

### `lift-tool-images`

[离线对照](../examples/compare-image-modes.mjs)使用[单独配置](../examples/lift-tool-images.example.json)。只有选中 provider 并明确选择此模式才会移动图片。此模式保留图片字节，不进行媒体净化。只适用于可信的工具输出、允许将这些图片发送给该 provider 且需要视觉信息的场景。

- 只处理 user 消息开头连续的 `tool_result` 组。结果 ID 为空、缺失或组内重复，结果块顺序不合法，或消息、结果块及其直接内容带缓存控制标记时，跳过该条消息的移动。错误结果不移动图片。另行选中的回合修复仍遵守其自身规则。
- 只移动结果内容数组内直接出现的 `type: image`。要求 source 类型为 base64，声明 PNG、JPEG、GIF 或 WebP，数据为非空的标准 base64 字符且长度为 4 的整数倍。仅做格式筛选，不解码或认证图像。URL、文件引用、文档和非图片内容原样保留。不会下载远程图片。
- 每张图片的编号取自当前消息中的结果顺序和该结果内可移动图片的顺序。原位置留文本标记，图片按原顺序紧跟整组结果，位于原用户附言或上传内容之前。原 `tool_use_id` 保持不变，标签中不复制原始 ID。重复处理不会再次移动已移出的图片。
- 该模式改变图片所处的上下文。模型可能把工具输出当成用户内容，不应以此转发不受信任的截图。该模式无法修复上游视觉能力、图片配额、错误配对或存储问题。

### `fix-partial-tool-rounds`

只修改 assistant 消息里的 `tool_use`，仅用紧邻的下一条 user 消息中的 `tool_result.tool_use_id` 配对，删除该回合没有对应结果的调用。assistant 只剩空内容时保留文本占位。user 消息不删改，不拿其它回合同 ID 的结果配对。结果若分散在多条 user 消息或非紧邻位置，不支持此启发式；不要在这类历史上启用。它不修复孤立 result 或错误顺序，也不应接收增量流片段。

### `split-tool-followups`

这项实验只应在已确认有顺序问题的 Responses 路由上显式启用。插件按服务商匹配，不能判定目标协议。不要给混用多种协议的服务商统一打开。

- 选择的媒体变换和回合修复先执行。拆分时，上一条 assistant 的工具调用必须与当前 user 开头连续的结果组完整配对。结果须为字符串或文本块数组，后面跟非空文字或受支持的内联图片。保留各自顺序和 ID，后续内容成为下一条 user 消息。仅选拆分不会搬运工具内的图片。
- 错误结果、相关缓存标记、重复或缺失 ID、存在额外的 user 消息字段、下一条已是 user 或不支持的块结构会让拆分跳过本轮。先执行的媒体变换仍可能生效。拆分只处理当前请求，撤销时从 `transforms` 中移除该项，保留其它明确选择的项。若要完全停用，请清空 `providers`。
- 上游 [图片处理提案](https://github.com/The-NeXT-AI/ai-gateway/pull/28) 和 [Responses 顺序提案](https://github.com/The-NeXT-AI/ai-gateway/pull/35) 分别处理这两个问题。后续升级请重新对照。若原生顺序正确，优先不启用拆分。

## 接入与撤销

**真实加载限单独的 Linux 容器，接入现用服务前请自行在测试实例核对。** 工具不自动安装或注册插件。元数据检查只接受 `@musistudio/claude-code-router` 3.1.6 的元数据。该包声明 Node >=22，工具自身的离线套件要求 Node >=20。

### 3.1.6 的静态复核

在 npm 发布的 `dist/main/cli.js` 中，模块解析优先使用 default 或 plugin 导出，再考虑模块对象。宿主可调用对象上的 `setup(ctx)`，配置经 `ctx.pluginConfig` 传入。注册 `gatewayRequestTransforms` 时会核对 gateway surface 与 `gateway-request-transforms` 权限。宿主依次调用变换，输入包含 body 和可选的 routedModel。返回对象中的 body 可替换当前请求体，无返回值时沿用已有内容。此处仅检查上述代码路径，未启动服务。

`--metadata-only` 要求明确提供已解析的绝对 `dist/main/cli.js` 路径。仅检查普通文件、路径结构和相邻包元数据中的包名与版本。它不执行入口、读取用户数据库、校验整包来源或触发沙箱探针。不要将该模式与 `--allow-real-host` 混用。错误输入统一返回 2，不回显传入路径或元数据值。

以下直接注册字段与模块解析细节保留自 3.0.22。不能将整张表外推至 3.1.6。

### 直接插件注册契约（源码已核）

| 字段 | 3.0.22直接加载路径的行为 |
| --- | --- |
| `id` | 非空id优先，其次key，再生成plugin-N；建议显式使用唯一id |
| `module` | module或path；缺少时不加载JS。支持本地`.js/.cjs/.mjs`，拒绝URL与包名 |
| `enabled` | 接受布尔；未给时标准化为true |
| `surfaces` | 兼容surface；字符串/数组限定列出的surface。对象未列字段仍可开启，不应把缺省当作最小权限 |
| `permissions` | 普通插件必须显式声明代码加载与gateway变换权限；不要依赖内置ID预设 |
| `config` | 原样成为context.pluginConfig，缺省为undefined |

直接module加载不会读取manifest；插件市场的manifest机制不在已核范围。`~`支持展开，相对路径基于宿主configDir并有不得越出的限制，但configDir的初始化和环境覆盖未完整追踪。为避免相对基准歧义，后续隔离验证应使用绝对路径。

下面仅展示**插件条目结构**。请勿用这段内容覆盖完整配置。3.1.6 使用绝对路径的合成测试条目见[隔离用例](../tests/isolated/fixture.mjs)。

```json
{
  "id": "tool-result-compat",
  "module": "/absolute/path/to/ccr-toolkit/plugins/tool-result-compat/index.mjs",
  "enabled": true,
  "surfaces": ["gateway"],
  "permissions": ["trusted-code", "gateway-request-transforms"],
  "config": {
    "providers": ["example-provider"],
    "transforms": ["strip-tool-images", "fix-partial-tool-rounds"]
  }
}
```

`trusted-code`允许执行插件代码，不是沙箱承诺。不要给不信任的模块这些权限。`setup(ctx)`优先于`activate(ctx)`，返回注册对象会被采用；context包含全局config、pluginConfig、pluginId、paths、权限、logger和注册API。logger四级接口为带插件前缀的console包装。工具集只使用必要的配置与脱敏warn，不访问宿主SQLite入口。

### Gateway transform应用（源码已核）

- 顺序执行，输入body深拷贝、headers浅拷贝；抛异常时宿主跳过该变换。
- 只有返回对象才应用。直接改输入后返回undefined不生效；返回`{body: 新对象}`替换body。
- 宿主另支持headers按键合并（null删除）、有效routedModel覆盖及responseHeaders累积；本插件不用这些能力。
- 宿主异常跳过不保证请求已修好；不能把HTTP成功当作插件加载/净化成功证据。

源码证据来自`@musistudio/claude-code-router` 3.0.22 的 `dist/main/cli.js`。压缩bundle行号很长，定位用「行／全文件零基字符偏移」：配置标准化304／961500附近；module解析7903／1658676附近；setup/context7903／1648017和1653168附近；transform注册/应用7903／1645433与7904／1662696附近。偏移仅适用于当时核对的安装字节，不是跨发行构建的稳定API。没有复制bundle进仓库。

### 隔离宿主验证

3.1.6 的[独立容器测试](isolated-host.md)使用合成配置、固定依赖、临时文件系统、进程监听归属检查与回环模拟上游。未匹配插件时，模拟上游仍收到用户层的图片。Responses 转换还复现了追问提前。单独启用移图后顺序仍提前，显式选择移图与拆分后，完整输出排在用户内容前。这项证据只适用于已测路径。

### 历史记录 · macOS 原生探针暂停

以下记录只涉及旧的 macOS 实机路径。它与上面的 Linux 容器相互独立，保留原有停止条件。

首次在启动CCR之前，只尝试用默认拒绝策略下的`sandbox-exec`执行`/usr/bin/true`，返回`-6`（SIGABRT），stdout/stderr均为空，随即停止。之后定向只读诊断发现故障栈位于dyld启动链；本机Apple的`dyld-support.sb`列有原策略未覆盖的映射、Cryptex及限定启动操作，但未找到故障PID对应的具体拒绝项，不能确定单条根因。

经单独批准后，项目以自有显式规则补充候选启动条件：仅系统库/OS Cryptex读取及映射、literal根目录读取、精确syscall/fcntl/Sandbox查询；不导入可变系统profile，不放行网络、写入、fork或额外执行目标。该策略仅复验一次，探针返回`71`、输出0字节，检查器退出2并报告`BLOCKED sandbox-capability-failed`。**未继续追加权限、重跑、提权或无沙箱回退；CCR和mock服务始终未启动。**

两次失败的退出表现不同，不足以证明候选规则修复了dyld问题，也不证明任何文件/网络隔离已生效。

复验后定向只读日志检索（同一时间窗±25秒，SDK头文件交叉核对编号）确认退出71=`EX_OSERR`（`sysexits.h`），并伴随沙箱内核对探针进程的三条明确拒绝：`syscall-unix 59`（`execve`）、`338`（`stat64`）、`397`（`write_nocancel`，2次）。这三条是当时实测证据，不是完整的拒绝清单。

初步把"`execve`被拒与已有`process-exec`放行相矛盾"、"`write_nocancel`=管道输出被拦"作为结论，经后续机制调查属于过度推断，修正如下：

- **两层独立检查**：`deny default`下`syscall-unix`层独立成门。Apple自有profile `com.apple.mtlcompilerservice.sb`（`/System/Library/Sandbox/Profiles/`，`(deny default)`后枚举整套基础libc syscall，含`SYS_stat64`/`SYS_write`，不含`SYS_execve`）证明该层须按需显式放行。`/usr/share/sandbox/com.apple.smbd.sb`注释表明放行`process-exec`会连带允许exec(2)，但syscall层仍单独检查——两层都要放行，此前的"矛盾"不存在。
- **write拒绝目标未证实**：日志只记编号，不带目标fd/路径。`write_nocancel`拒绝更可能是dyld启动失败链向stderr写终止报告被拦，"管道输出被拦"只是与`system.sb:119`对`/dev/fd`的`file-write-data`放行形态一致的假设，不是实证。

经批准的最小补齐（单次复验，见验证记录）：`syscall-unix`追加实测拒绝的三个编号`SYS_execve`、`SYS_stat64`、`SYS_write_nocancel`（SDK `sys/syscall.h:99/378/437`核对）；文件层逐字沿用`system.sb:119`的`(allow file-read-data file-test-existence file-write-data (subpath "/dev/fd"))`，仅覆盖继承描述符，不放任何磁盘路径写。本次补齐未追加任何未经实测拒绝的编号（策略中其余基础编号系首轮批准的候选规则，非实测所得；`SYS_write`、`SYS_writev_nocancel`等仍未放行）。

第三次复验返回`-11`（SIGSEGV）。崩溃报告栈为dyld `mach_init → _pthread_set_self_dyld → __thread_selfid → cerror`（`EXC_BAD_ACCESS: KERN_INVALID_ADDRESS at 0x8`）：栈序与近空地址与同窗`SYS_thread_selfid`(372，SDK `syscall.h:412`)拒绝吻合，据此推测dyld未检查该错误返回即继续执行。同窗另有三条不致命拒绝：`syscall-mach 26`、`syscall-mach 28`（mach陷阱编号，本机证据无名称映射，不臆断对应例程）、`file-test-existence /opt/homebrew/.../pyenv-exec`（探针环境`PATH=/usr/bin:/bin`不含pyenv，该探查来源未定位，非崩溃因）。结论：`deny default`下syscall-unix层须一次放行dyld/libSystem启动所需的成组libc编号（Apple `mtlcompilerservice.sb`枚举约96项即此理），逐编号试错难以在有限批准次数内收敛；本轮按硬停点停止，不再追加编号重跑。

`scripts/run_real_host.py` 的沙箱能力分支要求明确的 `--allow-real-host` 和 `--ccr-entry`。该分支与只查版本的模式互斥。即使探针返回 0，也仍以退出码 2 报告 `BLOCKED integration-not-implemented`。文件与网络哨兵、监听归属、真实 HTTP 链及完整回收仍待验证。不要重跑已暂停的探针。

```bash
python3 -I scripts/run_real_host.py --help
```

默认离线套件只做模拟能力结果的回归，不调用真实沙箱探针。不应把新增回归数量计为真实宿主验收，也不建议在相同环境反复重跑失败的能力探针。

#### 额外源码事实（仅 3.0.22）

- CLI数据根由`CCR_INTERNAL_HOME_DIR`、`CCR_INTERNAL_USER_DATA_DIR`、`CCR_INTERNAL_APP_DATA_DIR`参与确定；`CCR_CONFIG_DIR`出现在内嵌Agent middleware中，不能当作CLI隔离开关。只改HOME不足以完成隔离证明。
- 配置优先读SQLite，无有效对象时再尝试隔离目录`config.json`及其它旧路径；JSON迁移/删除细节未核。不能只按Doctor支持的表结构猜造该版最小启动数据库。
- 当前配置包含`Providers[]`、`Router:{builtInRules,rules,fallback}`和CCR直接`plugins[]`；不是旧版`Router.default`。完整最小配置仍未固化，不提供可直接启动的配置。
- `serve`有前台分支，其`--port`是管理端口，不是gateway端口。前台初始化仍涉及Claude/Agent配置同步和系统代理恢复路径；前台不等于无副作用。
- gateway候选链为`POST /v1/messages`到Anthropic兼容本地上游；CLI拒绝gateway端口0。完整隔离与监听归属未证明前，不发送探测请求，也不把底层网关直接运行当作CCR插件加载验收。

补充定位为同一安装bundle的零基字符offset：810900–813800（数据根）、929419（配置读取）、940826/949744（配置容器）、2285813/2288681（serve）、2266162（初始化副作用）、838012（系统代理工具）。底层网关bundle的721810/722730为HTTP端点、576792为Anthropic路径拼接。仅静态证据，不是执行结果。

### 历史停止条件与独立实例要求

第三次能力复验已按批准的最小补齐集合执行一次，实际结果与证据强度见[验证记录](verification.md)。无论该次成败，能力探针不再追加权限或重跑；真实CCR集成若继续推进，须另定隔离机制与授权范围，在**单独准备并获授权的测试 CCR 实例**中进行。先验证自建文件/本地哨兵的明确权限拒绝、生产路径不落入放行树、最小配置和自有child的监听socket归属，再执行合成请求。任何条件不满足即停，不裸跑、不读生产材料、不操作现用服务。真实验收必须覆盖不匹配provider不变、两个transform分别与组合启用、body实际到达自有mock及无正文捕获；仅验证完成后再标记实测版本。

撤销原则：移除测试实例中本插件的注册；保留原始配置的恢复点。是否必须重启由宿主版本决定。此工具集不执行这些步骤，不更改任何现用实例。

## Doctor 格式与资源上限

- 配置库：`app_config(key,value_json)`，`key='default'`，值为 JSON object；profile 为 `profile.profiles[]` 中唯一 `name='code'`。
- settings：JSON object 的 `env`；wrapper校验仅接受空行、注释、ENV_FIELDS中字段的独立字面量数字`export`。其它行（包括不相关命令、exec、多行条件、heredoc、函数、续行）使整项unsupported/FAIL。并非完整shell解析器，常见真实wrapper可能不受支持；不会为了通过检查而执行或修改它。
- usage：`usage_events(created_at,model,provider,status_code)`；时间由 SQLite `julianday` 解释，过去24小时，排除未来数据。模型精确匹配，provider 精确比较。
- JSON/wrapper 最大 2 MiB，源数据库最大 128 MiB，usage 最多 100000 行；超过上限报 FAIL，不静默抽样。
- 源数据库有 WAL/SHM/journal 即拒绝。未出现旁文件不保证外部写入永远不存在；仅支持安静输入，读取期修改/变化只做尽力检测，不是事务备份。
- 查询只在私有临时副本执行，`mode=ro&immutable=1`、`query_only=ON`、禁 trusted schema，并设置 VM 步数预算。拒绝视图、虚表与生成列；Python 支持 `setlimit` 时另限 SQLite 值长度为 2 MiB，旧 Python 仍可能先读取较大的普通存储值（上界为源库限制），不应拿它处理敌对数据库。
- 默认不读 usage、不联网、不执行外部程序。`--health` 禁代理、重定向，3 秒 socket 超时和 8192 字节回复上限；并非对慢速分段响应的严格总耗时保证。
- `--expected-version` 仅比对路径名/父目录名，不执行二进制，因此不是二进制版本认证。默认跳过。

权限检查只告警输入文件 group/world 访问位或不同 owner，不进行全目录 ACL/父路径信任审计，不修改权限。最终组件软链接拒绝；不能据此推断整个路径树已防篡改。

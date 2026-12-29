# 排错与安全复现

## 先定位异常发生在哪一步

先运行 `node bin/ccr-compat.mjs --lang zh` 查看合成故障的三条提示，再运行[正常对照示例](diagnostics.md)。两者都不需要提供本机配置。

- `IMAGE_AS_TEXT` 表示工具文本出现疑似图像数据。先检查适配器转换，再决定是否要移除或移动图片。
- `FOLLOWUP_BEFORE_RESULT` 表示提问或图片排在对应结果之前。先比较原生路径。若只有某条 Responses 路由受影响，可为该服务商单独试用 [split-tool-followups](compatibility.md#split-tool-followups)。示例还开启了移图，纯文本场景只需拆分。
- `UNANSWERED_CALL` 也会出现在尚未结束的合法回合。先确认是否截断或分批回传，再判断是否适用回合修复。
- 若路由或版本变化后出现新异常，清空该插件的 `providers` 停用所有处理。只撤销拆分时保留其余已明确选择的项。`transforms` 置空会使用历史默认组合，请勿用它停用插件。

## 工具媒体导致请求异常

症状可能是少量截图后 token 数异常、超上下文或网关请求被拒绝。先确认该上游是否将 `tool_result` 媒体错误编码为文本；不要把任何 400 都归因于图片，也不要用本工具隐蔽更换模型。

先用 `node examples/compare-image-modes.mjs` 核对请求结构。如果上游会把工具图片错误编码成文本，且任务不需要图片，可按 provider 选择 `strip-tool-images`。如果上游只能读取用户消息图片，在确认图片可信且可外发后，可单独评估 `lift-tool-images`。两者不可同时启用。请勿用生产截图或真实会话做公开复现。

## 并行工具中间状态被拒绝

症状可能是上游要求每条 function call 都有对应 output，而客户端此次只回传部分结果。`fix-partial-tool-rounds` 按请求历史的 ID 配对，临时略去未完成调用。并不修复所有消息次序问题；先用合成消息复现，再在隔离测试实例验证。

## Doctor FAIL / SKIP

| 检查 | 常见原因 | 下一步 |
| --- | --- | --- |
| `config` FAIL | 缺文件、损坏、schema不同、超大小、活跃旁文件 | 在仓库外准备安静的一致备份，核对版本/结构；不要删生产 WAL |
| `settings` FAIL | 非 JSON object、软链接、文件过大 | 本地核对输入，禁止直接上传原件 |
| `env-drift` FAIL | 三处静态字段不同、重复 profile、动态 wrapper | 手动核对少数字段；工具不自动改配置 |
| `routing` FAIL | usage schema不支持、活跃数据库或查询超预算 | 使用受支持、安静的独立备份，不裁剪原库 |
| `routing` WARN | 无匹配数据、记录provider不符、5xx | 只是一条线索，不能证明实际执行模型 |
| `health` SKIP | 默认不联网 | 需要时显式 `--health`；默认跳过正常 |
| `health-*` FAIL | 无监听、状态不符、超时/超限 | 自行核对服务；工具不 restart/kill |
| `permissions` WARN | 输入可被组/其他用户访问，或owner不同 | 按本机政策手动核查；不在此工具自动 chmod |

网关运行时可能持有 `config.sqlite` 的 WAL 旁文件。Doctor 会主动拒绝读取，不应据此判断数据库已损坏。请通过 `--ccr-dir` 指向独立、一致且无活动旁文件的备份，勿删除生产 WAL。仅核对宿主版本可使用 README 中的 `--metadata-only`，无需停服务。

## Issue 最小信息

```text
工具版本：
系统 / Node / Python：
使用的功能：
是否合成输入：是
期望：
实际：
退出码：
脱敏后的 PASS/WARN/FAIL/SKIP 汇总：
```

不上传凭据、原数据库、真实模型请求、会话、完整日志/环境或个人路径。用 `example-provider/example-model` 替换实际路由；敏感漏洞按 SECURITY.md 联系私密渠道。

## 本地发布门禁

```bash
bash scripts/test.sh
python3 -I scripts/check_public_content.py
```

扫描只输出路径、行号、规则；不回显命中值。未发现问题不代表没有秘密，仍须人工审查最终文件、许可证与 Git 历史。

维护者必须分开描述：离线算法验证、真实宿主加载验证、独立审查、远端 CI。任一未做就明确写未做，不能合并成“全部验证通过”。

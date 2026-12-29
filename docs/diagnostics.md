# Offline request diagnostics · 离线请求诊断

Run from the repository root with Node.js 20+. The first example deliberately reproduces three warnings. The second verifies the **same synthetic image** after a tool output, ahead of the question. Both work without CCR, a key, a model, downloads or package installation.

在仓库根目录用 Node.js 20+ 运行。第一条演示异常，第二条用同一张合成图片演示调整后的顺序。无需启动 CCR 或提供密钥。

```bash
node bin/ccr-compat.mjs --lang zh
node bin/ccr-compat.mjs --before examples/compat-before.json \
  --input examples/compat-ordered.json --lang zh --strict
```

| Example / 示例 | Tool text / 工具文本 | Images / 图片 | Result / 结果 |
| --- | ---: | --- | --- |
| [Original / 原始](../examples/compat-before.json) | 0 B | 1 tool | One paired call and result |
| [Failure / 故障](../examples/compat-after.json) | 172 B | 0 structured | `FOLLOWUP_BEFORE_RESULT`, `IMAGE_AS_TEXT`, `IMAGES_LOST` |
| [Ordered / 已调整](../examples/compat-ordered.json) | 39 B | 1 user | `PASS` with `IMAGE_TO_USER` info |

The byte count covers **tool-result text** only. It excludes actual image bytes, user content and other request fields. It cannot estimate model usage, billing or image quality. These are synthetic fragments for structural comparison.

字节数只统计结果里的文本。图片本体、提问和其他请求字段另计，不能据此估算 token 或费用。合成示例只展示消息结构，请勿直接发给服务商。

## Check your own example · 检查自己的样例

Use a synthetic reproduction whenever possible. If a local comparison needs real structure, make private redacted copies outside the checkout. Remove credentials, session identifiers, personal text and images. Use the same replacement for corresponding IDs and images in both copies. Avoid enabling production body capture. Never upload the inputs.

尽量使用合成复现。确需对照时，在仓库外保留脱敏副本，去除认证信息、会话标识、私人文字和图片。两份输入中对应的调用 ID 和图片请用相同的替代值。不要为了排查而开启生产报文记录，也不要上传输入文件。

```bash
node bin/ccr-compat.mjs --input examples/compat-after.json --json
node bin/ccr-compat.mjs --input - --before examples/compat-before.json \
  --strict --json < examples/compat-ordered.json
node bin/ccr-compat.mjs --help
```

- `--input` selects the current request. `--before` enables comparisons with an earlier one. With neither option, the only inputs are the two synthetic failure fixtures. One path may be `-` for stdin. The checker reads complete files and never fetches image URLs.
- `--input` 指当前请求，`--before` 指转换前的对照请求。两项都省略时只读仓库内的合成故障样例。最多一项可以用 `-` 从标准输入读取。完整请求优先，工具不会下载任何图片。
- Each file must contain one UTF-8 JSON object, up to 8 MiB, with exactly one nonempty array named `messages`, `input` or `contents`. Up to 50,000 visited items per request. File inputs must be regular files with a non-symlink final component. Use trusted parent directories. No log envelopes, JSONL, incremental streams or response objects.
- 每份输入须是单个 UTF-8 JSON 对象，最大 8 MiB。`messages`、`input`、`contents` 三者只提供一个非空数组。每份最多访问 50,000 项。使用可信目录中的普通文件，末级软链接会被拒绝。请先取出请求体，日志外壳、JSONL、流式增量和响应体不适用。
- `--json` emits a schema 1 summary with fixed labels, counts and findings. Image identities are compared in memory. IDs, text, references, digests, user paths and credentials stay out of the report. `--lang zh` changes the human-readable output.
- `--json` 输出固定字段、计数和诊断码。图片标识只在内存中比较，结果不回显原文、路径、ID、引用、摘要或凭据。`--lang zh` 选择中文提示。

| Exit / 退出码 | Meaning / 含义 |
| --- | --- |
| `0` | Completed. Inspect `status` unless using `--strict`. 默认包含有警告的情况，请检查状态 |
| `1` | At least one `WARN` with `--strict`. 严格模式下存在警告 |
| `2` | Invalid arguments, file, request root or limits. 输入无效或超限，不返回局部成功 |

## Reading the result · 如何解读

The checker recognizes common tool turns in Anthropic Messages, OpenAI Chat Completions and Responses, Gemini Generate Content and Interactions. It checks a subset of the structures observed in the fixtures. Protocol-specific extensions and missing identifiers may prevent comparison. A `PASS` only means there were no warnings for the inspected fields.

支持上述五种格式的常见工具回合。只检查可识别的字段。`PASS` 仅表示所检查的结构未触发警告，无法证明上游接受请求或模型看到了图片。

| Code | Check / 排查方向 |
| --- | --- |
| `IMAGE_AS_TEXT`, `LARGE_TOOL_TEXT` | Look for encoded media or over 128 KiB of text in one result. 图片特征为启发式，文档示例也可能触发 |
| `FOLLOWUP_BEFORE_RESULT` | A question or attachment arrived before a pending call's result. 按受影响的调用计数，请先核对实际转换顺序 |
| `UNANSWERED_CALL`, `ORPHAN_RESULT`, `DUPLICATE_CALL`, `MISSING_ID` | Review the full batch, including unfinished calls. 合法的未完成回合也可能触发，勿盲目删调用 |
| `NO_TOOL_ROUND`, `UNSUPPORTED_BLOCK`, `REFERENCE_INCOMPLETE` | Supply complete recognizable turns. 计数可能不完整，对照输入也需核对 |
| `IMAGES_LOST`, `IMAGES_ADDED`, `IMAGE_CHANGED` | Compare structured image count and identity. 图片重编码、显式移除或引用变化也会触发 |
| `IMAGE_CONTEXT_CHANGED` | Same set, different order or tool association. 检查并行工具是否拿错图片 |
| `IMAGE_TO_USER` | Informational. Confirm the new context and permission to send. 图片进入用户层，请确认可信且可外发 |
| `TOOL_IDS_CHANGED`, `ERROR_FLAG_MISSING` | Inspect remapping, intentional removal and error conversion. 核对调用、结果和错误语义 |

With a pair, warnings describe the **current** request and changes relative to the earlier one. The earlier request supplies reference counts, image identities, tool IDs and explicit errors. Run it separately with `--input` to see its own warnings. Content equality, URL targets, arbitrary metadata and semantic correctness are outside the comparison.

对照模式以当前请求为主。若要查看原请求自身的全部警告，请再用 `--input` 单独检查原请求。工具不判断 URL 背后的图片内容、业务含义或任意元数据。遇到提前追问时，请先读[启用条件与撤销方式](compatibility.md#split-tool-followups)，再用[隔离验证](isolated-host.md)核对指定版本的行为。

# Isolated CCR 3.1.6 integration · 隔离集成测试

**Optional.** The normal `bash scripts/test.sh` suite and CI run offline without starting Docker or CCR. This separate test runs the real CCR 3.1.6 CLI and gateway in a disposable Linux container. All inputs, a temporary access token, and the upstream are synthetic. The external provider, its vision capabilities and billing remain untested.

**按需运行。** 常规离线测试和 CI 仅测试防护逻辑。此处另起一次性 Linux 容器，在里面使用真实 CCR 3.1.6、自建模拟上游、临时凭据和合成消息。它不连接现用服务，不读取个人配置。macOS 旧探针仍暂停。

## What was exercised · 覆盖范围

`Synthetic Messages client → CCR gateway → plugin selection → adapter → loopback mock → client`

| Mock route | Cases | Assertions |
| --- | ---: | --- |
| `/v1/responses` | 11 | Unmatched image and partial controls, lift, strip, text split, partial repair alone and in combinations, ordered single and parallel images, simulated SSE |
| `/v1/chat/completions` | 2 | Native image handling and explicit lift for parallel results |
| `/v1/messages` | 1 | Lifted image on a Messages upstream |

The mock checks endpoint, IDs, output markers, ordering and the bytes of distinct generated PNGs. A parallel sample has three tool images and one existing user upload. The streaming case returns two text deltas, checks the assembled client text and requires both start and stop events. There is one mock request per case. The fixture accepts expected control warnings. A successful control therefore confirms a reproduced problem.

模拟上游在收到请求后核对路径、调用与结果 ID、占位文字、先后顺序和图片字节。并行样例带三张工具图片与一张原有用户图。流式样例返回两段增量并检查客户端拼接后的文本及开始、结束事件。每组只允许命中模拟上游一次。对照组通过意味着按预期复现了异常，不能把 14 组通过解释为每种配置都正确。

On the tested **Linux ARM64, Node 24.24.0** path, CCR could move the image even when the plugin did nothing. In Responses the converted user content could precede the matching tool output. Lift alone retained the image and still exhibited that order. With lift and split, the outputs arrived first. Other CCR builds, routes and providers may differ.

实测环境是 **Linux ARM64、Node 24.24.0**。未匹配插件时也观察到了 CCR 原生移图。Responses 路径会出现用户内容提前，单开移图仍能复现。明确选择移图和拆分后，测试请求先到工具结果，再到图片及追问。不能外推到其他版本或上游。脚本包含 x64 校验值，尚未实机验证该架构。

## Reproduce · 复现步骤

Review [the controller](../tests/isolated/run.py) and [the fixture](../tests/isolated/fixture.mjs) from a trusted checkout first. Use Python 3.9+ on a Unix host and a **trusted local** Docker engine running Linux containers. Docker access is sensitive. Do not run this check on a shared or production daemon. Keep dependency archives in a private temporary directory outside the checkout.

先复核上述代码。只使用获准的本地测试引擎及可信代码，勿在共享或生产引擎上执行。依赖包放在仓库外。以下准备步骤需要网络，可在别处完成。运行器本身不会下载或安装依赖。

### 1. Prepare pinned inputs separately · 单独准备固定版本

The following example is for an ARM64 engine. For Linux amd64 use `arch=x64`. The image must be available to the same engine as the explicit socket used below. If using Docker Desktop or another VM, use the architecture of its Linux engine.

```bash
arch=arm64
artifacts="$(mktemp -d)"
image=node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
docker pull "$image"
(
  cd "$artifacts" || exit 1
  npm pack --ignore-scripts @musistudio/claude-code-router@3.1.6 \
    better-sqlite3@12.11.1 bindings@1.5.0 file-uri-to-path@1.0.0 \
    node-forge@1.4.5 undici@7.30.5
  gh release download v12.11.1 --repo WiseLibs/better-sqlite3 \
    --pattern "better-sqlite3-v12.11.1-node-v137-linux-$arch.tar.gz"
)
```

The [native archive](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.11.1) matches the container's Node ABI. Seven SHA-256 values are checked on the exact bytes before reading each archive. A failed digest check is a stop condition. Do not substitute an unpinned variant or relax a check.

### 2. Verify without Docker · 离线校验

```bash
python3 -IB tests/isolated/run.py --check-artifacts "$arch" --artifacts "$artifacts"
```

`PASS artifacts only` means the pinned files and three source paths were accepted. This step never calls Docker. It does not establish host compatibility.

### 3. Run once with explicit opt-in · 明确指定本地测试引擎

Replace the socket placeholder with the absolute path of the trusted local Unix socket. Use the real socket path instead of a symlink. The controller ignores ambient Docker contexts, proxy variables and stored CLI credentials.

```bash
python3 -IB tests/isolated/run.py --allow-isolated-host \
  --docker-socket /absolute/path/to/docker.sock --artifacts "$artifacts"
```

Success requires the 14 fixed markers **and** `PASS shutdown and container removal`. A block, exception, timeout or incomplete cleanup exits nonzero. The cached Docker image and the archive directory remain available to their owner for reuse.

## Isolation and cleanup · 隔离与清理

- No host bind mounts, published ports, Docker socket in the container or external network. The root filesystem is read-only. Private tmpfs mounts hold the fixture and temporary files. The container runs as UID 1000 with dropped capabilities and limited memory, CPU and processes.
- Three local files travel over stdin with a selection of pinned runtime files. Only the plugin, diagnostic module and synthetic fixture enter from the checkout. No other project files or user settings are mounted.
- Before starting CCR the fixture checks mount and privilege state, denied root writes and a failed route to a documentation-only address. Before sending requests it confirms ownership of loopback listeners by the mock, CCR process and CCR child. Unexpected responses or requests fail the test.
- The controller only prints fixed outcomes. The gateway is asked to disable body capture. The child streams are discarded. All runtime state remains disposable. The runner removes its own container by random name, matching label and ID, and checks removal. If the daemon becomes unavailable or the controller is force-killed, verify cleanup on the test engine before retrying. Never prune unrelated resources.

运行器不会挂载宿主目录或发布端口。只通过标准输入传送校验过的运行时文件、插件、诊断模块和测试脚本。启动前检查只读根目录、写入被拒、外部地址不可达、临时文件系统和权限限制。发请求前核对回环监听进程归属。测试只输出固定结果，关闭请求正文记录，丢弃 CCR 的标准输出和错误输出。回收时限定随机容器名、标签和完整 ID。若引擎掉线或进程被强制结束，请核对该次测试容器，勿批量清理引擎。

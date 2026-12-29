"""Opt-in, synthetic CCR integration in a disposable Linux container.

Use a trusted local Docker engine. This file never pulls an image, installs a
package, runs CCR on the host, mounts the checkout, or contacts an upstream.
"""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
MIB = 1024 * 1024
IMAGE = "node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202"
ARCHIVES = {
    "ccr": ("musistudio-claude-code-router-3.1.6.tgz", "5fcf5ce431d450aee7fad5296da8007b517668b92f1a1dcaf7c4d28f08e2ec52"),
    "better-sqlite3": ("better-sqlite3-12.11.1.tgz", "ebf0ed75a7a59dbcb3b24bbd014ef49d9f15bc328e4adcbf516f2a8fadfa2835"),
    "bindings": ("bindings-1.5.0.tgz", "d77781178c5bd89a91b1f6c5556acd511b1b5927eb13e2ad8189cac29eeb0907"),
    "file-uri-to-path": ("file-uri-to-path-1.0.0.tgz", "5440cdf67e75ab96f36a6be63c1d4c3d54255b1d0970273710fecfebfab06fb3"),
    "node-forge": ("node-forge-1.4.5.tgz", "ffd1a5bb495774d88599c229b8d8b535f52a37cf432b0d54993d97c3c1ad3fc7"),
    "undici": ("undici-7.30.5.tgz", "2c7b9c881bda55177dce0a28b247ab9ec83f992fcc166f022b5840cf31403296"),
}
NATIVE = {
    "arm64": "60da4cbe1b1714c8db62f2ee71a9928cde5303dab57bde14c02debd12a784439",
    "x64": "99c43785639d5d3690c396ba245ee680ac8b469a46b19233a3546f0eb7f8e312",
}
SOURCES = ("plugins/tool-result-compat/index.mjs", "scripts/compat.mjs", "tests/isolated/fixture.mjs")
CHECKS = (
    "isolation", "listeners", "control-image", "control-partial", "lift-image", "strip-image", "split-text",
    "repair-partial", "compact-partial", "complete-partial", "ordered-image",
    "ordered-parallel", "ordered-stream", "nativechat-image", "chat-parallel", "messages-image", "shutdown",
)
TMPFS = {
    "/lab": "rw,exec,nosuid,nodev,uid=1000,gid=1000,size=180m,mode=0700",
    "/tmp": "rw,noexec,nosuid,nodev,uid=1000,gid=1000,size=48m,mode=0700",
}


class Blocked(Exception):
    """Only fixed local errors and our own random container name may be displayed."""


def require(ok, message):
    if not ok:
        raise Blocked(message)


def read_file(path, limit, digest=None):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as src:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, "file type or size")
            data = src.read(limit + 1)
            require(len(data) == info.st_size, "file changed")
    except OSError:
        raise Blocked("missing or unreadable file") from None
    if digest:
        require(hashlib.sha256(data).hexdigest() == digest, "artifact digest mismatch")
    return data


def pack(stream, artifacts, arch):
    """Repackage verified bytes, ignoring permissions, links, owners and archive paths."""
    require(arch in NATIVE, "unsupported architecture")
    names = set()
    size = 0
    with tarfile.open(fileobj=stream, mode="w") as target:
        def add(name, data):
            nonlocal size
            size += len(data)
            item = PurePosixPath(name)
            require(not item.is_absolute() and ".." not in item.parts and str(item) == name
                    and name not in names and len(names) < 1000 and size <= 70 * MIB, "transfer limit or path")
            names.add(name)
            entry = tarfile.TarInfo(name)
            entry.mode, entry.uid, entry.gid, entry.size = 0o600, 1000, 1000, len(data)
            target.addfile(entry, io.BytesIO(data))

        for key, (filename, digest) in ARCHIVES.items():
            data = read_file(artifacts / filename, 12 * MIB, digest)
            prefix = "ccr/" if key == "ccr" else "ccr/node_modules/" + key + "/"
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as pkg:
                for member in pkg:
                    if not member.isfile() or not member.name.startswith("package/"):
                        continue
                    name = member.name[8:]
                    code = name.startswith("dist/") if key == "ccr" else name.endswith(".js")
                    if code or name == "package.json":
                        require(member.size <= 33 * MIB, "artifact member size")
                        add(prefix + name, pkg.extractfile(member).read())
        native = "better-sqlite3-v12.11.1-node-v137-linux-" + arch + ".tar.gz"
        data = read_file(artifacts / native, 3 * MIB, NATIVE[arch])
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as pkg:
            member = pkg.getmember("build/Release/better_sqlite3.node")
            require(member.isfile() and member.size <= 12 * MIB, "native member")
            add("ccr/node_modules/better-sqlite3/" + member.name, pkg.extractfile(member).read())
        for rel in SOURCES:
            path = ROOT / rel
            require(path.resolve() == path, "linked fixture")
            add("toolkit/" + rel, read_file(path, MIB))
    stream.seek(0)


def create_args(name):
    return [
        "create", "-i", "--init", "--name", name, "--label", "qa.nonce=" + name, "--pull=never",
        "--user", "1000:1000", "--network", "none", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true", "--pids-limit", "96", "--cpus", "0.65",
        "--memory", "540m", "--memory-swap", "540m", "--log-driver", "none",
        *(v for key, spec in TMPFS.items() for v in ("--tmpfs", key + ":" + spec)),
        "--env", "HOME=/lab/home", "--env", "LANG=C.UTF-8", "--env", "NODE_ENV=test",
        "--entrypoint", "/bin/sh", IMAGE, "-c",
        "set -eu; umask 077; cd /lab; tar -xf -; exec node /lab/toolkit/tests/isolated/fixture.mjs",
    ]


def check_meta(info, name, cid):
    h, c = info["HostConfig"], info["Config"]
    require(info["Id"] == cid and info["Name"] == "/" + name and c["Labels"]["qa.nonce"] == name
            and c["Image"] == IMAGE and info["State"]["Status"] == "created", "container identity")
    require(h["NetworkMode"] == "none" and not h["PortBindings"] and not h["PublishAllPorts"]
            and not h["Binds"] and not h.get("VolumesFrom") and not info["Mounts"]
            and not h.get("Devices") and not h.get("DeviceRequests") and not h.get("PidMode")
            and h["ReadonlyRootfs"] and h["Tmpfs"] == TMPFS, "container isolation")
    require(c["User"] == "1000:1000" and not h["Privileged"] and "ALL" in h["CapDrop"]
            and not h["CapAdd"] and "no-new-privileges:true" in h["SecurityOpt"]
            and h["LogConfig"]["Type"] == "none" and h["Init"] and h["PidsLimit"] == 96
            and h["Memory"] == h["MemorySwap"] == 540 * MIB and h["NanoCpus"] == 650000000,
            "container privileges or limits")


def docker_client(socket, config):
    require(socket.is_absolute() and socket.is_socket() and not socket.is_symlink()
            and socket.stat().st_uid in (0, os.getuid()), "expected an absolute local Docker socket")
    docker = shutil.which("docker")
    require(docker and os.path.isabs(docker), "Docker CLI unavailable")
    env = {"HOME": config, "DOCKER_CONFIG": config, "PATH": "/usr/local/bin:/usr/bin:/bin",
           "DOCKER_HOST": "unix://" + str(socket)}

    def run(*args, stdin=None, timeout=15):
        p = subprocess.run([docker, *args], env=env, timeout=timeout, capture_output=True,
                           stdin=subprocess.DEVNULL if stdin is None else stdin)
        if args[0] == "start":
            check_output(p.stdout)
        require(p.returncode == 0, "Docker " + args[0] + " failed")
        return p.stdout.strip()

    return run


def check_output(data):
    # Keep the terminal free of host exceptions, body data and Docker logs.
    lines = data.splitlines()
    for i, marker in enumerate(CHECKS):
        require(i < len(lines) and lines[i] == b"CHECK " + marker.encode(), "fixture step " + marker)
    require(len(lines) == len(CHECKS), "unexpected fixture output")


def cleanup(run, name, cid):
    # Cover interruptions during create, even before Docker returned the ID.
    query = ("ps", "-aq", "--no-trunc", "--filter", "name=^/" + name + "$")
    try:
        found = run(*query, "--filter", "label=qa.nonce=" + name)
        if found:
            require(re.fullmatch(rb"[0-9a-f]{64}", found) and (cid is None or found == cid),
                    "container ownership")
            run("rm", "-f", found.decode())
        require(not run(*query), "remaining fixture")
    except (Blocked, OSError, subprocess.SubprocessError, KeyboardInterrupt):
        raise Blocked("cleanup unconfirmed, inspect only " + name) from None


def run_fixture(run, stream):
    name = "ccr-toolkit-lab-" + secrets.token_hex(12)
    cid = None
    try:
        created = run(*create_args(name))
        require(re.fullmatch(rb"[0-9a-f]{64}", created), "container ID")
        cid = created
        key = cid.decode()
        info = json.loads(run("container", "inspect", key))[0]
        check_meta(info, name, key)
        run("start", "-ai", key, stdin=stream, timeout=75)
        state = json.loads(run("container", "inspect", "--format", "{{json .State}}", key))
        require(state["Status"] == "exited" and state["ExitCode"] == 0 and not state["OOMKilled"],
                "container exit state")
    finally:
        cleanup(run, name, cid)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Blocked("invalid arguments, see --help")


def main(args):
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--artifacts", type=Path, required=True, help="directory of pre-fetched pinned files")
    parser.add_argument("--docker-socket", type=Path, help="absolute local Unix socket, never a TCP context")
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--allow-isolated-host", action="store_true", help="create, run and remove one fixture")
    modes.add_argument("--check-artifacts", choices=NATIVE, help="verify local files only, no Docker access")
    options = parser.parse_args(args)
    require(bool(options.docker_socket) == options.allow_isolated_host, "check mode and socket")
    require(options.artifacts.is_dir(), "missing artifact directory")
    with tempfile.TemporaryFile() as stream:
        if options.check_artifacts:
            pack(stream, options.artifacts, options.check_artifacts)
            print("PASS artifacts only")
            return
        with tempfile.TemporaryDirectory() as config:
            run = docker_client(options.docker_socket, config)
            target = run("version", "--format", "{{.Server.Os}}/{{.Server.Arch}}")
            arch = {b"linux/arm64": "arm64", b"linux/amd64": "x64"}.get(target)
            require(arch, "expected a Linux arm64 or amd64 engine")
            pack(stream, options.artifacts, arch)
            run_fixture(run, stream)
            print("PASS pinned artifacts, isolation and owned listeners")
            for name in CHECKS[2:-1]:
                print("PASS " + name)
            print("PASS shutdown and container removal")


def interrupted(*_):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    try:
        main(sys.argv[1:])
    except Blocked as error:
        sys.exit("BLOCKED " + str(error))
    except (OSError, ValueError, IndexError, TypeError, KeyError, tarfile.TarError,
            subprocess.SubprocessError, KeyboardInterrupt):
        sys.exit("BLOCKED invalid inputs, interruption or Docker failure")

"""Offline guards only. No Docker command or CCR instance is invoked."""
import contextlib
from copy import deepcopy
import importlib.util
import io
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


RUN = Path(__file__).resolve().parent / "isolated" / "run.py"
spec = importlib.util.spec_from_file_location("isolated", RUN)
lab = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(lab)

CID, NAME = "5" * 64, "test-fixture"


def metadata(name=NAME):
    return {
        "Id": CID, "Name": "/" + name, "Mounts": [], "State": {"Status": "created"},
        "Config": {"Labels": {"qa.nonce": name}, "Image": lab.IMAGE, "User": "1000:1000"},
        "HostConfig": {
            "NetworkMode": "none", "PortBindings": {}, "PublishAllPorts": False, "Binds": [],
            "ReadonlyRootfs": True, "Tmpfs": deepcopy(lab.TMPFS), "Privileged": False,
            "CapDrop": ["ALL"], "CapAdd": [], "SecurityOpt": ["no-new-privileges:true"],
            "LogConfig": {"Type": "none"}, "Init": True, "PidsLimit": 96, "NanoCpus": 650000000,
            "Memory": 540 * lab.MIB, "MemorySwap": 540 * lab.MIB,
        },
    }


class Guards(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)

    def test_explicit_opt_in_and_socket_required(self):
        base = ["--artifacts", str(self.folder)]
        for args in ([], base, base + ["--allow-isolated-host"], base + ["--docker-socket", "/fake"],
                     base + ["--check-artifacts", "arm64", "--docker-socket", "/fake"],
                     base + ["--allow", "--docker-socket", "/fake"]):
            with patch.object(lab, "docker_client", side_effect=AssertionError):
                with self.assertRaises(lab.Blocked):
                    lab.main(args)

    def test_missing_artifact_or_wrong_hash_never_touches_docker(self):
        opts = ["--artifacts", str(self.folder), "--check-artifacts", "arm64"]
        with patch.object(lab, "docker_client", side_effect=AssertionError):
            with self.assertRaisesRegex(lab.Blocked, "unreadable"):
                lab.main(opts)
            (self.folder / lab.ARCHIVES["ccr"][0]).write_bytes(b"changed")
            with self.assertRaisesRegex(lab.Blocked, "digest"):
                lab.main(opts)

    def test_unsupported_architecture_stops_before_read(self):
        with self.assertRaisesRegex(lab.Blocked, "architecture"):
            lab.pack(io.BytesIO(), self.folder, "other")

    def test_files_must_be_ordinary_and_bounded(self):
        f = self.folder / "file"
        f.write_bytes(b"abc")
        link = self.folder / "linked"
        link.symlink_to(f)
        self.assertEqual(lab.read_file(f, 3), b"abc")
        for item, limit in [(f, 2), (link, 3), (self.folder, 100)]:
            with self.assertRaises(lab.Blocked):
                lab.read_file(item, limit)

    def test_socket_must_be_explicit_and_local(self):
        for item in (self.folder, Path("tcp://example.invalid"), self.folder / "no-socket"):
            with self.assertRaises(lab.Blocked):
                lab.docker_client(item, str(self.folder))

    def test_no_proxy_token_or_user_docker_config_in_child_environment(self):
        with socket.socket(socket.AF_UNIX) as sock:
            sock.bind(str(self.folder / "local"))
            with patch.object(lab.shutil, "which", return_value="/fake/docker"), \
                    patch.object(lab.subprocess, "run") as invoke:
                invoke.return_value = subprocess.CompletedProcess([], 0, b"ok", b"")
                run = lab.docker_client(self.folder / "local", str(self.folder))
                self.assertEqual(run("version"), b"ok")
                env = invoke.call_args.kwargs["env"]
                self.assertEqual(set(env), {"PATH", "HOME", "DOCKER_CONFIG", "DOCKER_HOST"})
                self.assertEqual(env["HOME"], str(self.folder))
                self.assertEqual(env["DOCKER_HOST"], "unix://" + str(self.folder / "local"))

    def test_launch_does_not_pull_publish_or_mount(self):
        cmd = lab.create_args(NAME)
        for option in ("--volume", "-v", "--mount", "--publish", "-p", "--privileged"):
            self.assertNotIn(option, cmd)
        self.assertIn("--pull=never", cmd)
        self.assertEqual(cmd[cmd.index("--network") + 1], "none")
        self.assertEqual(cmd[cmd.index("--user") + 1], "1000:1000")
        self.assertEqual(cmd.count("--tmpfs"), 2)
        self.assertRegex(lab.IMAGE, r"^node@sha256:[0-9a-f]{64}$")

    def test_unexpected_isolation_settings_are_rejected_before_start(self):
        lab.check_meta(metadata(), NAME, CID)
        for key, value in {
            "NetworkMode": "bridge", "PortBindings": {"80/tcp": [{}]}, "PublishAllPorts": True,
            "Binds": ["host"], "VolumesFrom": ["other"], "Tmpfs": {}, "ReadonlyRootfs": False,
            "CapDrop": [], "CapAdd": ["other"], "SecurityOpt": [], "Devices": ["device"],
            "DeviceRequests": ["device"], "PidMode": "host", "Privileged": True, "Init": False,
            "Memory": 0, "MemorySwap": -1, "NanoCpus": 0, "PidsLimit": 0, "LogConfig": {"Type": "json-file"},
        }.items():
            info = metadata()
            info["HostConfig"][key] = value
            with self.subTest(key=key), self.assertRaises(lab.Blocked):
                lab.check_meta(info, NAME, CID)

    def test_identity_and_user_are_checked(self):
        for key, value in [("Labels", {}), ("Image", "node"), ("User", "0:0")]:
            info = metadata()
            info["Config"][key] = value
            with self.assertRaises((lab.Blocked, KeyError)):
                lab.check_meta(info, NAME, CID)
        for key, value in [("Name", "/other"), ("Id", "x"), ("Mounts", ["host"])]:
            info = metadata()
            info[key] = value
            with self.assertRaises(lab.Blocked):
                lab.check_meta(info, NAME, CID)

    def test_only_complete_ordered_fixed_output_is_accepted(self):
        good = b"".join(b"CHECK " + k.encode() + b"\n" for k in lab.CHECKS)
        lab.check_output(good)
        for bad in (good + b"foreign", good[1:], good.split(b"CHECK shutdown")[0],
                    good.replace(b"control-image", b"lift-image")):
            with self.assertRaises(lab.Blocked) as caught:
                lab.check_output(bad)
            self.assertNotIn("foreign", str(caught.exception))

    def test_timeout_and_interrupt_still_remove_the_owned_id(self):
        for error in (subprocess.TimeoutExpired("fixture", 1), KeyboardInterrupt()):
            removed = []

            def run(*args, **kwargs):
                if args[0] == "create":
                    self.name = args[args.index("--name") + 1]
                    return CID.encode()
                if args[0] == "container":
                    return json.dumps([metadata(self.name)]).encode()
                if args[0] == "start":
                    raise error
                if args[0] == "ps":
                    self.assertIn("name=^/" + self.name + "$", args)
                    return b"" if removed else CID.encode()
                if args[0] == "rm":
                    removed.append(args[-1])
                    return b""
                raise AssertionError

            with self.assertRaises(type(error)), contextlib.redirect_stdout(io.StringIO()):
                lab.run_fixture(run, io.BytesIO())
            self.assertEqual(removed, [CID])

    def test_cleanup_rejects_different_or_multiple_ids(self):
        def run(*args):
            self.assertEqual(args[0], "ps")
            self.assertIn("label=qa.nonce=" + NAME, args)
            return result

        for result in (b"x", b"1" * 64, CID.encode() + b"\n" + CID.encode()):
            with self.assertRaisesRegex(lab.Blocked, "cleanup unconfirmed"):
                lab.cleanup(run, NAME, CID.encode())


if __name__ == "__main__":
    unittest.main()

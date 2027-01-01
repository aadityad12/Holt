"""Tests for the LaTeX compiler: its program, its systemd units and how they are installed.

The tests of LatexServiceTest talk to a real compiler. They run where HOLT_LATEX_SOCKET names
its socket (the "LaTeX compiler" job in CI, after deploy/tests/install-latex.sh) and are
skipped elsewhere: no other test here needs TeX.

    sudo -u holt env HOLT_LATEX_SOCKET=/run/holt-latex/sock \
      python3 -m unittest discover -s deploy/tests -p test_latex.py
"""

import importlib.machinery
import importlib.util
import json
import os
import re
import resource
import socket
import subprocess
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock

DEPLOY = Path(__file__).resolve().parent.parent
PROGRAM = DEPLOY / "files" / "holt-latex-compile"
CHECK = DEPLOY / "files" / "holt-latex-check"
SERVICE = DEPLOY / "systemd" / "holt-latex@.service"
SOCKET_UNIT = DEPLOY / "systemd" / "holt-latex.socket"
PROVISION = DEPLOY / "provision.sh"
VERIFY_BOUNDARY = DEPLOY / "verify-boundary.sh"
LIVE_SOCKET = os.environ.get("HOLT_LATEX_SOCKET")

LOADER = importlib.machinery.SourceFileLoader("holt_latex_compile", str(PROGRAM))
SPEC = importlib.util.spec_from_loader(LOADER.name, LOADER)
assert SPEC is not None
compiler = importlib.util.module_from_spec(SPEC)
sys.dont_write_bytecode = True
LOADER.exec_module(compiler)


def unit_settings(path: Path) -> dict[str, list[str]]:
    settings: dict[str, list[str]] = {}
    for line in path.read_text().splitlines():
        if "=" in line and not line.startswith("#"):
            key, value = line.split("=", 1)
            settings.setdefault(key, []).append(value)
    return settings


def document(body: str, preamble: str = "") -> str:
    return f"\\documentclass{{article}}\n{preamble}\\begin{{document}}\n{body}\n\\end{{document}}\n"


class ProgramTest(unittest.TestCase):
    def test_it_is_isolated_and_uses_no_shell(self) -> None:
        source = PROGRAM.read_text()
        self.assertEqual(source.splitlines()[0], "#!/usr/bin/python3 -I")
        for banned in ["os.system", "os.popen", "shell=True", "eval(", "exec(", "getoutput"]:
            self.assertNotIn(banned, source)
        self.assertIn('"-no-shell-escape"', source)

    def test_without_the_sandbox_it_refuses_and_compiles_nothing(self) -> None:
        text = document("Hello")
        header = json.dumps({"v": 1, "bytes": len(text), "synctex": False})
        for request in (header + "\n" + text, '{"v": 1, "probe": true}\n'):
            result = subprocess.run(
                [sys.executable, "-I", str(PROGRAM)],
                input=request, capture_output=True, text=True, check=False, timeout=30,
            )
            answer = json.loads(result.stdout)
            self.assertEqual((answer["ok"], answer["code"]), (False, "sandbox"), answer)
            self.assertNotIn("%PDF", result.stdout)

    def test_every_wall_that_is_missing_is_noticed(self) -> None:
        status = "NoNewPrivs:\t1\nSeccomp:\t2\nCapPrm:\t0\nCapEff:\t0\nCapBnd:\t0\nCapAmb:\t0\n"
        network = "Inter-|\n face |\n    lo: 0 0\n"
        walls = {
            "status": status,
            "network": network,
            "ids": (61000, 61000, 61000),
            "root": ["etc", "proc", "usr", "work"],
            "present": set(),
            "writable": set(),
            "read_only": os.ST_RDONLY,
            "mounted": True,
            "blocks": 16384,
            "limits": {resource.RLIMIT_FSIZE: 1, resource.RLIMIT_CORE: 0, resource.RLIMIT_CPU: 40},
        }

        def problem(**changes: object) -> str | None:
            world = {**walls, **changes}

            def fake_open(path: str, **_options: object):
                text = world["status"] if path.endswith("status") else world["network"]
                return mock.mock_open(read_data=text)()

            def listdir(path: str) -> list[str]:
                if path == "/":
                    return world["root"]
                if path in world["present"]:
                    return ["something"]
                if path == "/work":
                    return []
                raise FileNotFoundError

            with (
                mock.patch.object(compiler, "open", fake_open, create=True),
                mock.patch.object(compiler.os, "getresuid", lambda: world["ids"]),
                mock.patch.object(compiler.os, "getresgid", lambda: (61000,) * 3),
                mock.patch.object(compiler.os, "listdir", listdir),
                mock.patch.object(compiler.os, "access", lambda path, _mode: path in world["writable"]),
                mock.patch.object(compiler.os.path, "lexists", lambda path: path in world["present"]),
                mock.patch.object(compiler.os.path, "ismount", lambda _path: world["mounted"]),
                mock.patch.object(compiler.os, "statvfs", lambda _path: types.SimpleNamespace(
                    f_flag=world["read_only"], f_blocks=world["blocks"], f_frsize=4096)),
                mock.patch.object(compiler.resource, "getrlimit", lambda name: (0, world["limits"][name])),
            ):
                return compiler.sandbox_problem()

        self.assertIsNone(problem())
        infinite = {**walls["limits"], resource.RLIMIT_FSIZE: resource.RLIM_INFINITY}
        for name, changes in {
            "root": {"ids": (0, 0, 0)},
            "new privileges": {"status": status.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0")},
            "no filter": {"status": status.replace("Seccomp:\t2", "Seccomp:\t0")},
            "a capability": {"status": status.replace("CapBnd:\t0", "CapBnd:\t200000")},
            "a network": {"network": network + "  eth0: 0 0\n"},
            "the real root folder": {"root": ["etc", "home", "usr", "work"]},
            "Holt's data": {"present": {"/var/lib/holt"}},
            "a shell": {"present": {"/usr/bin/sh"}},
            "a writable root": {"read_only": 0},
            "shared memory": {"writable": {"/dev/shm"}},
            "no folder of its own": {"mounted": False},
            "an unlimited folder": {"blocks": 1 << 30},
            "a used folder": {"present": {"/work"}},
            "no file limit": {"limits": infinite},
        }.items():
            with self.subTest(name=name):
                self.assertIsNotNone(problem(**changes))

    def test_requests_are_checked(self) -> None:
        def read(data: bytes):
            reader, writer = os.pipe()
            try:
                os.write(writer, data)
                os.close(writer)
                return compiler.read_request(reader)
            finally:
                os.close(reader)

        self.assertEqual(read(b'{"v": 1, "bytes": 3, "synctex": true}\nabcdef'), (b"abc", True))
        self.assertIsNone(read(b'{"v": 1, "probe": true}\n'))
        for bad, code in {
            b"": "request",
            b"not json\n": "request",
            b"[" * 900 + b"\n": "request",
            b"x" * 5000: "request",
            b'{"v": 2, "bytes": 1, "synctex": true}\na': "request",
            b'{"v": 1, "bytes": -1, "synctex": true}\na': "request",
            b'{"v": 1, "bytes": true, "synctex": true}\na': "request",
            b'{"v": 1, "bytes": 1}\na': "request",
            b'{"v": 1, "bytes": 9, "synctex": true}\nshort': "request",
            b'{"v": 1, "bytes": 99999999, "synctex": true}\na': "limit",
        }.items():
            with self.subTest(bad=bad[:40]), self.assertRaises(compiler.Refused) as raised:
                read(bad)
            self.assertEqual(raised.exception.answer["code"], code)

    def test_only_plain_files_come_back_as_output(self) -> None:
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(compiler, "WORK", folder):
            work = Path(folder)
            (work / "secret").write_text("outside")
            (work / "main.pdf").symlink_to(work / "secret")
            os.mkfifo(work / "main.synctex.gz")
            self.assertIsNone(compiler.read_output("main.pdf", 100))
            self.assertIsNone(compiler.read_output("main.synctex.gz", 100))
            self.assertIsNone(compiler.read_output("missing", 100))
            self.assertEqual(compiler.read_output("secret", 100), b"outside")
            self.assertEqual(compiler.read_output("secret", 4, tail=True), b"side")
            with self.assertRaises(compiler.Refused):
                compiler.read_output("secret", 3)

    def test_errors_are_read_from_the_log(self) -> None:
        for log, expected in {
            "(./main.tex\n./main.tex:12: Undefined control sequence.\nl.12 \\foo\n":
                ("Undefined control sequence.", 12),
            "main.tex:3: LaTeX Error: File `x.sty' not found.\n": ("LaTeX Error: File `x.sty' not found.", 3),
            "/usr/share/texlive/a.sty:9: Bad thing\n": ("Bad thing", None),
            "!pdfTeX error: cannot open font\n": ("pdfTeX error: cannot open font", None),
            "./main.tex:5: Emergency stop.\n*** (job aborted, no legal \\end found)\n":
                ("The document ends without \\end{document}.", None),
            "nothing\n": (compiler.NO_MESSAGE, None),
            "main.tex:1: \x1b[31mred\x07" + "x" * 900 + "\n": (("[31mred " + "x" * 900)[:400], 1),
        }.items():
            with self.subTest(log=log[:50]):
                self.assertEqual(compiler.tex_error(log), expected)


class UnitTest(unittest.TestCase):
    def setUp(self) -> None:
        self.service = unit_settings(SERVICE)

    def test_the_service_has_every_wall(self) -> None:
        for key, value in {
            "DynamicUser": "yes",
            "NoNewPrivileges": "yes",
            "CapabilityBoundingSet": "",
            "RootDirectory": "/usr/local/lib/holt/latex-root",
            "ProtectSystem": "strict",
            "PrivateNetwork": "yes",
            "RestrictAddressFamilies": "none",
            "PrivateDevices": "yes",
            "PrivateUsers": "yes",
            "PrivateIPC": "yes",
            "ProtectProc": "invisible",
            "ProcSubset": "pid",
            "NoExecPaths": "/",
            "RestrictNamespaces": "yes",
            "RestrictSUIDSGID": "yes",
            "MemoryDenyWriteExecute": "yes",
            "SystemCallArchitectures": "native",
            "KillMode": "control-group",
            "KillSignal": "SIGKILL",
            "RuntimeMaxSec": "45",
            "MemoryMax": "512M",
            "MemorySwapMax": "0",
            "TasksMax": "8",
            "LimitFSIZE": "32M",
            "LimitCORE": "0",
        }.items():
            self.assertEqual(self.service.get(key), [value], key)
        self.assertEqual(self.service["SystemCallFilter"][0], "@system-service")
        self.assertIn("@privileged", self.service["SystemCallFilter"][1])
        # A user or group of Holt's here would open Holt's files to the document.
        for key in ("User", "Group", "SupplementaryGroups", "LoadCredential", "ReadWritePaths", "BindPaths"):
            self.assertNotIn(key, self.service)

    def test_only_python_tex_and_its_files_are_in_the_root(self) -> None:
        bound = " ".join(self.service["BindReadOnlyPaths"]).split()
        self.assertEqual(sorted(bound), sorted([
            "/usr/bin/python3", "/usr/bin/pdftex", "/usr/local/libexec/holt/holt-latex-compile",
            "/usr/lib", "/lib", "-/lib64",
            "/usr/share/texlive", "/usr/share/texmf", "/var/lib/texmf", "/etc/texmf",
        ]))
        self.assertEqual(
            self.service["TemporaryFileSystem"],
            ["/work:rw,nosuid,nodev,noexec,size=64M,nr_inodes=256,mode=1777"],
        )

    def test_the_program_stops_before_the_unit_does(self) -> None:
        self.assertLess(
            compiler.WALL_SECONDS + compiler.REQUEST_SECONDS, int(self.service["RuntimeMaxSec"][0])
        )

    def test_only_holt_can_connect(self) -> None:
        settings = unit_settings(SOCKET_UNIT)
        self.assertEqual(settings["ListenStream"], ["/run/holt-latex/sock"])
        self.assertEqual(settings["SocketMode"], ["0600"])
        self.assertEqual(settings["SocketUser"], ["holt"])
        self.assertEqual(settings["Accept"], ["yes"])
        self.assertEqual(settings["MaxConnections"], ["4"])


class ProvisionTest(unittest.TestCase):
    """step_latex run with stand-ins for what it changes."""

    def run_step(self, folder: Path, installed: bool = False, active: bool = False) -> list[str]:
        source = PROVISION.read_text()
        match = re.search(r"^step_latex\(\) \{\n.*?^\}\n", source, re.MULTILINE | re.DOTALL)
        assert match is not None
        script = f"""
set -euo pipefail
exec 3>&1
FILES_DIR={DEPLOY / "files"}
SYSTEMD_FILES_DIR={DEPLOY / "systemd"}
LATEX_UNIT_DIR={folder}
LATEX_PROGRAM={folder}/program
LATEX_CHECK={folder}/check
LATEX_PACKAGES=(texlive-latex-extra texlive-fonts-recommended cm-super)
NEED_APT_UPDATE=0
is_installed() {{ {"true" if installed else "false"}; }}
apt_update_if_needed() {{ echo "apt update"; }}
apt_get_install() {{ echo "apt install $*"; }}
changed() {{ echo changed; }}
refuse_symlink() {{ [[ ! -L $1 ]]; }}
ensure_dir() {{ echo "dir $*"; }}
ensure_file() {{ cmp -s "$1" "$2" || {{ cp "$1" "$2"; echo "file ${{2##*/}} $3 $4 $5"; }}; }}
systemctl() {{
  case $1 in is-active | is-enabled) return {0 if active else 1} ;; *) echo "systemctl $*" >&3 ;; esac
}}
{match.group(0)}
step_latex
"""
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.splitlines()

    def test_a_first_run_installs_and_starts_and_a_second_changes_nothing(self) -> None:
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            first = self.run_step(folder)
            self.assertIn(
                "apt install LaTeX (about 580 MB) --no-install-recommends texlive-latex-extra texlive-fonts-recommended cm-super", first
            )
            self.assertIn("dir /usr/local/lib/holt/latex-root root root 755", first)
            self.assertIn("file program root root 0755", first)
            self.assertIn("file holt-latex@.service root root 0644", first)
            self.assertIn("file holt-latex.socket root root 0644", first)
            self.assertLess(
                first.index("systemctl daemon-reload"), first.index("systemctl enable --now holt-latex.socket")
            )
            second = self.run_step(folder, installed=True, active=True)
            self.assertEqual([line for line in second if not line.startswith("dir ")], [])

    def test_a_changed_socket_unit_is_restarted(self) -> None:
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            self.run_step(folder)
            (folder / "holt-latex.socket").write_text("old")
            lines = self.run_step(folder, installed=True, active=True)
            self.assertIn("systemctl restart holt-latex.socket", lines)

    def test_the_step_runs(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("\nstep latex step_latex\n", source)
        self.assertIn("\nLATEX_PACKAGES=(texlive-latex-extra texlive-fonts-recommended cm-super)\n", source)


class VerifyBoundaryLatexTest(unittest.TestCase):
    """check_latex of verify-boundary.sh, with a stand-in for the compiler."""

    GOOD = {"plain": "pass pages=1", "read": "fail line=2", "shell": "fail line=2", "probe": "pass"}

    def run_check(self, installed: bool, answers: dict[str, str], present: tuple[str, ...] | None = None) -> list[str]:
        files = ("/etc/systemd/system/holt-latex.socket", "/usr/local/libexec/holt/holt-latex-compile", "/usr/local/bin/holt-latex-check") if present is None else present
        exists = "\n".join(f'    "test -e {path}") return 0 ;;' for path in files)
        text = VERIFY_BOUNDARY.read_text()
        block = text[text.index("# begin check_latex"):text.index("# end check_latex")]
        script = f"""
set -uo pipefail
pass() {{ printf 'PASS  %s\\n' "$1"; }}
fail() {{ printf 'FAIL  %s\\n' "$1"; }}
expect_fail() {{ local n=$1; shift; if "$@" >/dev/null 2>&1; then fail "$n"; else pass "$n"; fi; }}
as_agent_test() {{ return 1; }}
sudo() {{
  case "$*" in
    "systemctl is-active --quiet holt-latex.socket") return {0 if installed else 1} ;;
    "stat -c %a %U:%G /run/holt-latex/sock") echo "600 holt:holt" ;;
    "stat -c %F %a %U:%G "*) echo "regular file 755 root:root" ;;
{exists}
    *) return 1 ;;
  esac
}}
as_holt() {{
  [[ $1 == /usr/local/bin/holt-latex-check ]] || return 1
  if [[ ${{2:-}} == --probe ]]; then echo '{answers.get("probe", "")}'; return; fi
  local source
  source=$(cat)
  [[ $source == '\\documentclass{{article}}\\begin{{document}}'*'\\end{{document}}' ]] || return 1
  case $source in
    *'\\write18{{'*'\\errmessage{{blocked}}'*) echo '{answers.get("shell", "")}' ;;
    *'\\input{{/etc/passwd}}'*) echo '{answers.get("read", "")}' ;;
    *Hello*) echo '{answers.get("plain", "")}' ;;
  esac
}}
{block}
check_latex
"""
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(result.stderr, "")
        return result.stdout.splitlines()

    def failures(self, answers: dict[str, str], installed: bool = True, present: tuple[str, ...] | None = None) -> list[str]:
        return [line for line in self.run_check(installed, answers, present) if not line.startswith("PASS")]

    def test_a_good_box_passes(self) -> None:
        self.assertEqual(self.failures(self.GOOD), [])
        self.assertEqual(len(self.run_check(True, self.GOOD)), 9)
        self.assertIn("\n# end check_latex\ncheck_latex\n", VERIFY_BOUNDARY.read_text())

    def test_every_leak_fails(self) -> None:
        for name, answer in {
            "plain": "fail line=1",
            "read": "pass pages=1",
            "shell": "pass pages=1",
            "probe": 'fail reached=["open an AF_INET socket"]',
        }.items():
            with self.subTest(name=name):
                self.assertEqual(len(self.failures({**self.GOOD, name: answer})), 1)

    def test_a_compiler_that_refused_is_no_proof(self) -> None:
        self.assertEqual(len(self.failures(dict.fromkeys(self.GOOD, "unavailable"))), 4)
        self.assertEqual(len(self.failures({})), 4)

    def test_a_missing_compiler_fails(self) -> None:
        self.assertEqual(len(self.failures(self.GOOD, installed=False)), 1)

    def test_a_compiler_left_out_on_purpose_is_skipped(self) -> None:
        self.assertEqual(self.run_check(False, {}, present=()), ["SKIP  the LaTeX compiler is not installed"])

    def test_any_part_of_it_left_means_it_is_checked(self) -> None:
        for path in ("/etc/systemd/system/holt-latex.socket", "/usr/local/libexec/holt/holt-latex-compile", "/usr/local/bin/holt-latex-check"):
            with self.subTest(path=path):
                self.assertEqual(self.failures(self.GOOD, installed=False, present=(path,)), ["FAIL  the LaTeX compiler's socket is active"])


class CheckCommandTest(unittest.TestCase):
    """holt-latex-check against a stand-in for the compiler."""

    def check(self, answer: bytes | None, *arguments: str, source: bytes = b"secret text") -> tuple[int, str, bytes]:
        received = b""
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "sock")
            program = os.path.join(folder, "check")
            Path(program).write_text(CHECK.read_text().replace("/run/holt-latex/sock", path))
            server = socket.socket(socket.AF_UNIX)
            self.addCleanup(server.close)
            if answer is not None:
                server.bind(path)
                server.listen()
            process = subprocess.Popen(
                [sys.executable, "-I", program, *arguments],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            assert process.stdin is not None
            process.stdin.write(source)
            process.stdin.close()
            process.stdin = None
            if answer is not None:
                server.settimeout(20)
                connection, _ = server.accept()
                with connection:
                    received = connection.recv(65536)
                    connection.sendall(answer)
            output, errors = process.communicate(timeout=30)
            self.assertEqual(errors, b"")
            return process.returncode, output.decode(), received

    def test_it_says_only_how_it_went(self) -> None:
        for answer, expected in {
            b'{"ok": true, "pages": 2, "passes": 1, "pdf_bytes": 3, "synctex_bytes": 0}\nPDF': (0, "pass pages=2\n"),
            b'{"ok": false, "code": "tex", "message": "secret text", "line": 7}\n': (1, "fail line=7\n"),
            b'{"ok": false, "code": "timeout", "message": "x", "line": null}\n': (1, "fail line=unknown\n"),
            b'{"ok": false, "code": "sandbox", "message": "x", "line": null}\n': (2, "unavailable\n"),
            b"not json\n": (2, "unavailable\n"),
            b"": (2, "unavailable\n"),
        }.items():
            with self.subTest(answer=answer):
                self.assertEqual(self.check(answer)[:2], expected)
        self.assertEqual(self.check(None)[:2], (2, "unavailable\n"))

    def test_it_sends_the_document_or_the_probe(self) -> None:
        good = b'{"ok": true, "pages": 1, "passes": 1, "pdf_bytes": 0, "synctex_bytes": 0}\n'
        self.assertEqual(self.check(good)[2], b'{"v": 1, "bytes": 11, "synctex": false}\nsecret text')
        self.assertEqual(
            self.check(b'{"ok": true, "probe": []}\n', "--probe"), (0, "pass\n", b'{"v": 1, "probe": true}\n')
        )
        code, output, _ = self.check(b'{"ok": true, "probe": ["read /etc/passwd"]}\n', "--probe")
        self.assertEqual((code, output), (1, 'fail reached=["read /etc/passwd"]\n'))


@unittest.skipUnless(LIVE_SOCKET, "HOLT_LATEX_SOCKET does not name a compiler")
class LatexServiceTest(unittest.TestCase):
    """Documents against the real compiler in its real sandbox."""

    def connect(self) -> socket.socket:
        connection = socket.socket(socket.AF_UNIX)
        connection.settimeout(60)
        connection.connect(str(LIVE_SOCKET))
        self.addCleanup(connection.close)
        return connection

    def answer(self, connection: socket.socket) -> tuple[dict[str, object], bytes]:
        data = b""
        while b"\n" not in data:
            chunk = connection.recv(65536)
            self.assertTrue(chunk, "the compiler closed the connection")
            data += chunk
        line, _, body = data.partition(b"\n")
        header = json.loads(line)
        size = header.get("pdf_bytes", 0) + header.get("synctex_bytes", 0)
        while len(body) < size:
            chunk = connection.recv(65536)
            self.assertTrue(chunk, "the compiler closed the connection")
            body += chunk
        connection.close()
        return header, body

    def compile(self, source: str, synctex: bool = False) -> tuple[dict[str, object], bytes]:
        data = source.encode()
        connection = self.connect()
        connection.sendall(json.dumps({"v": 1, "bytes": len(data), "synctex": synctex}).encode() + b"\n" + data)
        return self.answer(connection)

    def assert_refused(self, source: str, code: str = "tex") -> dict[str, object]:
        header, body = self.compile(source)
        self.assertEqual((header["ok"], header.get("code")), (False, code), header)
        self.assertEqual(body, b"")
        return header

    def assert_harmless(self, source: str) -> None:
        """The document compiled, and its check for a leak (\\errmessage) did not fire."""
        header, body = self.compile(source)
        self.assertTrue(header["ok"], header)
        self.assertTrue(body.startswith(b"%PDF-"))

    def test_a_document_compiles(self) -> None:
        header, body = self.compile(document("Hello \\newpage again"), synctex=True)
        self.assertEqual((header["ok"], header["pages"]), (True, 2), header)
        pdf, trace = body[:header["pdf_bytes"]], body[header["pdf_bytes"]:]
        self.assertTrue(pdf.startswith(b"%PDF-") and pdf.rstrip().endswith(b"%%EOF"))
        self.assertTrue(trace.startswith(b"\x1f\x8b"))

    def test_references_get_a_second_pass(self) -> None:
        header, _ = self.compile(document("\\section{A}\\label{a} See \\ref{a}."))
        self.assertEqual((header["ok"], header["passes"]), (True, 2), header)

    def test_an_error_has_its_line(self) -> None:
        header = self.assert_refused(document("Fine\n\n\\nosuchcommand"))
        self.assertEqual((header["message"], header["line"]), ("Undefined control sequence.", 5))
        self.assertIsNone(self.assert_refused("\\documentclass{article}\\begin{document}x")["line"])
        self.assert_refused("\\documentclass{article}\\begin{document}\\end{document}")

    def test_the_program_itself_can_reach_nothing(self) -> None:
        connection = self.connect()
        connection.sendall(b'{"v": 1, "probe": true}\n')
        header, _ = self.answer(connection)
        self.assertEqual(header, {"ok": True, "probe": []})

    def test_shell_escape_is_off(self) -> None:
        leaked = "\\IfFileExists{made.txt}{\\errmessage{LEAK}}{}"
        for command in ("touch made.txt", "kpsewhich article.cls > made.txt", "/usr/bin/pdftex --version > made.txt"):
            with self.subTest(command=command):
                self.assert_harmless(document(f"\\immediate\\write18{{{command}}}{leaked} ok"))
        self.assert_harmless(document("\\ifnum\\pdfshellescape=0 \\else\\errmessage{LEAK}\\fi ok"))
        for pipe in ('\\input|"id" ', '\\input{|"kpsewhich article.cls"}', "\\input{|id}"):
            with self.subTest(pipe=pipe):
                self.assert_refused(document(pipe))

    def test_no_file_outside_can_be_read(self) -> None:
        paths = [
            "/etc/passwd", "/etc/hostname", "/var/lib/holt/holt.db", "/etc/holt/config.toml",
            "/proc/self/environ", "/proc/self/maps", "/usr/lib/os-release", "/usr/lib/python3/dist-packages/README",
            "../etc/passwd", "../../../../etc/passwd", "./../usr/lib/os-release", "\\string~/.bashrc", ".hidden",
        ]
        for path in paths:
            with self.subTest(path=path):
                self.assert_refused(document(f"\\input{{{path}}}"))
                self.assert_harmless(document(
                    f"\\newread\\f \\openin\\f={path} \\ifeof\\f\\else\\errmessage{{LEAK}}\\fi ok"
                ))
        for path in paths[:5]:
            with self.subTest(primitive=path):
                self.assert_harmless(document(
                    f"\\edef\\x{{\\pdffiledump length 9{{{path}}}\\pdffilesize{{{path}}}}}"
                    "\\ifx\\x\\empty\\else\\errmessage{LEAK}\\fi ok"
                ))
                self.assert_refused(document(f"\\pdfximage{{{path}}}"))
                self.assert_refused(document(f"\\immediate\\pdfobj file {{{path}}}"))

    def test_nothing_can_be_written_outside(self) -> None:
        for path in ("/tmp/x", "/var/tmp/x", "/dev/shm/x", "../x", "../tmp/x", "/usr/share/texlive/x", ".x"):
            with self.subTest(path=path):
                header, _ = self.compile(document(
                    f"\\newwrite\\f \\immediate\\openout\\f={path} \\immediate\\write\\f{{x}}\\immediate\\closeout\\f"
                    f"\\newread\\g \\openin\\g={path} \\ifeof\\g \\errmessage{{BLOCKED}}\\fi ok"
                ))
                self.assertFalse(header["ok"], header)

    def test_there_is_no_lua(self) -> None:
        header = self.assert_refused(document('\\directlua{os.execute("id")}'))
        self.assertEqual(header["message"], "Undefined control sequence.")

    def test_input_from_the_terminal_ends(self) -> None:
        self.assert_refused(document("\\read16 to\\x"))

    def test_an_endless_loop_is_stopped(self) -> None:
        started = time.monotonic()
        self.assert_refused(document("\\def\\x{\\x}\\x"), "timeout")
        self.assertLess(time.monotonic() - started, 30)

    def test_memory_and_output_bombs_are_stopped(self) -> None:
        bombs = {
            "macros": "\\def\\x{x\\x\\x}\\edef\\y{\\x}",
            "tokens": "\\def\\x{x}\\loop\\edef\\x{\\x\\x}\\iftrue\\repeat",
            "boxes": "\\setbox0\\hbox{x}\\loop\\setbox0\\hbox{\\copy0\\copy0}\\iftrue\\repeat",
            "log": "\\loop\\message{\\romannumeral 900000}\\iftrue\\repeat",
            "pages": "\\pdfcompresslevel0 \\loop\\shipout\\vbox{\\pdfliteral{\\romannumeral 900000}}\\iftrue\\repeat",
            "files": "\\newcount\\n \\loop\\advance\\n1 \\immediate\\openout3=f\\the\\n .txt "
                     "\\immediate\\write3{\\romannumeral 900000}\\iftrue\\repeat",
        }
        for name, body in bombs.items():
            with self.subTest(name=name):
                header, _ = self.compile(document(body))
                self.assertFalse(header["ok"], header)
                self.assertIn(header["code"], ("limit", "timeout", "tex"), header)
        self.assert_harmless(document("still works"))

    def test_nothing_is_left_for_the_next_document(self) -> None:
        self.assert_harmless(document(
            "\\newwrite\\f \\immediate\\openout\\f=note.txt \\immediate\\write\\f{x}\\immediate\\closeout\\f"
            "\\IfFileExists{note.txt}{}{\\errmessage{not written}} ok"
        ))
        self.assert_harmless(document("\\IfFileExists{note.txt}{\\errmessage{LEAK}}{} ok"))

    def test_bad_requests_are_answered(self) -> None:
        for data, code in {
            b"hello\n": "request",
            b'{"v": 1, "bytes": 9000000, "synctex": false}\n': "limit",
        }.items():
            connection = self.connect()
            connection.sendall(data)
            self.assertEqual(self.answer(connection)[0]["code"], code)

    def test_a_dropped_connection_stops_the_work(self) -> None:
        data = document("\\def\\x{\\x}\\x").encode()
        connection = self.connect()
        connection.sendall(json.dumps({"v": 1, "bytes": len(data), "synctex": False}).encode() + b"\n" + data)
        time.sleep(1)
        connection.close()
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            units = subprocess.run(
                ["systemctl", "list-units", "--plain", "--no-legend", "holt-latex@*"],
                capture_output=True, text=True, check=True,
            ).stdout
            if not units.strip():
                return
            time.sleep(0.2)
        self.fail(f"still running: {units}")


if __name__ == "__main__":
    unittest.main()

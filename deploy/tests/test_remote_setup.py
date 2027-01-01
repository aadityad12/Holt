"""Tests for remote-setup.sh without a checkout: downloaded on its own, or piped into bash.

ssh is a stand-in that runs the commands in a folder of this machine, where curl is
a stand-in too. test_setup.py covers the script inside a checkout.

Run with: python3 -m unittest discover -s deploy/tests
"""

import functools
import hashlib
import http.server
import os
import pty
import re
import shutil
import ssl
import subprocess
import tarfile
import tempfile
import threading
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent
ROOT = DEPLOY.parent
REMOTE = DEPLOY / "remote-setup.sh"
GET_HOLT = DEPLOY / "get-holt.sh"
WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"

LATEST = "https://github.com/example/holt/releases/latest/download/get-holt.sh"
RESUME = "curl -fsSL https://github.com/example/holt/releases/latest/download/remote-setup.sh | bash -s --"
PROBE = "holt-probe id=ubuntu\nholt-probe version=24.04\nholt-probe arch=x86_64\nholt-probe sudo=yes\n"


class StandaloneTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder)
        self.tmp = Path(folder)
        self.bin = self.tmp / "bin"
        self.far = self.tmp / "far"
        self.far_bin = self.tmp / "far-bin"
        # Holds remote-setup.sh and nothing else, as after a download.
        self.alone = self.tmp / "alone"
        for path in (self.bin, self.far, self.far_bin, self.alone):
            path.mkdir()
        self.log = self.tmp / "log"
        self.log.write_text("")
        (self.tmp / "probe").write_text(PROBE)
        self.script = self.alone / "remote-setup.sh"
        self.publish("example/holt")

        self.stub(self.bin / "ssh", f"""
tty=no; args=()
while (($#)); do
  case $1 in
  -o | -O) [[ $1 != -O ]] || exit 0; shift 2 ;;
  -t) tty=yes; shift ;;
  *) args+=("$1"); shift ;;
  esac
done
stdin=other; [[ ! -t 0 ]] || stdin=terminal
echo "ssh tty=$tty stdin=$stdin target=${{args[0]}}" >>{self.log}
if [[ ${{args[1]}} == *"holt-probe id="* ]]; then cat {self.tmp}/probe; exit 0; fi
cd {self.far} && PATH={self.far_bin}:/usr/bin:/bin exec sh -c "${{args[1]}}"
""")
        # The download: a get-holt.sh that only says how it was called.
        self.stub(self.far_bin / "curl", f"""
printf 'curl' >>{self.log}; printf ' [%s]' "$@" >>{self.log}; echo >>{self.log}
[[ -z ${{CURL_FAILS:-}} ]] || exit 22
while (($#)); do [[ $1 != -o ]] || out=$2; shift; done
cat >"$out" <<'END'
printf 'get-holt' >>{self.log}; printf ' [%s]' "$@" >>{self.log}; echo >>{self.log}
END
""")
        self.stub(self.far_bin / "sudo", 'exec "$@"')
        self.stub(self.far_bin / "tailscale", """[[ $* != "serve status" ]] || { echo "|-- proxy unix:/run/holt/web.sock"; exit; }
echo '{"Self": {"DNSName": "holt.example.ts.net."}}'""")

    def stub(self, path: Path, body: str) -> None:
        path.write_text(f"#!/bin/bash\n{body}\n")
        path.chmod(0o755)

    def publish(self, repo: str) -> None:
        text = REMOTE.read_text()
        self.assertEqual(text.count("\nDEFAULT_REPO=''\n"), 1)
        self.script.write_text(text.replace("\nDEFAULT_REPO=''\n", f"\nDEFAULT_REPO='{repo}'\n"))

    def environment(self, **extra: str) -> dict[str, str]:
        kept = {k: v for k, v in os.environ.items() if k != "HOLT_REPO"}
        return {**kept, "PATH": f"{self.bin}:/usr/bin:/bin", **extra}

    def run_script(self, *args: str, piped: bool = False, cwd: Path | None = None, **env: str) -> subprocess.CompletedProcess[str]:
        """As a file, or piped as with "curl ... | bash -s --". Never with a terminal."""
        command = ["bash", "-s", "--", *args] if piped else ["bash", str(self.script), *args]
        return subprocess.run(command, input=self.script.read_text() if piped else "", capture_output=True, text=True,
                              check=False, timeout=60, cwd=cwd or self.alone, env=self.environment(**env),
                              start_new_session=True)

    def archive(self) -> Path:
        deploy = self.tmp / "holt-0.3.0-linux-x64" / "deploy"
        deploy.mkdir(parents=True)
        self.stub(deploy / "setup.sh", f"printf 'setup' >>{self.log}; printf ' [%s]' \"$@\" >>{self.log}; echo >>{self.log}")
        path = self.tmp / "holt-0.3.0-linux-x64.tar.gz"
        with tarfile.open(path, "w:gz") as tar:
            tar.add(deploy.parent, "holt-0.3.0-linux-x64")
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        Path(f"{path}.sha256").write_text(f"{digest}  {path.name}\n")
        return path

    def test_the_source_has_no_repository_written_into_it(self) -> None:
        self.assertIn("\nDEFAULT_REPO=''\n", REMOTE.read_text())

    def test_dry_run_shows_the_plan_and_runs_no_ssh(self) -> None:
        for piped in (False, True):
            for args, url in [
                ([], LATEST),
                (["--version", "v0.3.0"], "https://github.com/example/holt/releases/download/v0.3.0/get-holt.sh"),
                (["--release", "0.4.0-rc.1"], "https://github.com/example/holt/releases/download/v0.4.0-rc.1/get-holt.sh"),
            ]:
                with self.subTest(piped=piped, args=args):
                    result = self.run_script("--dry-run", *args, "me@box", "--", "--latex", piped=piped)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn(f"would have me@box download {url}", result.stdout)
                    self.assertIn("ssh -t", result.stdout)
                    self.assertIn('--proto "=https"', result.stdout)
                    self.assertIn("'--latex'", result.stdout)
                    # The command to run again is for a real run.
                    self.assertNotIn("--dry-run", result.stdout)
        self.assertEqual(self.log.read_text(), "")

    def test_the_machine_downloads_get_holt_and_runs_it_in_a_terminal(self) -> None:
        for piped in (False, True):
            with self.subTest(piped=piped):
                self.log.write_text("")
                result = self.run_script("me@box", "--", "--latex", "--tailscale-login", "it's $(id)", piped=piped)
                self.assertEqual(result.returncode, 0, result.stderr)
                log = self.log.read_text()
                self.assertIn(f"curl [-fsSL] [--proto] [=https] [--proto-redir] [=https] [--retry] [3] [-o] [get-holt.sh.part] [{LATEST}]\n", log)
                self.assertRegex(log, r"get-holt \[--repo\] \[example/holt\] \[--resume-command\] \[[^\n]*\] "
                                      r"\[--\] \[--latex\] \[--tailscale-login\] \[it's \$\(id\)\]\n")
                self.assertEqual(log.count("tty=yes"), 1)
                self.assertIn(f"{RESUME} me@box" if piped else f"bash {self.script} me@box", log)
                self.assertIn("https://holt.example.ts.net", result.stdout)
                self.assertFalse((self.far / ".cache" / "holt-setup").exists())

    def test_a_pinned_version_is_downloaded_and_handed_on(self) -> None:
        result = self.run_script("me@box", "--version", "0.3.0", piped=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        log = self.log.read_text()
        self.assertIn("[https://github.com/example/holt/releases/download/v0.3.0/get-holt.sh]\n", log)
        self.assertIn("get-holt [--repo] [example/holt] [--version] [0.3.0] [--resume-command]", log)

    def test_options_for_setup_cannot_name_another_release(self) -> None:
        """What follows "--" is behind a "--" for get-holt.sh too, whichever way that got there."""
        override = ["--repo", "evil/holt", "--version", "9.9.9", "--dry-run"]
        say = f"printf 'get-holt' >>{self.log}; printf ' [%s]' \"$@\" >>{self.log}; echo >>{self.log}\n"
        for sent in (False, True):
            with self.subTest(sent=sent):
                self.log.write_text("")
                if sent:
                    (self.alone / "get-holt.sh").write_text(say)
                result = self.run_script("me@box", "--version", "0.3.0", "--", *override)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertRegex(self.log.read_text(), r"get-holt \[--repo\] \[example/holt\] \[--version\] \[0\.3\.0\] "
                                 r"\[--resume-command\] \[[^\n]*\] \[--\] \[--repo\] \[evil/holt\] \[--version\] "
                                 r"\[9\.9\.9\] \[--dry-run\]\n")
        # The real get-holt.sh takes them for options of setup.sh.
        real = subprocess.run(["bash", str(GET_HOLT), "--repo", "example/holt", "--version", "0.3.0", "--dry-run", "--",
                               *override], capture_output=True, text=True, check=False, env=self.environment())
        self.assertEqual(real.returncode, 0, real.stderr)
        self.assertIn("https://github.com/example/holt/releases/download/v0.3.0/", real.stdout)
        self.assertIn("deploy/setup.sh --repo evil/holt --version 9.9.9 --dry-run\n", real.stdout)
        self.assertNotIn("github.com/evil", real.stdout)

    def test_a_download_that_fails_starts_nothing(self) -> None:
        result = self.run_script("me@box", piped=True, CURL_FAILS="1")
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"could not download {LATEST}", result.stderr)
        self.assertIn("setup did not finish on me@box", result.stderr)
        self.assertIn(f"{RESUME} me@box", result.stderr)
        self.assertNotIn("get-holt [", self.log.read_text())

    def test_piped_setup_reads_from_the_terminal(self) -> None:
        pid, terminal = pty.fork()
        if pid == 0:
            os.chdir(self.alone)
            os.execvpe("bash", ["bash", "-c", 'cat "$1" | bash -s -- me@box', "test", str(self.script)],
                       self.environment())
        output = b""
        while True:
            try:
                chunk = os.read(terminal, 4096)
            except OSError:
                break
            if not chunk:
                break
            output += chunk
        os.close(terminal)
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), 0, output.decode(errors="replace"))
        self.assertIn("ssh tty=yes stdin=terminal target=me@box\n", self.log.read_text())
        self.assertIn("get-holt [", self.log.read_text())

    def test_a_file_in_the_current_folder_is_not_taken_when_piped(self) -> None:
        (self.alone / "get-holt.sh").write_text("exit 1\n")
        result = self.run_script("--dry-run", "me@box", piped=True)
        self.assertIn(f"would have me@box download {LATEST}", result.stdout, result.stderr)

    def test_a_get_holt_next_to_the_script_is_sent(self) -> None:
        (self.alone / "get-holt.sh").write_text(f"echo local >>{self.log}\n")
        result = self.run_script("--dry-run", "me@box")
        self.assertIn(f"would send {self.alone}/get-holt.sh", result.stdout, result.stderr)
        result = self.run_script("me@box")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("local\n", self.log.read_text())
        self.assertNotIn("curl", self.log.read_text())

    def test_where_the_repository_comes_from(self) -> None:
        (self.alone / "systemd").mkdir()
        (self.alone / "systemd" / "holt.service").write_text("Documentation=https://github.com/unit/holt\n")
        for repo, args, env, expected in [
            ("example/holt", ["--repo", "flag/holt"], {"HOLT_REPO": "env/holt"}, "flag/holt"),
            ("example/holt", [], {"HOLT_REPO": "env/holt"}, "env/holt"),
            ("example/holt", [], {}, "example/holt"),
            ("", [], {}, "unit/holt"),
        ]:
            with self.subTest(expected=expected):
                self.publish(repo)
                result = self.run_script("--dry-run", *args, "me@box", **env)
                self.assertIn(f"https://github.com/{expected}/releases/", result.stdout, result.stderr)

    def test_without_a_repository(self) -> None:
        self.publish("")
        result = self.run_script("me@box", piped=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Add --repo <owner/name>", result.stderr)
        self.assertEqual(self.log.read_text(), "")
        result = self.run_script("--dry-run", "--repo", "you/fork", "me@box", piped=True)
        self.assertIn("https://github.com/you/fork/releases/latest/download/get-holt.sh", result.stdout, result.stderr)

    def test_refuses_bad_arguments_before_ssh(self) -> None:
        for args, message in [
            (["--repo", "you", "me@box"], "is not a repository"),
            (["--repo", "you/..", "me@box"], "is not a repository"),
            (["--repo", "../holt", "me@box"], "is not a repository"),
            (["--repo", "you/a b", "me@box"], "is not a repository"),
            (["--repo", "you/x;id", "me@box"], "is not a repository"),
            (["me@box;id"], "is not a machine"),
            (["-oProxyCommand=id"], "unknown option"),
            (["me@box", "--version", "latest"], "is not a version"),
            (["me@box", "--version", "0.3.0/../x"], "is not a version"),
            (["me@box", "--version", "v"], "--version: 'v' is not a version"),
            (["me@box", "--release", "v"], "--release: 'v' is not a version"),
            (["me@box", "--version", "vv0.3.0"], "is not a version"),
            (["me@box", "--version", "v", "--version", "0.3.0"], "is not a version"),
            (["me@box", "--version"], "takes a value"),
            (["me@box", "--version", "0.3.0", "--archive", "x"], "choose one of"),
        ]:
            for piped in (False, True):
                with self.subTest(args=args, piped=piped):
                    result = self.run_script(*args, piped=piped)
                    self.assertEqual(result.returncode, 1)
                    self.assertIn(message, result.stderr)
        self.publish("not a repository")
        self.assertIn("is not a repository", self.run_script("me@box").stderr)
        self.assertEqual(self.log.read_text(), "")

    def test_help_works_piped(self) -> None:
        result = self.run_script("--help", piped=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("usage: remote-setup.sh", result.stdout)

    def test_an_archive_from_the_laptop(self) -> None:
        archive = self.archive()
        result = self.run_script("me@box", "--archive", str(archive), piped=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        log = self.log.read_text()
        self.assertIn(f"setup [--resume-command] [{RESUME} me@box --archive {archive}]\n", log)
        self.assertNotIn("curl [", log)

    def test_from_source_needs_a_checkout(self) -> None:
        for piped in (False, True):
            # Piped from inside a checkout, it is still not that checkout's script.
            for cwd in (self.alone, DEPLOY) if piped else (self.alone,):
                with self.subTest(piped=piped, cwd=cwd):
                    result = self.run_script("me@box", "--from-source", piped=piped, cwd=cwd)
                    self.assertEqual(result.returncode, 1)
                    self.assertIn("--from-source needs a git checkout of Holt", result.stderr)
        self.assertEqual(self.log.read_text(), "")

    def test_a_cut_off_download_does_nothing(self) -> None:
        text = self.script.read_text()
        last = text.rindex('main "$@"; exit')
        for end in (len(text) // 2, last + len('main'), last + len('main "$')):
            with self.subTest(end=end):
                subprocess.run(["bash", "-s", "--", "me@box"], input=text[:end], capture_output=True, text=True,
                               check=False, timeout=60, env=self.environment(), start_new_session=True)
        self.assertEqual(self.log.read_text(), "")

    def test_the_release_workflow_publishes_a_working_copy(self) -> None:
        step = re.search(r"- name: Add remote-setup\.sh\n +run: \|\n((?: {10}.*\n)+)", WORKFLOW.read_text())
        assert step is not None
        (self.tmp / "release").mkdir()
        (self.tmp / "deploy").mkdir()
        shutil.copy(REMOTE, self.tmp / "deploy")
        subprocess.run(["bash", "-e", "-c", step.group(1)], cwd=self.tmp, check=True, capture_output=True,
                       env=self.environment(GITHUB_REPOSITORY="example/holt"))
        published = self.tmp / "release" / "remote-setup.sh"
        self.assertEqual(published.read_text(), self.script.read_text())
        self.assertTrue(os.access(published, os.X_OK))
        self.assertEqual(self.log.read_text(), "")


class Site(http.server.BaseHTTPRequestHandler):
    """/file is a small script. /to-http and /to-https send on to it at the other address."""

    def do_GET(self) -> None:
        site = self.server
        site.hits.append(self.path)  # type: ignore[attr-defined]
        to = {"/to-http": site.plain, "/to-https": site.secure}.get(self.path)  # type: ignore[attr-defined]
        if to:
            self.send_response(302)
            self.send_header("Location", f"{to}/file")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = b'echo "ran $*"\n'
        self.send_response(200)
        self.send_header("Content-Length", str(len(body) + (5 if self.path == "/short" else 0)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        pass


@unittest.skipUnless(shutil.which("openssl") and Path("/usr/bin/python3").exists(), "needs openssl and /usr/bin/python3")
class DownloadTest(unittest.TestCase):
    """The downloads of both scripts against real servers: https only, also after a redirect."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        cert, key = self.tmp / "cert.pem", self.tmp / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost",
                        "-addext", "subjectAltName=DNS:localhost", "-keyout", str(key), "-out", str(cert)],
                       check=True, capture_output=True)
        self.plain, self.secure = (http.server.ThreadingHTTPServer(("127.0.0.1", 0), Site) for _ in range(2))
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        self.secure.socket = context.wrap_socket(self.secure.socket, server_side=True)
        self.http = f"http://localhost:{self.plain.server_port}"
        self.https = f"https://localhost:{self.secure.server_port}"
        for server in (self.plain, self.secure):
            server.hits, server.plain, server.secure = [], self.http, self.https  # type: ignore[attr-defined]
            threading.Thread(target=functools.partial(server.serve_forever, 0.05), daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
        # wget is there, and must not be used.
        self.paths = {}
        for tool in ("curl", "python3"):
            folder = self.tmp / f"with-{tool}"
            folder.mkdir()
            for name in ("bash", "sh", "mkdir", "mv", "curl"):
                if (name != "curl" or tool == "curl") and shutil.which(name):
                    (folder / name).symlink_to(str(shutil.which(name)))
            (folder / "wget").write_text(f"#!/bin/bash\n: >{self.tmp}/wget-ran\n")
            (folder / "wget").chmod(0o755)
            if tool != "curl" or shutil.which("curl"):
                self.paths[tool] = folder
        self.env = {"SSL_CERT_FILE": str(cert), "CURL_CA_BUNDLE": str(cert), "NO_PROXY": "*", "HOME": str(self.tmp)}
        self.out = self.tmp / "out"

    def download(self, script: str, tool: str, url: str) -> subprocess.CompletedProcess[str]:
        """What each script runs to download, and then runs the file itself."""
        shutil.rmtree(self.out, ignore_errors=True)
        if script == "remote-setup.sh":
            text = re.search(r"^DOWNLOAD='(.*?)'$", REMOTE.read_text(), re.MULTILINE | re.DOTALL)
            assert text is not None
            command = ["sh", "-c", text.group(1), "holt-setup", str(self.out), url, "one", "two"]
        else:
            text = re.search(r"^fetch\(\) \{\n.*?^\}\n", GET_HOLT.read_text(), re.MULTILINE | re.DOTALL)
            assert text is not None
            self.out.mkdir()
            command = ["bash", "-c", "set -euo pipefail; die() { echo \"$*\" >&2; exit 1; }\n" + text.group(0)
                       + 'fetch "$1" "$2/file"; bash "$2/file" one two', "_", url, str(self.out)]
        return subprocess.run([shutil.which(command[0]) or command[0], *command[1:]], capture_output=True, text=True,
                              check=False, timeout=60, env={**self.env, "PATH": str(self.paths[tool])})

    def each(self):  # type: ignore[no-untyped-def]
        for script in ("remote-setup.sh", "get-holt.sh"):
            for tool in self.paths:
                with self.subTest(script=script, tool=tool):
                    yield script, tool
        self.assertFalse((self.tmp / "wget-ran").exists())

    def test_downloads_over_https_and_follows_a_redirect_to_https(self) -> None:
        for script, tool in self.each():
            for path in ("/file", "/to-https"):
                result = self.download(script, tool, self.https + path)
                self.assertEqual(result.stdout, "ran one two\n", result.stderr)

    def test_never_follows_a_redirect_to_http_or_starts_there(self) -> None:
        for script, tool in self.each():
            for url in (self.https + "/to-http", self.http + "/file"):
                result = self.download(script, tool, url)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
        self.assertEqual(self.plain.hits, [])  # type: ignore[attr-defined]

    def test_python_refuses_a_download_that_was_cut_off(self) -> None:
        for script in ("remote-setup.sh", "get-holt.sh"):
            result = self.download(script, "python3", self.https + "/short")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("cut off", result.stderr)
            self.assertEqual(result.stdout, "")

    def test_both_scripts_download_with_the_same_python(self) -> None:
        def program(path: Path) -> str:
            text = re.search(r"<<['\"]PY['\"]\n(.*?)^PY$", path.read_text(), re.MULTILINE | re.DOTALL)
            assert text is not None
            return text.group(1)

        self.assertEqual(program(REMOTE), program(GET_HOLT))
        for path in (REMOTE, GET_HOLT):
            self.assertNotRegex(path.read_text(), r"wget -")


if __name__ == "__main__":
    unittest.main()

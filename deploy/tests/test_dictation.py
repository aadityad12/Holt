"""Dictation: its units, its model and step_dictation of provision.sh."""

import hashlib
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
REPO = DEPLOY.parent
PROVISION = DEPLOY / "provision.sh"
MODEL = "parakeet-unified-en-0.6b-Q8_0.gguf"
SOUND = b"the model"


def unit(name: str) -> dict[str, list[str]]:
    settings: dict[str, list[str]] = {}
    for line in (DEPLOY / "systemd" / name).read_text().splitlines():
        if "=" in line and not line.startswith("#"):
            key, value = line.split("=", 1)
            settings.setdefault(key, []).append(value)
    return settings


class UnitTest(unittest.TestCase):
    def test_only_holt_can_open_the_socket(self) -> None:
        settings = unit("holt-dictation.socket")
        self.assertEqual(settings["ListenStream"], ["/run/holt-dictation/sock"])
        self.assertEqual(settings["SocketMode"], ["0600"])
        self.assertEqual(settings["SocketUser"], ["holt"])
        client = (REPO / "server/src/dictation/speech-client.ts").read_text()
        self.assertIn(f'"{settings["ListenStream"][0]}"', client)

    def test_the_service_has_no_network_and_a_user_of_its_own(self) -> None:
        settings = unit("holt-dictation.service")
        for key in ("PrivateNetwork", "DynamicUser", "NoNewPrivileges", "ProtectHome", "PrivateTmp"):
            self.assertEqual(settings[key], ["yes"], key)
        self.assertEqual(settings["RestrictAddressFamilies"], ["AF_UNIX"])
        self.assertEqual(settings["CapabilityBoundingSet"], [""])
        self.assertEqual(settings["LimitCORE"], ["0"])
        # Node.js does not start with it.
        self.assertNotIn("MemoryDenyWriteExecute", settings)
        self.assertNotIn("User", settings)

    def test_the_service_starts_the_program_with_the_model_that_provision_downloads(self) -> None:
        _, program, model = unit("holt-dictation.service")["ExecStart"][0].split()
        source = program.replace("/opt/holt/app/server/dist/", "server/src/").replace(".js", ".ts")
        self.assertTrue((REPO / source).is_file(), source)
        self.assertEqual(model, f"/usr/local/share/holt/dictation/{MODEL}")
        provision = PROVISION.read_text()
        self.assertIn("\nDICTATION_DIR=/usr/local/share/holt/dictation\n", provision)
        self.assertIn(f"\nDICTATION_MODEL={MODEL}\n", provision)
        self.assertRegex(provision, r"\nDICTATION_MODEL_URL=https://huggingface\.co/\S+/resolve/[0-9a-f]{40}/")
        self.assertRegex(provision, r"\nDICTATION_MODEL_SHA256=[0-9a-f]{64}\n")
        self.assertIn("\nstep dictation step_dictation\n", provision)


class ProvisionTest(unittest.TestCase):
    """step_dictation run with stand-ins for what it changes."""

    def run_step(
        self, folder: Path, wanted: str = "yes", active: bool = False, served: bytes = SOUND, code: int = 0
    ) -> list[str]:
        match = re.search(r"^step_dictation\(\) \{\n.*?^\}\n", PROVISION.read_text(), re.MULTILINE | re.DOTALL)
        assert match is not None
        (folder / "units").mkdir(exist_ok=True)
        (folder / "served").write_bytes(served)
        script = f"""
set -euo pipefail
exec 3>&1
HOLT_DICTATION={wanted}
FILES_DIR={DEPLOY / "files"}
SYSTEMD_FILES_DIR={DEPLOY / "systemd"}
DICTATION_UNIT_DIR={folder}/units
DICTATION_DIR={folder}/model
DICTATION_MODEL={MODEL}
DICTATION_MODEL_URL=https://models.invalid/{MODEL}
DICTATION_MODEL_SHA256={hashlib.sha256(SOUND).hexdigest()}
die() {{ echo "die $*"; exit 3; }}
changed() {{ echo changed; }}
refuse_symlink() {{ [[ ! -L $1 ]]; }}
ensure_dir() {{ [[ $1 != {folder}/* ]] || mkdir -p "$1"; }}
ensure_mode() {{ :; }}
ensure_file() {{ cmp -s "$1" "$2" || {{ cp "$1" "$2"; echo "file ${{2##*/}} $3 $4 $5"; }}; }}
curl() {{ echo "download" >&3; cp {folder}/served "${{@: -1}}"; }}
sha256sum() {{ # that of macOS has no --check
  local want have file
  read -r want file
  have=$(shasum -a 256 "$file" | cut -d' ' -f1)
  [[ $want == "$have" ]]
}}
systemctl() {{
  case $1 in is-active | is-enabled) return {0 if active else 1} ;; *) echo "systemctl $*" >&3 ;; esac
}}
{match.group(0)}
step_dictation
echo "status ${{STATUS:-}}"
"""
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return result.stdout.splitlines()

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.model = self.folder / "model" / MODEL

    def test_a_first_run_installs_and_starts_and_a_second_changes_nothing(self) -> None:
        first = self.run_step(self.folder)
        self.assertEqual(self.model.read_bytes(), SOUND)
        self.assertIn("file NOTICE root root 0644", first)
        self.assertLess(
            first.index("systemctl daemon-reload"), first.index("systemctl enable --now holt-dictation.socket")
        )
        self.assertEqual(self.run_step(self.folder, active=True), ["status "])

    def test_a_model_with_another_hash_is_never_kept(self) -> None:
        lines = self.run_step(self.folder, served=b"something else", code=3)
        self.assertIn("die the speech model does not match its pinned hash", lines)
        self.assertEqual(list((self.folder / "model").iterdir()), [])
        self.assertEqual(list((self.folder / "units").iterdir()), [])

    def test_a_damaged_model_is_downloaded_again_and_the_service_restarted(self) -> None:
        self.run_step(self.folder)
        self.model.write_bytes(b"half")
        lines = self.run_step(self.folder, active=True)
        self.assertEqual(self.model.read_bytes(), SOUND)
        self.assertIn("systemctl restart holt-dictation.socket", lines)

    def test_without_it_nothing_is_downloaded(self) -> None:
        self.assertEqual(self.run_step(self.folder, wanted="no"), ["status skipped"])
        self.assertFalse(self.model.exists())

    def test_leaving_it_out_cleans_up_after_a_download_that_was_cut_short(self) -> None:
        self.model.parent.mkdir()
        self.model.with_suffix(".gguf.part").write_bytes(b"half")
        self.run_step(self.folder, wanted="no")
        self.assertFalse(self.model.parent.exists())

    def test_an_upgrade_and_a_rollback_stop_the_old_program_after_the_app_changed(self) -> None:
        source = (DEPLOY / "upgrade.sh").read_text()
        stop = "systemctl stop holt-dictation.service"
        self.assertEqual(source.count(stop), 2)
        self.assertLess(source.index('mv "$OLD_DIR" "$APP_DIR"'), source.index(stop))
        self.assertLess(source.index('mv "$NEW_DIR" "$APP_DIR"'), source.rindex(stop))

    def test_leaving_it_out_later_removes_it(self) -> None:
        self.run_step(self.folder)
        lines = self.run_step(self.folder, wanted="no")
        self.assertIn("systemctl disable --now holt-dictation.socket", lines)
        self.assertFalse((self.folder / "model").exists())
        self.assertEqual(list((self.folder / "units").iterdir()), [])


if __name__ == "__main__":
    unittest.main()

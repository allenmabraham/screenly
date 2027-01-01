"""Offline gate tests: python3 .github/test_release.py (PyYAML, Node, Bash, jq)."""

import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[1]
MAIN = "refs/heads/main"


def jobs(workflow):
    path = ROOT / ".github" / "workflows" / f"{workflow}.yml"
    return yaml.safe_load(path.read_text())["jobs"]


def step(job, name):
    return next(item for item in job["steps"] if item.get("name") == name)["run"]


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tmp = Path(directory.name)
        self.output = self.tmp / "output"
        self.summary = self.tmp / "summary"

    def check(self, command, *, success=True, cwd=None, **env):
        self.output.write_text("")
        self.summary.write_text("")
        # Windows needs SystemRoot to launch Node. Keep the rest of the host
        # environment (including any real signing or deployment secrets) out.
        child_env = {"PATH": os.environ["PATH"], "GITHUB_OUTPUT": str(self.output),
                     "GITHUB_STEP_SUMMARY": str(self.summary), **env}
        if os.name == "nt":
            child_env["SystemRoot"] = os.environ["SystemRoot"]
        result = subprocess.run(
            command, cwd=cwd or self.tmp, capture_output=True, text=True,
            env=child_env,
        )
        self.assertEqual(result.returncode == 0, success, result.stderr)
        return dict(line.split("=", 1) for line in self.output.read_text().splitlines())

    def resolve(self, platform, event, ref, **kwargs):
        return self.check(["node", ".github/release.mjs", platform], cwd=ROOT,
                          GITHUB_EVENT_NAME=event, GITHUB_REF=ref, **kwargs)

    def test_verification_does_not_need_production_settings(self):
        for platform, tag in [("macos", "internal-v"), ("desktop", "desktop-internal-v")]:
            pr = self.resolve(platform, "pull_request", "refs/pull/1/merge")
            self.assertEqual(pr["publish"], "false")
            tag_build = self.resolve(platform, "push", f"refs/tags/{tag}1.2.3")
            self.assertEqual(tag_build, {"version": "1.2.3", "publish": "false", "server": ""})
            self.assertIn("not published", self.summary.read_text())

    def test_release_requires_main_version_and_clean_https_origin(self):
        for platform in ["desktop", "macos"]:
            valid = {"SCREENLY_SERVER_URL": "https://app.example.org:8443/", "DISPATCH_VERSION": "1.2.3"}
            for event in ["push", "workflow_dispatch"]:
                settings = self.resolve(platform, event, MAIN, **valid)
                self.assertEqual(settings["publish"], "true")
                self.assertEqual(settings["server"], "https://app.example.org:8443")
                self.resolve(platform, event, MAIN, DISPATCH_VERSION="1.2.3", success=False)
                self.assertIn("not published", self.summary.read_text())
            self.resolve(platform, "workflow_dispatch", "refs/heads/other", success=False, **valid)
            self.resolve(platform, "workflow_dispatch", MAIN, success=False,
                         SCREENLY_SERVER_URL=valid["SCREENLY_SERVER_URL"], DISPATCH_VERSION="1.2.3\npublish=true")
        for value in ["http://host", "https://user@host", "https://@host", "https://host/..",
                      "https://host/api", "https://host?", "https://host#fragment", "https://host:99999"]:
            self.resolve("desktop", "push", MAIN, SCREENLY_SERVER_URL=value, success=False)

    def test_incomplete_release_config_fails(self):
        for job, name, config in [
            (jobs("desktop-release")["settings"], "Require release configuration",
             dict(HAS_SIGNING="true", HAS_ACCESS_KEY="true", HAS_SECRET_KEY="true",
                  STORAGE_REGION="auto", STORAGE_URI="s3://example/releases")),
            (jobs("macos-release")["build-notarize-publish"], "Validate publish configuration",
             dict(HAS_SIGNING="true", HAS_NOTARY="true", HAS_STORAGE="true",
                  AWS_DEFAULT_REGION="auto", MAC_RELEASE_STORAGE_URI="s3://example/releases")),
        ]:
            command = ["bash", "-ec", step(job, name)]
            self.check(command, **config)
            for key in config:
                self.check(command, success=False, **{**config, key: ""})
                self.assertIn("not published", self.summary.read_text())

    def test_desktop_checks_all_downloads_against_packaging_digests(self):
        desktop = jobs("desktop-release")
        record = ["bash", "-ec", step(desktop["package"], "Record verified artifact digests")]
        verify = ["bash", "-ec", step(desktop["publish"], "Check every download against the packaging jobs before any upload")]
        installer = self.tmp / "Screenly-Setup-1.2.3.exe"
        deb = self.tmp / "screenly_1.2.3_amd64.deb"
        for file in (installer, self.tmp / "Screenly-1.2.3-x86_64.AppImage", deb):
            file.write_text(file.name)
        hashes = {"VERSION": "1.2.3"}
        for runner in ("Linux", "Windows"):
            outputs = self.check(record, RUNNER_OS=runner, VERSION="1.2.3")
            hashes.update({key.upper(): value for key, value in outputs.items()})
        self.check(verify, **hashes)
        deb.unlink()
        self.check(verify, success=False, **hashes)
        deb.write_text(deb.name)
        installer.write_text("different")
        self.check(verify, success=False, **hashes)
        Path(f"{installer}.sha256").write_text(hashlib.sha256(installer.read_bytes()).hexdigest())
        self.check(verify, success=False, **hashes)

    def test_macos_rechecks_final_bytes(self):
        mac = jobs("macos-release")["build-notarize-publish"]
        verify = ["bash", "-ec", step(mac, "Verify final DMG digest")]
        image = self.tmp / "Screenly.dmg"
        image.write_bytes(b"stapled")
        (self.tmp / "Screenly.dmg.sha256").write_text(hashlib.sha256(image.read_bytes()).hexdigest())
        self.check(verify)
        image.write_bytes(b"changed")
        self.check(verify, success=False)

    @unittest.skipUnless(platform.machine() == "x86_64" and shutil.which("dpkg-deb"),
                         "Debian x64 fixture")
    def test_linux_rejects_wrong_architecture(self):
        package = jobs("desktop-release")["package"]
        verify = ["bash", "-ec", step(package, "Verify AppImage and Debian package")]
        control = self.tmp / "pkg/DEBIAN/control"
        control.parent.mkdir(parents=True)
        control.write_text("Package: screenly\nVersion: 1.2.3\nArchitecture: amd64\n"
                           "Maintainer: Example\nDescription: Fixture\n")
        app = self.tmp / "pkg/opt/Screenly/screenly"
        app.parent.mkdir(parents=True)
        app.write_bytes(Path("/bin/true").read_bytes())
        self.check(["dpkg-deb", "--build", "pkg", "screenly_1.2.3_amd64.deb"])
        image = self.tmp / "Screenly-1.2.3-x86_64.AppImage"
        binary = bytearray(app.read_bytes())
        binary[8:11] = b"AI\x02"
        image.write_bytes(binary)
        self.check(verify, RUNNER_TEMP=str(self.tmp), VERSION="1.2.3")
        binary[18:20] = b"\xb7\x00"  # ELF e_machine = EM_AARCH64
        image.write_bytes(binary)
        self.check(verify, RUNNER_TEMP=str(self.tmp), VERSION="1.2.3", success=False)

    def test_backend_stops_before_side_effects(self):
        backend = jobs("backend-deploy")
        plan = ["bash", "-ec", step(backend["verify"], "Validate deployment plan")]
        config = dict(GITHUB_REF=MAIN, GITHUB_EVENT_NAME="push", HAS_DATABASE="false", HAS_HOOK="false")
        self.assertEqual(self.check(plan, FORK="true", **config), {})
        self.check(plan, success=False, **config)
        config["HAS_HOOK"] = "true"
        self.check(plan, FORK="true", success=False, **config)
        config["HAS_DATABASE"] = "true"
        self.assertEqual(self.check(plan, **config), {"deploy": "true", "web": "true"})
        self.check(plan, PROJECT_ID="example", success=False, **config)
        self.check(plan, CLOUD_SQL_INSTANCE="example", success=False, **config)
        self.check(plan, PROJECT_ID="example", HAS_AUTH="true", REGION="us-central1",
                   RUNTIME="unknown", success=False, **config)
        self.assertEqual(backend["migrate"]["needs"], "verify")
        self.assertEqual(backend["worker"]["needs"], "migrate")
        self.assertEqual(backend["release"]["needs"], ["verify", "migrate", "worker"])
        self.assertIn("always()", backend["release"]["if"])
        self.assertIn("release", backend["web"]["needs"])
        self.assertIn("needs.release.result == 'success'", backend["web"]["if"])

    def test_audit_and_migration_errors_are_fatal(self):
        backend = jobs("backend-deploy")
        for job in (jobs("ci")["verify"], backend["verify"], jobs("recorder-gate")["check"]):
            audit = next(s for s in job["steps"] if s.get("name") == "Audit production dependencies")
            self.assertFalse(audit.get("continue-on-error"))
            self.assertIn("pnpm audit --prod --audit-level high", audit["run"].splitlines())
            self.check(["bash", "-ec", "corepack() { :; }; pnpm() { return 1; }\n" + audit["run"]],
                       success=False)
        migrate = step(backend["migrate"], "Run migrations")
        self.check(["bash", "-ec", "pnpm() { return 1; }\n" + migrate],
                   DATABASE_URL="fixture", success=False)
        self.assertNotIn("succeeded", self.summary.read_text())

    def test_production_gate_requires_explicit_success(self):
        release = jobs("backend-deploy")["release"]
        self.assertEqual(release["name"], "Production release gate")
        gate = ["bash", "-ec", step(release, "Require verified production prerequisites")]
        valid = dict(VERIFIED="success", DEPLOY="true", MIGRATED="success",
                     PROJECT_ID="configured", WORKER="success")
        self.check(gate, **valid)
        self.check(gate, **{**valid, "PROJECT_ID": "", "WORKER": "skipped"})
        self.check(gate, success=False, **{**valid, "DEPLOY": ""})
        for key in ("VERIFIED", "MIGRATED", "WORKER"):
            for status in ("failure", "cancelled", "skipped", ""):
                self.check(gate, success=False, **{**valid, key: status})

    def test_recorder_requires_matching_backend_run_and_gate(self):
        desktop, mac = jobs("desktop-release"), jobs("macos-release")
        for workflow in (desktop, mac):
            self.assertEqual(workflow["gate"]["uses"], "./.github/workflows/recorder-gate.yml")
        self.assertIn("gate", desktop["package"]["needs"])
        self.assertIn("package", desktop["publish"]["needs"])
        self.assertEqual(mac["build-notarize-publish"]["needs"], "gate")

        # Exercise the workflow script with offline Actions responses only.
        mock = """
        sleep() { :; }
        gh() {
          case "$2" in
            "repos/test/repo/actions/workflows/backend-deploy.yml/runs?branch=main&head_sha=abc&per_page=1")
              echo "$RUNS" ;;
            "repos/test/repo/actions/runs/42/jobs?filter=latest") echo "$JOBS" ;;
            *) return 1 ;;
          esac
        }
        """
        check = jobs("recorder-gate")["check"]
        script = ["bash", "-ec", mock + step(check, "Require backend release gate for this commit")]
        run = dict(id=42, head_sha="abc", head_branch="main", status="completed", conclusion="success")
        config = dict(GITHUB_REPOSITORY="test/repo", GITHUB_SHA="abc",
                      RUNS=json.dumps({"workflow_runs": [run]}),
                      JOBS=json.dumps({"jobs": [{"name": "Production release gate", "conclusion": "success"}]}))
        self.check(script, **config)
        for change in ({"head_sha": "other"}, {"head_branch": "other"}, {"conclusion": "failure"},
                       {"conclusion": "cancelled"}):
            runs = json.dumps({"workflow_runs": [{**run, **change}]})
            self.check(script, success=False, **{**config, "RUNS": runs})
        self.check(script, success=False, **{**config, "RUNS": '{"workflow_runs":[]}'})
        for status in ("failure", "skipped", "cancelled"):
            result = json.dumps({"jobs": [{"name": "Production release gate", "conclusion": status}]})
            self.check(script, success=False, **{**config, "JOBS": result})


if __name__ == "__main__":
    unittest.main()

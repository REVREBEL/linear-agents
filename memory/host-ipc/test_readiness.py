"""Self-contained M14 readiness tests."""
import importlib.util
import pathlib
import unittest
from unittest.mock import patch

P = pathlib.Path(__file__).with_name("readiness.py")
spec = importlib.util.spec_from_file_location("memory_readiness", P)
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)


class Tests(unittest.TestCase):
    def test_readiness_is_read_only_and_never_assumes_canary(self):
        observed = []
        def subprocess_stub(cmd, **kwargs):
            observed.append(cmd)
            class Result:
                returncode = 0
                stdout = ""
            return Result()
        with patch.object(checks, "protected_dir", return_value=True), \
             patch.object(checks, "protected_file", return_value=True), \
             patch.object(checks, "cluster_state", return_value=True), \
             patch.object(checks, "systemd_unit_exists", return_value=True), \
             patch.object(checks, "accepted_canary", return_value=False):
            result = checks.audit(run=subprocess_stub)
        self.assertFalse(result["m14Ready"])
        self.assertIn("controlledLiveCanary", result["missing"])

    def test_missing_production_prerequisites_reported_without_changes(self):
        with patch.object(checks, "protected_dir", return_value=False), \
             patch.object(checks, "protected_file", return_value=False), \
             patch.object(checks, "protected_executable", return_value=False), \
             patch.object(checks, "cluster_state", return_value=False), \
             patch.object(checks, "systemd_unit_exists", return_value=False):
            result = checks.audit(run=lambda *a, **k: (_ for _ in ()).throw(RuntimeError("must not call")))
        self.assertFalse(result["m14Ready"])
        self.assertIn("sealedPythonRuntime", result["missing"])
        self.assertIn("scopedPostgresRlsAndRoles", result["missing"])

    def test_unsafe_symlinks_or_ancestor_modes_never_pass(self):
        with patch.object(checks.pathlib.Path, "lstat", side_effect=FileNotFoundError()):
            self.assertFalse(checks.protected_dir("/tmp/not-there"))
            self.assertFalse(checks.protected_file("/tmp/not-there"))

    def test_repository_reader_shared_across_agents_and_issues(self):
        import hashlib, json
        repo = "REVREBEL/linear-agents"
        tenant = "tenant-a"
        jobs = [
            {"trustedJob":{"scope":{"tenantId":tenant,"agentId":"agent-a","repositoryId":repo,"issueId":"ABR-1"}}},
            {"trustedJob":{"scope":{"tenantId":tenant,"agentId":"agent-a","repositoryId":repo,"issueId":"ABR-2"}}},
            {"trustedJob":{"scope":{"tenantId":tenant,"agentId":"agent-b","repositoryId":repo,"issueId":"ABR-3"}}},
        ]
        bindings = checks.scope_bindings({"jobs":jobs})
        self.assertEqual(len(bindings), 2)
        self.assertEqual(len({b["reader"] for b in bindings}), 1)
        self.assertEqual(len({b["writer"] for b in bindings}), 2)
        self.assertEqual(len({b["user_id"] for b in bindings}), 1)
        self.assertEqual({b["agent_id"] for b in bindings}, {"agent-a","agent-b"})
        expected_user = hashlib.sha256(json.dumps([tenant,repo],separators=(",",":")).encode()).hexdigest()
        self.assertTrue(all(b["user_id"] == expected_user for b in bindings))

    def test_repository_reader_separates_tenants_and_repositories(self):
        jobs = []
        for tenant, agent, repo, issue in [
            ("tenant-a","agent-a","REVREBEL/linear-agents","ABR-1"),
            ("tenant-b","agent-a","REVREBEL/linear-agents","ABR-1"),
            ("tenant-a","agent-a","REVREBEL/other","ABR-1"),
        ]:
            jobs.append({"trustedJob":{"scope":{"tenantId":tenant,"agentId":agent,"repositoryId":repo,"issueId":issue}}})
        bindings = checks.scope_bindings({"jobs":jobs})
        self.assertEqual(len({b["reader"] for b in bindings}), 3)
        self.assertEqual(len({b["user_id"] for b in bindings}), 3)

class StrictGateTests(unittest.TestCase):
    def test_explicit_production_socket_and_scope_role_parameters(self):
        import types
        scope={"tenantId":"tenant","agentId":"qwen",
               "repositoryId":"REVREBEL/linear-agents","issueId":"ABR-59"}
        manifest={"jobs":[{"trustedJob":{"scope":scope}}]}
        calls=[]
        def run(argv,**kwargs):
            calls.append((argv,kwargs))
            return types.SimpleNamespace(returncode=0,stdout="t\n")
        self.assertTrue(checks.cluster_state(manifest,run))
        argv,kwargs=calls[0]
        self.assertIn("/var/run/postgresql",argv)
        self.assertIn("5433",argv)
        self.assertIn("agent_memory",argv)
        self.assertIn("bindings=", " ".join(argv))
        self.assertIn("bridge_memory_reader",kwargs["input"])
        calls.clear()
        self.assertFalse(checks.cluster_state(manifest,
            lambda argv,**kwargs: types.SimpleNamespace(returncode=0,stdout="f\n")))

    def test_release_or_missing_policy_blocks_readiness(self):
        manifest={"releaseSha":"a"*40,"bridge":{
          "entrypoint":"/opt/services/agent-bridge/linear-agent-bridge/agent-bridge.mjs",
          "releaseSha":"b"*40},"sourceCheckouts":{}}
        rejected = dict(manifest, bridge=dict(manifest["bridge"], entrypoint="/var/lib/bridge-runtime/linear-agent-bridge/agent-bridge.mjs"))
        self.assertFalse(checks.release_matches(rejected))
        with patch.object(checks,"reviewed_checkout",return_value=False):
            self.assertFalse(checks.release_matches(manifest))

    def test_stopped_or_unreviewed_service_unit_denied(self):
        import types
        def unit_stub(state="active",group="agent-bridge",dropin="",execstart=None):
            values={
              "FragmentPath":"/etc/systemd/system/verified-memory-authority.service",
              "DropInPaths":dropin,"User":"root","Group":group,
              "NoNewPrivileges":"yes","ProtectSystem":"strict",
              "ProtectHome":"read-only","PrivateTmp":"yes","ActiveState":state,
               "MainPID":"123","ExecStart":execstart or
                "/usr/bin/python3 -B /var/lib/bridge-memory-authority-code/memory/host-ipc/authority-server.py"}
            return types.SimpleNamespace(returncode=0,
                stdout="\n".join(k+"="+v for k,v in values.items()))
        with patch.object(checks,"protected_file",return_value=True), \
             patch.object(checks.pathlib.Path,"read_bytes",return_value=b"reviewed"), \
             patch.object(checks,"authority_effective_capabilities",return_value=True), \
             patch.object(checks,"authority_process_no_bytecode",return_value=True):
            self.assertTrue(checks.systemd_unit_exists(run=lambda *a,**k:unit_stub()))
            for kwargs in [{"state":"inactive"},{"group":"rebel"},
                           {"dropin":"/etc/systemd/system/override.conf"}]:
                self.assertFalse(checks.systemd_unit_exists(
                    run=lambda *a,**k:unit_stub(**kwargs)))
            # A correct Python interpreter and -B prefix do not authorize
            # another script, a suffix argument or the wrong executable.
            for wrong in [
                "/usr/bin/python3 -B /tmp/other-authority.py",
                "/usr/bin/python3 -B /var/lib/bridge-memory-authority-code/memory/host-ipc/authority-server.py --unsafe",
                "/usr/bin/python3 /var/lib/bridge-memory-authority-code/memory/host-ipc/authority-server.py",
            ]:
                self.assertFalse(checks.systemd_unit_exists(
                    run=lambda *a, candidate=wrong, **k:unit_stub(execstart=candidate)))
            # A daemon-reload without restarting the old MainPID cannot pass.
            with patch.object(checks,"authority_process_no_bytecode",return_value=False):
                self.assertFalse(checks.systemd_unit_exists(run=lambda *a,**k:unit_stub()))

    def test_readiness_requires_private_root_and_live_bridge_identity(self):
        import types
        with patch.object(checks.pathlib.Path,"lstat") as fake:
            def st(self):
                return types.SimpleNamespace(st_uid=0,st_mode=0o040755)
            fake.side_effect=lambda *a,**k:st(None)
            self.assertFalse(checks.protected_dir("/var/lib/bridge-memory-authority",0o700))
        self.assertFalse(checks.bridge_identity(None))
        m={"bridge":{"pid":123,"startTicks":"120"}}
        with patch.object(checks.pathlib.Path,"read_text",
                          return_value="123 (node) S "+ "0 "*19 +"999 0"):
            self.assertFalse(checks.bridge_identity(m,run=lambda *a,**k:
                types.SimpleNamespace(returncode=0,stdout="222")))

class ProductionSchemaPathTests(unittest.TestCase):
    def test_sql_fingerprints_are_schema_independent(self):
        source = (pathlib.Path(__file__).resolve().parent / "db-gate.sql").read_text()
        self.assertIn("SET search_path=memu,public;",source)
        self.assertIn("expected_policies",source)
        self.assertIn("bridge_segment_select",source)

    def test_unit_grants_only_dac_read_not_dac_override(self):
        source = (pathlib.Path(__file__).resolve().parent / "verified-memory-authority.service").read_text()
        self.assertIn("CapabilityBoundingSet=CAP_DAC_READ_SEARCH",source)
        self.assertNotIn("CAP_DAC_OVERRIDE",source.split("CapabilityBoundingSet=",1)[1])
        self.assertIn("ProtectHome=read-only",source)

class ActiveAuthorityCapabilitiesTests(unittest.TestCase):
    def test_effective_process_capability_must_match_exact_dac_read_search(self):
        def status(effective, permitted=None, bounded=None):
            def hx(value): return f"{value:016x}"
            return ("Name:\tpython3\n"
                    f"CapEff:\t{hx(effective)}\n"
                    f"CapPrm:\t{hx(effective if permitted is None else permitted)}\n"
                    f"CapBnd:\t{hx(effective if bounded is None else bounded)}\n")
        self.assertTrue(checks.authority_effective_capabilities(123,
            read_text=lambda:status(4)))
        for values in [status(0),status(6),status(4,bounded=0),
                       status(4,permitted=0),"CapEff:\t0004\n",
                       "CapEff:\tinvalid\n"]:
            with self.subTest(status=values):
                self.assertFalse(checks.authority_effective_capabilities(123,
                    read_text=lambda value=values:value))
        self.assertFalse(checks.authority_effective_capabilities(0,
            read_text=lambda:status(4)))

    def test_installed_unit_rejected_when_running_process_lacks_capability(self):
        import types
        values={"FragmentPath":"/etc/systemd/system/verified-memory-authority.service",
            "DropInPaths":"","User":"root","Group":"agent-bridge",
            "NoNewPrivileges":"yes","ProtectSystem":"strict",
            "ProtectHome":"read-only","PrivateTmp":"yes",
            "ActiveState":"active","MainPID":"123",
            "ExecStart":"/usr/bin/python3 -B /var/lib/bridge-memory-authority-code/memory/host-ipc/authority-server.py"}
        output="\n".join(k+"="+v for k,v in values.items())
        result=types.SimpleNamespace(returncode=0,stdout=output)
        with patch.object(checks,"protected_file",return_value=True), \
             patch.object(checks.pathlib.Path,"read_bytes",return_value=b"reviewed"), \
             patch.object(checks,"authority_effective_capabilities",return_value=False):
            self.assertFalse(checks.systemd_unit_exists(run=lambda *a,**k:result))

class ImmutableOperatorBytecodeTests(unittest.TestCase):
    EXPECTED_EXEC = ("/usr/bin/python3 -B " +
        "/var/lib/bridge-memory-authority-code/memory/host-ipc/authority-server.py")

    @staticmethod
    def active_directives(source, key):
        # systemd comments are never active directives.
        return [line.split("=", 1)[1].strip() for line in source.splitlines()
                if line.startswith(key + "=")]

    def test_reviewed_authority_unit_disables_python_bytecode_writes(self):
        source=(pathlib.Path(__file__).resolve().parent /
                "verified-memory-authority.service").read_text()
        self.assertEqual(self.active_directives(source,"Environment"),
                         ["PYTHONDONTWRITEBYTECODE=1"])
        self.assertEqual(self.active_directives(source,"ExecStart"),
                         [self.EXPECTED_EXEC])

    def test_commented_settings_cannot_satisfy_active_unit_checks(self):
        deceptive=("# Environment=PYTHONDONTWRITEBYTECODE=1\\n"
                   "# ExecStart=" + self.EXPECTED_EXEC + "\\n"
                   "Environment=PYTHONDONTWRITEBYTECODE=0\\n"
                   "ExecStart=/usr/bin/python3 " +
                   "/var/lib/bridge-memory-authority-code/memory/host-ipc/authority-server.py\\n")
        self.assertNotEqual(self.active_directives(deceptive,"Environment"),
                            ["PYTHONDONTWRITEBYTECODE=1"])
        self.assertNotEqual(self.active_directives(deceptive,"ExecStart"),
                            [self.EXPECTED_EXEC])

    def test_current_main_pid_must_have_no_bytecode_argv_and_environment(self):
        pid=123
        expected=b"/usr/bin/python3\x00-B\x00" + (
            checks.CODE+"/memory/host-ipc/authority-server.py").encode() + b"\x00"
        env=b"HOME=/nonexistent\x00PYTHONDONTWRITEBYTECODE=1\x00"
        def observe(cmd,environment):
            def reader(filename):
                return cmd if filename.endswith("/cmdline") else environment
            return checks.authority_process_no_bytecode(pid,read_bytes=reader)
        self.assertTrue(observe(expected,env))
        for incorrect in [
            (expected.replace(b"-B\x00",b""),env),
            (expected.replace(b"authority-server.py",b"other.py"),env),
            (expected+b"--extra\x00",env),
            (expected,b"HOME=/root\x00"),
            (expected,env.replace(b"=1",b"=0")),
            (expected,env+b"PYTHONDONTWRITEBYTECODE=1\x00"),
        ]:
            with self.subTest(incorrect=incorrect):
                self.assertFalse(observe(*incorrect))
        self.assertFalse(checks.authority_process_no_bytecode(0, read_bytes=lambda _: expected))
        self.assertFalse(checks.authority_process_no_bytecode(pid, read_bytes=lambda _: (_ for _ in ()).throw(OSError())))

    def test_structured_systemd_execstart_matches_exact_reviewed_script(self):
        good=("{ path=/usr/bin/python3 ; argv[]=" + self.EXPECTED_EXEC +
              " ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] }")
        self.assertTrue(checks.reviewed_authority_execstart(good))
        for wrong in [
            good.replace("authority-server.py", "other.py"),
            good.replace(" -B ", " "),
            good.replace(" ; ignore_errors=no", " --unsafe ; ignore_errors=no"),
            good.replace("path=/usr/bin/python3", "path=/tmp/python3"),
            self.EXPECTED_EXEC + " --unsafe",
        ]:
            self.assertFalse(checks.reviewed_authority_execstart(wrong))

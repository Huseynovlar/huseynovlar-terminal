import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

import demo_acceptance as demo
import demo_report
from mt5_reference import collect
from release_preflight import candidate
from stand import Stand, plan_input


class AcceptanceTest(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory(prefix="stage7-native-demo.")
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name)
        self.config = demo.read_json(demo.HERE / "config.example.json")
        self.config["installation"] = "stage7-native-demo-fixture"

    def write_plan(self):
        demo.write_private(self.state / "config.json", self.config)
        plan = demo.read_json(demo.HERE / "plan.example.json")
        demo.write_private(self.state / "plan.json", plan)
        return plan

    def test_check_demo_configuration_and_windows_without_network(self):
        plan = self.write_plan()
        self.assertEqual(demo.private_state(self.state), self.state.resolve())
        self.assertEqual(demo.demo_plan(self.state, demo.demo_config(self.state)), plan)
        self.config["backend_origin"] = "https://terminal.huseynovlar.org."
        (self.state / "config.json").write_text(json.dumps(self.config))
        with self.assertRaises(demo.DemoError):
            demo.demo_config(self.state)

    def test_compose_targets_only_the_dedicated_project(self):
        with patch.object(demo, "run") as runner:
            instance = demo.Demo(self.state.resolve())
            instance.compose("stop", "gateway")
            command = runner.call_args.args[0]
            self.assertEqual(command[:3], demo.DOCKER)
            self.assertEqual(command[command.index("-p") + 1], instance.project)
            self.assertEqual(command[command.index("-f") + 1], str(demo.HERE / "compose.yml"))
            self.assertEqual(command[-2:], ["stop", "gateway"])
            instance.compose("down")
            self.assertEqual(runner.call_args.args[0][-3:], ["--profile", "native-account", "down"])

    def test_stand_gateway_joins_only_the_witness_network(self):
        demo.write_private(self.state / "stand.json", demo.read_json(demo.HERE / "stand.example.json"))
        stand = Stand(self.state)
        self.assertEqual(stand.origin, "https://stage7-demo.localhost:19443")
        self.assertNotEqual(stand.demo.project, stand.project)
        demo.write_private(self.state / "stand-live.json", {"project": stand.project})
        gateway = demo.Demo(self.state)
        self.assertEqual(gateway.env["NATIVE_STAGE7_STAND_EDGE"], stand.project + "_edge")
        self.assertIn(str(demo.HERE / "gateway-stand.compose.yml"), gateway.compose_files)
        (self.state / "stand-live.json").write_text('{"project":"other"}')
        with self.assertRaises(demo.DemoError):
            demo.Demo(self.state)

    def test_stand_rejects_live_and_malformed_operator_input(self):
        plan = demo.read_json(demo.HERE / "stand.example.json")
        path = self.state / "stand.json"
        plan["demo_accounts"]["b"]["server"] = "Example-MT5Real"
        demo.write_private(path, plan)
        with self.assertRaises(demo.DemoError):
            plan_input(self.state)
        plan["demo_accounts"]["b"]["server"] = plan["demo_accounts"]["a"]["server"]
        plan["windows"]["w2"] = plan["windows"]["w1"]
        path.write_text(json.dumps(plan))
        with self.assertRaises(demo.DemoError):
            plan_input(self.state)

    def test_empty_history_cannot_pass_and_release_override_is_disabled(self):
        alias = "a"
        checks = {"unverified_deals": "PASS", "unverified_historical_orders": "PASS"}
        cases = {f"{alias}-investor-{window}": {"tickets": {
            key: {"status": "PASS", "observed": 0} for key in ("deals", "historical_orders")
        }} for window in ("w1", "w2")}
        self.assertEqual(set(demo_report.nonempty_history(cases, {alias: checks}, alias).values()), {"UNVERIFIED"})
        tree = "a" * 40
        report = {"schema_version": 4, "build": {"git_tree": tree}, "diagnostic_acceptance": "PASS",
                  "container": {"readyz": 503}, "same_session_identity": "BLOCKED",
                  "financial_publication_and_ledger": "BLOCKED", "real_account_acceptance": "BLOCKED",
                  "stand": {"bootstrap": "PASS", "audit": "PASS", "shutdown": "PASS"}}
        image = "registry.example/native@sha256:" + "e" * 64
        rendered = candidate(tree, report, image, tree)
        self.assertEqual(rendered["services"]["gateway"]["environment"]["NATIVE_MT5_ACCOUNT_ENABLED"], "false")
        report["same_session_identity"] = "PASS"
        with self.assertRaises(demo.DemoError):
            candidate(tree, report, image, tree)

    def test_official_reference_captures_reported_totals_and_rejects_another_session(self):
        sdk = unittest.mock.Mock(ACCOUNT_TRADE_MODE_DEMO=0)
        sdk.terminal_info.return_value = SimpleNamespace(connected=True, path=self.state, data_path=self.state)
        account = SimpleNamespace(login=101, server="Broker-Demo", company="Demo Broker", trade_mode=0,
                                  trade_allowed=False, currency="USC", currency_digits=2, balance=250,
                                  credit=2.5, equity=263.5, margin=25, margin_free=238.5, margin_level=1054, profit=11)
        sdk.account_info.return_value = account
        sdk.positions_get.return_value = [SimpleNamespace(ticket=9007199254740993)]
        sdk.orders_get.return_value = []
        identity = {"login": "101", "server": "Broker-Demo"}
        state = self.state.resolve()
        result = collect(sdk, state / "terminal64.exe", state, identity, "Demo Broker", None, True)
        self.assertEqual(result["snapshot"]["margin_level"], "1054")
        self.assertEqual(result["snapshot"]["floating_pnl"], "11")
        self.assertEqual(result["positions"], ["9007199254740993"])
        account.login = 202
        with self.assertRaises(ValueError):
            collect(sdk, state / "terminal64.exe", state, identity, "Demo Broker", None, True)
        self.assertEqual(sdk.shutdown.call_count, 2)

    def test_runtime_acceptance_automatically_rolls_back_and_records_failure(self):
        self.write_plan()
        demo.write_private(self.state / "build.json", {})
        instance = demo.Demo(self.state)
        for fails in (False, True):
            with self.subTest(fails=fails), patch.object(instance, "compose", return_value="") as compose:
                with patch.object(instance, "start", return_value={}, side_effect=demo.DemoError if fails else None):
                    if fails:
                        with self.assertRaises(demo.DemoError):
                            instance.runtime()
                    else:
                        instance.runtime()
                self.assertEqual(
                    [call.args for call in compose.call_args_list],
                    [("ps", "-a", "-q", "gateway"), ("stop", "gateway"), ("ps", "-q", "gateway"),
                     ("down",), ("ps", "-a", "-q", "gateway")],
                )
            report = demo.read_json(self.state / "runtime-acceptance.json")
            self.assertEqual(report["runtime"], "FAIL" if fails else "PASS")
            self.assertEqual((report["rollback"], report["cleanup"]), ("PASS", "PASS"))
            (self.state / "runtime-acceptance.json").unlink()

    def test_final_cleanup_requires_the_project_network_to_be_gone(self):
        instance = demo.Demo(self.state)
        with patch.object(instance, "compose", return_value=""), patch.object(instance, "docker") as docker:
            docker.return_value = "test-network"
            with self.assertRaises(demo.DemoError):
                instance.finish()
            self.assertFalse((self.state / "final-cleanup.json").exists())
            docker.return_value = ""
            instance.finish()
            self.assertEqual(docker.call_args.args[-1], f"label=com.docker.compose.project={instance.project}")
            self.assertEqual(demo.read_json(self.state / "final-cleanup.json")["status"], "PASS")

    def test_report_rejects_mismatched_live_pool_and_excludes_unknown_metadata(self):
        self.write_plan()
        demo.write_private(self.state / "live-observation.json", {
            "healthz": 200, "readyz": 503, "status": 200,
            "pool": {"directory_available": True, "active": 0, "captures": 0, "published_snapshots": 0,
                     "accepted_history_windows": 0, "sensitive": "discarded"},
        })
        result = demo_report.report(self.state)
        self.assertEqual(result["runtime"]["live_pool"], "FAIL")
        self.assertEqual(result["diagnostic_acceptance"], "FAIL")
        self.assertNotIn("discarded", json.dumps(result))

    def test_report_checks_flags_and_exact_tickets_without_exposing_amounts(self):
        case = "a-investor-w1"
        reference = demo.read_json(demo.HERE / "reference.example.json")[case]
        reference["deals"] = ["9007199254740993"]
        account = {
            "observed_at": reference["snapshot"]["observed_at"], "currency": "USD", "currency_digits": 2,
            "reported_balance": 150.5, "reported_credit": 10.24,
            "broker_server": "Example-MT5Demo", "broker_company": "Example Broker",
            "broker_access": {"flags": 8, "investor_mode": True, "account_kind": 1},
            "investor_access": "INVESTOR_ACCESS_UNVERIFIED",
            "account_observation": {"generation": 1, "wire_flags": 8, "body_bytes": 6496},
        }
        history = {"requested_from": reference["window"]["from"], "requested_until": reference["window"]["until"],
                   "unverified_deals": [{"Ticket": 9007199254740993}], "unverified_historical_orders": None}
        demo.write_private(self.state / f"{case}.result.json", {"outcome": "CAPTURED"})
        demo.write_private(self.state / f"{case}.evidence.json", {
            "account": account, "history": history, "initial_account_observation": account["account_observation"],
            "wire": {"generation": 1, "received_frames": 6},
        })
        result = demo_report.compare_case(self.state, case, reference)
        self.assertEqual(result["checks"]["investor_mode"], "PASS")
        self.assertEqual(result["checks"]["response_binding"], "PASS")
        self.assertEqual(result["amounts"]["balance"], "PASS")
        self.assertEqual(result["amounts"]["credit"], "FAIL")
        self.assertEqual(result["amounts"]["equity"], "BLOCKED")
        self.assertEqual(result["tickets"]["deals"]["status"], "PASS")
        self.assertEqual(result["tickets"]["historical_orders"]["status"], "UNVERIFIED")
        self.assertNotIn("9007199254740993", json.dumps(result))
        self.assertNotIn("150.5", json.dumps(result))

    def test_negative_case_requires_explicit_broker_rejection(self):
        for alias, outcome in (("a", "ERROR"), ("b", "LOGIN_REJECTED")):
            demo.write_private(self.state / f"{alias}-wrong.result.json", {"outcome": outcome, "diagnostic": {
                "stage": "login", "class": "login_rejected", "command": 28, "status": 3, "secret": "omit",
            } if alias == "b" else None})
        self.assertEqual(demo_report.compare_case(self.state, "a-wrong", {})["checks"]["authentication"], "BLOCKED")
        self.assertEqual(demo_report.compare_case(self.state, "b-wrong", {})["checks"]["authentication"], "PASS")
        self.assertNotIn("omit", json.dumps(demo_report.compare_case(self.state, "b-wrong", {})))

    def test_negative_probe_stops_before_subprocess_without_matching_demo_confirmation(self):
        self.write_plan()
        instance = demo.Demo(self.state)
        with patch.object(instance, "use_build", return_value={"probe_sha256": "example"}), \
                patch.object(demo.subprocess, "run") as command:
            with self.assertRaises(demo.DemoError):
                instance.probe("a-master")
            demo.write_private(self.state / "a-investor-w1.result.json", {
                "demo_investor_confirmed": True, "demo_binding": "made-for-another-account",
            })
            with self.assertRaises(demo.DemoError):
                instance.probe("a-wrong")
            command.assert_not_called()

    def test_single_demo_report_retains_closed_real_account_and_verifier_gates(self):
        self.write_plan()
        report = demo_report.report(self.state)
        self.assertEqual(set(report["cases"]), {case for case in demo.CASES if case.startswith("a-")})
        self.assertEqual(report["diagnostic_acceptance"], "BLOCKED")
        self.assertEqual(report["same_session_identity"], "BLOCKED")
        self.assertEqual(report["real_account_acceptance"], "BLOCKED")
        self.assertNotIn("100001", json.dumps(report))

    def test_duplicates_are_rejected(self):
        result = demo_report.ticket_counts([{"Ticket": 123}, {"Ticket": 123}], ["123"])
        self.assertEqual(result["status"], "FAIL")
        self.assertEqual(result["duplicates"], 1)


if __name__ == "__main__":
    unittest.main()

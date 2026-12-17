"""Exercise the sandbox scripts offline with a temporary Hermes profile."""

import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import install
import receiver


class TestSetup(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.enterContext(patch("receiver.healthy", return_value=True))
        self.values = {}
        self.config = SimpleNamespace(get_env_value=self.values.get,
                                      save_env_value_secure=Mock(side_effect=self.values.__setitem__))
        self.routes = {}
        self.key = "mcp-beachside-123"
        self.script = f"beachside-{self.key}-0123456789abcdef.py"
        self.webhook = SimpleNamespace(
            _load_subscriptions=lambda: self.routes,
            _replace_subscription=Mock(side_effect=lambda key, value, old: self.routes.update({key: value})),
            _MISSING_SUBSCRIPTION=object(),
        )
        gateway = SimpleNamespace(platforms={"webhook": SimpleNamespace(enabled=True, extra={})})
        events = SimpleNamespace(_route_name=lambda *args: self.key, _load_state=dict,
                                 _event_prompt=lambda server, name, prompt: prompt,
                                 _new_secret=lambda: "generated", _callback_base=lambda: None)
        modules = patch.dict(sys.modules, {
            "hermes_cli": SimpleNamespace(config=self.config, webhook=self.webhook),
            "hermes_constants": SimpleNamespace(get_hermes_home=lambda: self.home),
            "terminal_backends.local": SimpleNamespace(build_subprocess_env=dict),
            "gateway.config": SimpleNamespace(Platform=SimpleNamespace(WEBHOOK="webhook"),
                                              load_gateway_config=lambda **kw: gateway),
            "tools.mcp": SimpleNamespace(events=events),
        })
        modules.start()
        self.addCleanup(modules.stop)
        self.request = {"route": self.key, "source": {"project": "17"}, "program": "pass"}
        self.token_key = "BEACHSIDE_INBOX_123_SENTRY_TOKEN"

    @patch("install.subprocess.run")
    def test_install_checks_access_before_saving_and_tolerates_repeats(self, run):
        self.assertEqual(install.install(self.request), {"error": "missing"})
        run.assert_not_called()
        self.values["SENTRY_READ_TOKEN"] = "test-value"
        run.return_value.returncode = 1
        self.assertEqual(install.install(self.request), {"error": "denied"})
        self.config.save_env_value_secure.assert_not_called()
        run.return_value.returncode = 0
        receipt = install.install(self.request)
        self.assertEqual(run.call_args.kwargs["env"], {self.token_key: "test-value"})
        self.assertNotIn("test-value", str(run.call_args.args))
        path = self.home / "scripts" / receipt["script"]
        self.assertNotIn("test-value", path.read_text())
        self.assertEqual(install.install(self.request), receipt)
        self.config.save_env_value_secure.assert_called_once()

        path.write_text("local edit")
        self.request["readToken"] = "replacement"
        self.assertEqual(install.install(self.request), {"error": "changed"})
        self.assertEqual(path.read_text(), "local edit")
        self.assertEqual(self.values[self.token_key], "test-value")

    def test_real_check_subprocess_validates_the_proposed_token_before_saving(self):
        self.request["source"].update(host="sentry.invalid", org="team")
        # Stand in for the network and a profile which always returns stale credentials.
        self.request["program"] = """
import io, sys, types, urllib.request
sys.modules['hermes_cli.config'] = types.SimpleNamespace(get_env_value=lambda key: "stale")
def respond(request, timeout):
    if request.get_header("Authorization") != "Bearer candidate":
        raise ValueError("denied")
    return io.BytesIO(b"[]")
urllib.request.build_opener = lambda *args: types.SimpleNamespace(open=respond)
""" + Path(__file__).with_name("production.py").read_text()
        for previous in (None, "stale"):
            self.values[self.token_key] = previous
            self.request["readToken"] = "rejected"
            self.assertEqual(install.install(self.request), {"error": "denied"})
            self.assertEqual(self.values[self.token_key], previous)
            self.request["readToken"] = "candidate"
            self.assertIn("script", install.install(self.request))
            self.assertEqual(self.values[self.token_key], "candidate")

    @patch("install.subprocess.run")
    def test_failed_credential_write_or_readback_does_not_confirm_install(self, run):
        self.request["readToken"] = "test-value"
        run.return_value.returncode = 0
        for effect in (None, OSError("offline")):
            self.config.save_env_value_secure.side_effect = effect
            self.assertEqual(install.install(self.request), {"error": "credential"})

    def test_reader_follows_the_inbox_across_routes_without_crossing_inboxes(self):
        current = {"mcp": "https://cloud.example.org/api/inboxes/abc/mcp", "inbox": "alerts",
                   "subscription": {"name": "demo.issue", "arguments": {"inboxId": "abc"}}}
        installed = receiver.setup({**current, "action": "prepare", "reader": None, "key": self.key,
                                    "port": 8644, "base": "https://example.org",
                                    "token": "bci_" + "a" * 43})
        self.key = "mcp-beachside-456"
        revised = {**current, "action": "probe",
                   "subscription": {"name": "demo.issue.v2", "arguments": {"inboxId": "abc"}}}
        probe = receiver.setup(revised)
        self.assertIsNone(probe["id"])
        self.assertEqual(probe["reader"], installed["reader"])
        other = {**current, "action": "probe", "mcp": "https://cloud.example.org/api/inboxes/def/mcp",
                 "subscription": {"name": "demo.issue", "arguments": {"inboxId": "def"}}}
        self.assertIsNone(receiver.setup(other)["reader"])
        self.config.save_env_value_secure.assert_called_once()

    def test_task_change_cannot_overwrite_a_concurrent_edit_or_confirm_a_failed_save(self):
        start = {"action": "prepare", "key": self.key, "reader": None, "inbox": "alerts",
                 "port": 8644, "base": "https://example.org", "token": "bci_" + "a" * 43,
                 "mcp": "https://cloud.example.org/mcp",
                 "subscription": {"name": "sentry.issue", "arguments": {"inboxId": "abc"}}}
        installed = receiver.setup(start)
        current = {"url": "https://example.org/webhooks/" + self.key, "id": "sub_" + "a" * 48}
        state = {"subscription_id": current["id"], "url": current["url"], "refresh_before": None}
        sys.modules["tools.mcp"].events._load_state = lambda: {self.key: state}
        task = {**start, **installed, "token": None, "taskOnly": current, "instructions": "Draft a fix"}
        self.webhook._replace_subscription.reset_mock()
        with self.assertRaisesRegex(receiver.Problem, "changed"):
            receiver.setup({**task, "taskOnly": {**current, "id": "different"}})
        self.routes[self.key]["prompt"] = "newer"
        with self.assertRaisesRegex(receiver.Problem, "changed"):
            receiver.setup(task)
        self.webhook._replace_subscription.assert_not_called()
        self.webhook._replace_subscription.side_effect = None
        with self.assertRaisesRegex(receiver.Problem, "changed"):
            receiver.setup({**task, "revision": receiver.revision(self.routes[self.key])})
        self.assertEqual(self.routes[self.key]["prompt"], "newer")
        self.config.save_env_value_secure.assert_called_once()

    def test_prepare_only_installs_a_script_for_this_route_and_preserves_other_settings(self):
        token = "bci_" + "a" * 43
        prepare = {"action": "prepare", "key": self.key, "reader": receiver.label(token),
                   "port": 8644, "inbox": "alerts", "base": "https://example.org",
                   "mcp": "https://cloud.example.org/mcp",
                   "subscription": {"name": "sentry.issue", "arguments": {"inboxId": "abc"}}}
        for invalid in ("../" + self.script, self.script.replace("123-", "456-")):
            with self.assertRaisesRegex(receiver.Problem, "changed"):
                receiver.setup({**prepare, "script": invalid})
        self.assertEqual(self.routes, {})
        receiver.setup({**prepare, "reader": None, "token": token, "instructions": "Investigate"})
        before = self.routes[self.key]
        self.assertNotIn("script", before)
        probe = {**prepare, "action": "probe"}
        plain = receiver.setup(probe)
        self.assertFalse(plain["filtered"])
        self.assertEqual(plain["revision"], receiver.revision(before))
        prepare["revision"] = plain["revision"]
        installed = receiver.setup({**prepare, "script": self.script})
        self.assertEqual(self.routes[self.key], {**before, "script": self.script})
        filtered = receiver.setup(probe)
        self.assertTrue(filtered["filtered"])
        self.assertEqual(filtered["revision"], installed["revision"])
        self.assertNotEqual(filtered["revision"], plain["revision"])
        prepare["revision"] = filtered["revision"]
        self.webhook._replace_subscription.reset_mock()
        receiver.setup({**prepare, "script": self.script})
        receiver.setup(prepare)
        self.webhook._replace_subscription.assert_not_called()
        self.assertEqual(self.routes[self.key]["script"], self.script)
        self.routes[self.key]["script"] = f"beachside-{self.key}-a.py"
        self.assertFalse(receiver.setup(probe)["filtered"])


if __name__ == "__main__":
    unittest.main()

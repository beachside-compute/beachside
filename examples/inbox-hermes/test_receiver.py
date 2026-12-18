"""Offline tests for the Hermes listener and MCP response boundaries."""

import subprocess
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import receiver


class TestReceiver(unittest.TestCase):
    @patch("receiver.subprocess.run")
    @patch("receiver.healthy", return_value=True)
    def test_enabled_setting_is_persisted_without_restarting_a_healthy_listener(self, health, run):
        config = Mock()
        receiver.ensure_listener(config, 8644, False)
        receiver.ensure_listener(config, 8644, True)
        config.save_config.assert_called_once_with(
            {"platforms": {"webhook": {"enabled": True}}}, merge_existing=True)
        run.assert_not_called()

    @patch("receiver.sys.executable", "/venv/bin/python")
    @patch("receiver.os.access", return_value=True)
    @patch("receiver.Path.is_file", return_value=True)
    @patch("receiver.subprocess.run")
    @patch("receiver.healthy", side_effect=[False, True])
    def test_stopped_listener_uses_its_own_hermes_executable(self, health, run, exists, access):
        config = Mock()
        run.return_value.returncode = 0
        receiver.ensure_listener(config, 8644, True)
        self.assertEqual(run.call_args.args[0], ["/venv/bin/hermes", "gateway", "restart"])
        self.assertEqual(health.call_count, 2)
        config.save_config.assert_not_called()

    @patch("receiver.healthy", return_value=False)
    @patch("receiver.Path.is_file", return_value=False)
    def test_missing_or_timed_out_gateway_has_a_specific_diagnostic(self, exists, health):
        for error in (FileNotFoundError(), subprocess.TimeoutExpired("hermes", 60)):
            with patch("receiver.subprocess.run", side_effect=error) as run:
                with self.assertRaisesRegex(receiver.Problem, "^gateway$"):
                    receiver.ensure_listener(Mock(), 8644, True)
                self.assertEqual(run.call_args.args[0][0], "hermes")

    @patch("receiver.rpc")
    def test_unusable_event_descriptors_and_grants_are_distinguished(self, rpc):
        event = {"name": "build.failed", "arguments": {"inboxId": "one"}}
        events = SimpleNamespace(_load_state=dict, _subscribe_params=lambda *args: {"ttlMs": None})
        item = {"name": event["name"], "delivery": ["webhook"]}
        valid = {**item, "inputSchema": {"properties": {"inboxId": {"const": "one"}}}}
        for reply in (None, {"events": [item]}, {"events": [None, {**item, "inputSchema": []}]}):
            rpc.side_effect = [reply]
            with self.assertRaisesRegex(receiver.Problem, "^discovery$"):
                receiver.subscribe(events, "", "", "", "key", {"mcp_event": event})
        grant = {"id": "sub_" + "0" * 48, "cursor": "initial"}
        for reply in (None, grant, {"refreshBefore": None}, {**grant, "refreshBefore": None, "cursor": []}):
            rpc.side_effect = [{"events": [None, valid]}, reply]
            with self.assertRaisesRegex(receiver.Problem, "^ttl$"):
                receiver.subscribe(events, "", "", "", "key", {"mcp_event": event})

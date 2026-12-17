"""Offline acceptance test. Run with the Hermes interpreter in a new process."""

import asyncio
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import tempfile
import time
from unittest.mock import patch

import receiver


async def verify():
    from aiohttp import ClientSession
    from aiohttp.test_utils import unused_port
    from gateway.config import PlatformConfig
    from gateway.platforms import webhook_ingress
    from gateway.platforms.webhook import WebhookAdapter
    from hermes_cli import config, webhook
    from tools.mcp import events

    extra = {"host": "127.0.0.1", "port": unused_port()}
    config.save_config({"platforms": {"webhook": {"enabled": True, "extra": extra}}})
    settings = PlatformConfig(enabled=True, extra=extra)
    request = {
        "action": "probe", "inbox": "demo", "mcp": "https://cloud.example.org/mcp",
        "subscription": {"name": "demo.created", "arguments": {"inboxId": "test"}},
    }
    probe = receiver.setup(request)
    key = probe["key"]
    token = "bci_" + secrets.token_urlsafe(32)
    args = {**request, **probe, "base": "https://receiver.example.org:9443"}
    admissions = []

    async def admit(adapter, event):
        admissions.append(event)

    async def deliver(body, valid=True):
        message = json.dumps(body).encode()
        timestamp = str(int(time.time()))
        delivery = secrets.token_hex(16)
        data = f"{delivery}.{timestamp}.".encode() + message
        secret = webhook._load_subscriptions()[key]["secret"]
        mac = hmac.digest(base64.b64decode(secret[6:]), data, hashlib.sha256)
        signature = base64.b64encode(mac).decode() if valid else "bad"
        headers = {"webhook-id": delivery, "webhook-timestamp": timestamp,
                   "webhook-signature": "v1," + signature, "content-type": "application/json"}
        async with ClientSession() as client:
            url = f"http://127.0.0.1:{probe['port']}/webhooks/{key}"
            async with client.post(url, data=message, headers=headers) as response:
                return response.status, await response.json()

    async def server(method, params):
        if method == "events/list":
            return {"events": [{"name": "demo.created", "delivery": ["webhook"],
                                "inputSchema": {"properties": {"inboxId": {"const": "test"}}}}]}
        assert method == "events/subscribe" and params["ttlMs"] is None
        assert params["delivery"]["url"] == args["base"] + "/webhooks/" + key
        challenge = secrets.token_hex(16)
        status, answer = await deliver({"type": "verification", "challenge": challenge})
        assert status == 200 and answer == {"challenge": challenge} and not admissions
        return {"id": "sub_" + "a" * 48, "refreshBefore": None, "cursor": "0.start"}

    loop = asyncio.get_running_loop()

    def rpc(endpoint, credential, method, params):
        assert endpoint == args["mcp"] and credential == token
        return asyncio.run_coroutine_threadsafe(server(method, params), loop).result(timeout=10)

    adapter = WebhookAdapter(settings)
    assert await adapter.connect()
    try:
        installed = await asyncio.to_thread(receiver.setup, {**args, "action": "prepare", "token": token,
                                    "instructions": "Record the incident."})
        with patch.object(receiver, "rpc", rpc):
            grant = await asyncio.to_thread(receiver.setup, {**args, **installed, "action": "subscribe"})
        assert receiver.setup(request)["id"] == grant["id"]
        assert events._refresh_due_at(events._load_state()[key]) == float("inf")
        other = receiver.setup({**request, "mcp": "https://cloud.example.org/other/mcp"})
        assert other["reader"] is None
    finally:
        await adapter.disconnect()

    adapter = WebhookAdapter(settings)
    assert await adapter.connect()
    try:
        with patch.object(webhook_ingress, "admit_producer", admit):
            event = {"eventId": "e1", "name": "demo.created", "data": [None, {"s": "{eventId}"}]}
            assert (await deliver(event, valid=False))[0] >= 400 and not admissions
            assert (await deliver(event))[0] == 202
            assert len(admissions) == 1 and admissions[0].message_id == "mcp-event:e1"
            assert "Record the incident." in admissions[0].text and '"{eventId}"' in admissions[0].text
            before = webhook._load_subscriptions()[key]
            current = receiver.setup(request)
            change = {**args, "action": "prepare", "reader": current["reader"],
                      "revision": current["revision"], "taskOnly": {"id": grant["id"], "url": current["url"]},
                      "instructions": "Propose a draft PR for a verified fix."}
            with patch.object(receiver, "ensure_listener", side_effect=AssertionError):
                updated = receiver.setup(change)
            assert updated["reader"] == installed["reader"]
            assert updated["revision"] != current["revision"]
            after = webhook._load_subscriptions()[key]
            assert after == {**before, "prompt": after["prompt"]}
            assert receiver.setup(request)["id"] == grant["id"]
            assert (await deliver({**event, "eventId": "e2"}))[0] == 202
            assert len(admissions) == 2 and "Propose a draft PR" in admissions[1].text
            assert "Record the incident." not in admissions[1].text
            assert (await deliver({"type": "terminated"}))[0] == 200
            assert len(admissions) == 2 and key not in events._load_state()
            assert key not in webhook._load_subscriptions()
            revised = receiver.setup({**request, "subscription": {
                **request["subscription"], "name": "demo.created.v2"}})
            assert revised["key"] != key and revised["id"] is None
            assert revised["reader"] == installed["reader"]
    finally:
        await adapter.disconnect()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home:
        path = os.environ.get("PATH", os.defpath)
        os.environ.clear()
        os.environ.update(PATH=path, HOME=home, HERMES_HOME=str(Path(home) / ".hermes"),
                          HERMES_TELEMETRY="false")
        asyncio.run(verify())
    print("PASS signed challenge, no expiry, restart, forged signature, hot task update, revocation and rediscovery")

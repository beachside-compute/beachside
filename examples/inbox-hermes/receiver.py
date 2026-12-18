"""Run with the existing Hermes interpreter via beachside exec. Only emit receipts."""

import contextlib
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit


class Problem(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def rpc(endpoint, token, method, params):
    version = "2026-07-28"
    headers = {
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
        "Authorization": "Bearer " + token,
        "Mcp-Protocol-Version": version,
        "Mcp-Method": method,
    }
    if "name" in params:
        headers["Mcp-Name"] = params["name"]
    meta = {"io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {
                "extensions": {"io.modelcontextprotocol/events": {}}}}
    call = {"jsonrpc": "2.0", "id": 1, "method": method, "params": {**params, "_meta": meta}}
    request = urllib.request.Request(endpoint, json.dumps(call).encode(), headers)
    with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as response:
        body = json.load(response)
    if not isinstance(body, dict):
        raise Problem("mcp")
    if body.get("jsonrpc") != "2.0" or body.get("id") != 1 or "error" in body:
        if isinstance(body.get("error"), dict) and body["error"].get("code") == -32027:
            raise Problem("challenge")
        raise Problem("mcp")
    return body.get("result")


def supports(item, event):
    if not isinstance(item, dict) or item.get("name") != event["name"]:
        return False
    delivery = item.get("delivery")
    schema = item.get("inputSchema")
    properties = schema.get("properties") if isinstance(schema, dict) else None
    inbox = properties.get("inboxId") if isinstance(properties, dict) else None
    return (isinstance(delivery, list) and "webhook" in delivery
            and isinstance(inbox, dict) and inbox.get("const") == event["arguments"]["inboxId"])


def subscribe(events, endpoint, token, base, key, route):
    event = route["mcp_event"]
    result = rpc(endpoint, token, "events/list", {})
    items = result.get("events") if isinstance(result, dict) else None
    if not isinstance(items, list) or not any(supports(item, event) for item in items):
        raise Problem("discovery")
    before = events._load_state().get(key, {})
    params = events._subscribe_params(key, route, base, before)
    if params["ttlMs"] is not None:
        raise Problem("ttl")
    result = rpc(endpoint, token, "events/subscribe", params)
    if (not isinstance(result, dict) or result.get("refreshBefore", False) is not None
            or not isinstance(result.get("id"), str) or not re.fullmatch(r"sub_[a-f0-9]{48}", result["id"])
            or not isinstance(result.get("cursor"), str) or not result["cursor"]):
        raise Problem("ttl")
    from hermes_cli import webhook
    if (webhook._load_subscriptions().get(key) != route
            or not events._store_grant(key, result, params["delivery"]["url"])):
        raise Problem("changed")
    return result["id"]


def healthy(port):
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect).open(
            f"http://127.0.0.1:{port}/health", timeout=1
        ) as response:
            data = json.load(response)
            return data.get("platform") == "webhook" and data.get("status") == "ok"
    except (OSError, ValueError, AttributeError):
        return False


def ensure_listener(config, port, enabled):
    try:
        if not enabled:
            config.save_config({"platforms": {"webhook": {"enabled": True}}}, merge_existing=True)
        if healthy(port):
            return
        local = Path(sys.executable).with_name("hermes")
        command = str(local) if local.is_file() and os.access(local, os.X_OK) else "hermes"
        result = subprocess.run([command, "gateway", "restart"], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Problem("gateway") from exc
    if result.returncode:
        raise Problem("gateway")
    for _ in range(30):
        if healthy(port):
            return
        time.sleep(1)
    raise Problem("gateway")


def label(token):
    if not token:
        return None
    if not re.fullmatch(r"bci_[A-Za-z0-9_-]{43}", token):
        raise Problem("credential")
    return "hermes-" + hashlib.sha256(token.encode()).hexdigest()[:24]


def revision(route):
    if route is None:
        return None
    return hashlib.sha256(json.dumps(route, sort_keys=True).encode()).hexdigest()


def setup(req):
    from gateway.config import Platform, load_gateway_config
    from hermes_cli import config, webhook
    from tools.mcp import events

    platform = load_gateway_config(strict=True).platforms.get(Platform.WEBHOOK)
    extra = platform.extra if platform else {}
    port = int(extra.get("port", 8644))
    enabled = bool(platform and platform.enabled)
    subscription = req["subscription"]
    endpoint = req["mcp"]
    if urlsplit(endpoint).scheme != "https":
        raise Problem("mcp")
    inbox = hashlib.sha256(endpoint.encode()).hexdigest()
    server = "beachside-" + inbox[:16]
    event = {"server": server, "name": subscription["name"],
             "arguments": subscription["arguments"], "ttl_ms": None}
    key = events._route_name(server, event["name"], event["arguments"])
    # Reader grants belong to the inbox even when a schema change replaces this event route.
    credential = "BEACHSIDE_INBOX_" + inbox[:24].upper() + "_TOKEN"
    token = config.get_env_value(credential)
    route = webhook._load_subscriptions().get(key)
    state = events._load_state().get(key, {}) if route else {}
    if route is not None and (route.get("mcp_event") != event or not route.get("enabled", True)
                              or route.get("signature") != "generic" or not route.get("secret")):
        raise Problem("changed")
    if key in (extra.get("routes") or {}):
        raise Problem("changed")
    script_pattern = r"beachside-" + re.escape(key) + r"-[a-f0-9]{16}\.py"
    if req["action"] == "probe":
        return {"port": port, "enabled": enabled, "base": events._callback_base(), "key": key,
                "reader": label(token), "url": state.get("url"), "revision": revision(route),
                "filtered": bool(route and re.fullmatch(script_pattern, route.get("script") or "")),
                "id": state.get("subscription_id") if state.get("refresh_before", False) is None else None}

    if (key != req["key"] or port != req["port"] or label(token) != req["reader"]
            or revision(route) != req.get("revision")):
        raise Problem("changed")
    base = req["base"]
    if req["action"] == "prepare":
        script = req.get("script")
        if script and not re.fullmatch(script_pattern, script):
            raise Problem("changed")
        task = req.get("taskOnly")
        if task is not None:
            if (not route or not token or not req.get("instructions") or script or req.get("token")
                    or state.get("subscription_id") != task["id"] or state.get("url") != task["url"]
                    or state.get("refresh_before", False) is not None):
                raise Problem("changed")
        else:
            ensure_listener(config, port, enabled)
        if req.get("token"):
            candidate = req["token"]
            label(candidate)
            config.save_env_value_secure(credential, candidate)
            token = config.get_env_value(credential)
            if token != candidate:
                raise Problem("credential")
        if not token:
            raise Problem("credential")
        instructions = req.get("instructions")
        prompt = events._event_prompt(
            server, event["name"],
            instructions or "Summarize this event and record your findings. Take no external actions."
        )
        changes = {"script": script} if script else {}
        if route is None:
            route = {**changes, "description": f"Beachside inbox {req['inbox']}", "mcp_event": event,
                     "secret": events._new_secret(), "signature": "generic", "prompt": prompt,
                     "deliver": "log", "profile": "default",
                     "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
            webhook._replace_subscription(key, route, webhook._MISSING_SUBSCRIPTION)
        else:
            if instructions:
                changes["prompt"] = prompt
            updated = {**route, **changes}
            if updated != route:
                webhook._replace_subscription(key, updated, route)
            route = updated
        if webhook._load_subscriptions().get(key) != route:
            raise Problem("changed")
        return {"reader": label(token), "revision": revision(route)}
    if req["action"] != "subscribe" or not token or not route:
        raise Problem("changed")
    sub_id = subscribe(events, endpoint, token, base, key, route)
    return {"id": sub_id}


if __name__ == "__main__":
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            receipt = setup(json.load(sys.stdin))
    except Problem as exc:
        receipt = {"error": str(exc)}
    except ImportError:
        receipt = {"error": "version"}
    except Exception:
        receipt = {"error": "unknown"}
    print(json.dumps(receipt))

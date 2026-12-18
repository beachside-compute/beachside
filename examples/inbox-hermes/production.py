"""Hermes route script. Settings are supplied by the installer, never the webhook."""

import json
import os
import re
import sys
from datetime import datetime
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def read(path, *, checking=False):
    if checking:
        token = os.environ.get(SETTINGS["credential"])
    else:
        from hermes_cli.config import get_env_value
        token = get_env_value(SETTINGS["credential"])
    if not token:
        raise ValueError("missing credential")
    request = Request(f"https://{SETTINGS['host']}/api/0/organizations/{SETTINGS['org']}/{path}",
                      headers={"Authorization": "Bearer " + token})
    with build_opener(NoRedirect).open(request, timeout=4) as response:
        return json.load(response)


def evidence(incident):
    kind, issue = incident["kind"], incident["issue"]
    if (incident["installation"] != SETTINGS["installation"]
            or incident["project"] != SETTINGS["project"]
            or not re.fullmatch("[1-9][0-9]{0,19}", issue) or kind not in ("created", "regressed")):
        return {"status": "scope-mismatch"}
    index = "oldest" if kind == "created" else "latest"
    event = read(f"issues/{issue}/events/{index}/")
    if (event["projectID"] != SETTINGS["project"] or event["groupID"] != issue
            or not re.fullmatch("[0-9a-f]{32}", event["eventID"])):
        return {"status": "scope-mismatch"}
    observed = datetime.fromisoformat(incident["observed"])
    created = datetime.fromisoformat(event["dateCreated"])
    if abs((created - observed).total_seconds()) > 1:
        return {"status": "occurrence-changed"}
    tags = {t["value"] for t in event["tags"] if t["key"] == "environment" and t.get("value")}
    if len(tags) != 1:
        return {"status": "ambiguous-environment"}
    if "production" not in tags:
        return None
    metadata = event.get("metadata") or {}
    return {"status": "production", "eventID": event["eventID"],
            "exception": {k: metadata[k] for k in ("type", "filename", "function")
                          if isinstance(metadata.get(k), str)}}


def process(message):
    try:
        result = evidence(message["data"])
    except Exception:
        # Give the agent a reason to record the missing evidence and stop.
        result = {"status": "unavailable"}
    if result is None:
        return "[SILENT]"
    return json.dumps({**message, "data": {"incident": message["data"], "evidence": result}})


if __name__ == "__main__":
    if sys.argv[1:] == ["--check"]:
        try:
            issues = read(f"issues/?project={SETTINGS['project']}&limit=1", checking=True)
            ok = isinstance(issues, list) and all(
                i["project"]["id"] == SETTINGS["project"] for i in issues
            )
        except Exception:
            ok = False
        sys.exit(0 if ok else 1)
    print(process(json.load(sys.stdin)))

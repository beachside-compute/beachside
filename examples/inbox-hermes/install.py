"""Install only the recipe's own script and read-only credential in the target profile."""

import contextlib
import hashlib
import io
import json
import subprocess
import sys


def install(request):
    from hermes_cli import config
    from hermes_constants import get_hermes_home
    from terminal_backends.local import build_subprocess_env

    route = request["route"]
    credential = "BEACHSIDE_INBOX_" + route.rsplit("-", 1)[1].upper() + "_SENTRY_TOKEN"
    current = config.get_env_value(credential)
    wanted = request.get("readToken") or current or config.get_env_value("SENTRY_READ_TOKEN")
    if not wanted:
        return {"error": "missing"}
    settings = {**request["source"], "credential": credential}
    content = ("SETTINGS = " + repr(settings) + "\n" + request["program"]).encode()
    root = get_hermes_home() / "scripts"
    path = root / f"beachside-{route}-{hashlib.sha256(content).hexdigest()[:16]}.py"
    env = build_subprocess_env()
    env[credential] = wanted
    result = subprocess.run([sys.executable, "-P", "-c", content.decode(), "--check"],
                            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=15)
    if result.returncode:
        return {"error": "denied"}
    root.mkdir(mode=0o700, exist_ok=True)
    try:
        with path.open("xb") as out:
            out.write(content)
    except FileExistsError:
        if path.is_symlink() or path.read_bytes() != content:
            return {"error": "changed"}
    if current != wanted:
        try:
            config.save_env_value_secure(credential, wanted)
            if config.get_env_value(credential) != wanted:
                return {"error": "credential"}
        except Exception:
            return {"error": "credential"}
    return {"script": path.name}


if __name__ == "__main__":
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            receipt = install(json.load(sys.stdin))
    except Exception:
        receipt = {"error": "unknown"}
    print(json.dumps(receipt))

# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""
One-step setup for the Hermes provider: ``hermes memory setup memro``.

Signs in with the same device-code flow as ``npx memro-cli connect`` (RFC 8628):
the person approves a short code in the browser, and the key the server returns
goes straight into Hermes' own secret store. Nobody copies or pastes a key.
"""
import platform
import time
import webbrowser
from typing import Any, Callable, Dict, Optional

import requests

from ..client import DEFAULT_BASE_URL, MemroClient

ENV_KEY = "MEMRO_API_KEY"
ENV_URL = "MEMRO_BASE_URL"


class SignInError(Exception):
    """Sign-in did not finish; the message says what to do."""


def _open_browser(url: str) -> None:
    try:
        webbrowser.open(url)
    except Exception:  # the link is printed anyway
        pass


def device_sign_in(
    base_url: Optional[str] = None,
    *,
    out: Callable[[str], Any] = print,
    open_browser: Callable[[str], Any] = _open_browser,
    sleep: Callable[[float], Any] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    post: Callable[..., Any] = requests.post,
) -> Dict[str, str]:
    """Sign in through the browser; returns {"api_key", "agent_id", "api_url", "mcp_url"}."""
    api = (base_url or DEFAULT_BASE_URL).rstrip("/")
    name = f"Hermes on {platform.node().replace('.local', '') or 'this machine'}"
    try:
        res = post(f"{api}/auth/device/code", json={"client_name": name}, timeout=15)
        start = res.json()
    except (requests.RequestException, ValueError) as e:
        raise SignInError(f"Couldn't reach {api}: {e}") from e
    if not res.ok:
        raise SignInError(f"Couldn't start sign-in: {start.get('message') or res.status_code}")

    url = start["verification_uri_complete"]
    out(f"\n  Your code: {start['user_code']}")
    out(f"  Approve it at {url}")
    out("  Waiting for approval...")
    open_browser(url)

    deadline = clock() + int(start.get("expires_in") or 600)
    wait = float(start.get("interval") or 3)
    while clock() < deadline:
        sleep(wait)
        try:
            res = post(f"{api}/auth/device/token", json={"device_code": start["device_code"]}, timeout=15)
            data = res.json()
        except (requests.RequestException, ValueError):
            continue  # a dropped connection: keep polling until the code expires
        if res.ok:
            return data
        error = data.get("error")
        if error == "authorization_pending":
            continue
        if error == "slow_down":
            wait += 2
        elif res.status_code == 429 or res.status_code >= 500:
            wait = min(wait * 2, 30)
        elif error == "expired_token":
            break
        else:
            raise SignInError(f"Sign-in failed: {data.get('message') or error or res.status_code}")
    raise SignInError("The code expired before it was approved. Run the setup again.")


def key_works(api_key: Optional[str], base_url: Optional[str] = None) -> bool:
    """Whether this key signs in to this server."""
    if not api_key:
        return False
    try:
        return bool(MemroClient(base_url, api_key=api_key, timeout=15, max_retries=0).whoami().get("agent_id"))
    except Exception:
        return False


def run_setup(
    get_secret: Callable[..., Optional[str]],
    save_secret: Callable[[str, str], Any],
    activate: Callable[[], Any],
    *,
    out: Callable[[str], Any] = print,
    sign_in: Callable[..., Dict[str, str]] = device_sign_in,
) -> bool:
    """Sign in unless the saved key already works, then make Memro the memory provider."""
    base_url = get_secret(ENV_URL) or None
    if key_works(get_secret(ENV_KEY), base_url):
        out("\n  Already signed in to Memro.")
    else:
        try:
            creds = sign_in(base_url, out=out)
        except SignInError as e:
            out(f"\n  {e}\n  Nothing was changed.\n")
            return False
        except KeyboardInterrupt:
            out("\n  Cancelled. Nothing was changed.\n")
            return False
        save_secret(ENV_KEY, creds["api_key"])
    activate()
    out("  Memory provider: memro")
    out("  Start a new Hermes session to use it.\n")
    return True

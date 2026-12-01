"""Requests to the Japanese sources, through the relay in Tokyo when one is
set (relay/): the Address Base Registry refuses requests from outside Japan,
and GitHub's runners are not in Japan.

    JP_RELAY=https://whereabouts-fetch-jp.<account>.workers.dev
    JP_RELAY_TOKEN=...   (the relay's RELAY_TOKEN)

Unset, every request goes to the source itself, as from Japan.
"""

import os
import urllib.error
import urllib.parse
import urllib.request

# relay/index.ts's HOSTS.
HOSTS = {"data.address-br.digital.go.jp", "www.digital.go.jp", "www.e-stat.go.jp"}


def request(url, method="GET", user_agent="reearth-whereabouts fetch"):
    """A urllib Request for url: to the relay when JP_RELAY is set and it
    relays url's host, otherwise to url."""
    relay = os.environ.get("JP_RELAY", "").rstrip("/")
    u = urllib.parse.urlsplit(url)
    headers = {"User-Agent": user_agent}
    if relay and u.hostname in HOSTS:
        token = os.environ.get("JP_RELAY_TOKEN")
        if not token:
            raise SystemExit("JP_RELAY is set without JP_RELAY_TOKEN")
        url = f"{relay}/{u.hostname}{u.path}" + (f"?{u.query}" if u.query else "")
        headers["Authorization"] = f"Bearer {token}"
    return urllib.request.Request(url, method=method, headers=headers)


def refused(url, e: urllib.error.HTTPError):
    """What a source said of a refusal, which the status alone does not:
    whose it is (Server, X-Cache, CloudFront's POP: NRT... from Tokyo) and
    why (the start of the body)."""
    said = {k: v for k, v in e.headers.items() if k.lower() in ("server", "x-cache", "via", "x-amz-cf-pop", "content-type")}
    return SystemExit(f"{url}: {e.code} {e.reason} {said} {e.read(400)!r}")

"""A request to a source made again when it fails in a way that may pass.

    import retry
    body = retry.retried(url, lambda: get(url))

The sources' servers answer 500 or 502, or refuse a connection, for a few
minutes at a time (the POI updates of 2026-12-14 and 2026-12-21, the walk
update of 2026-12-16), and one such answer among a hundred requests should not
fail the week's build.
"""

import http.client
import socket
import ssl
import sys
import time
import urllib.error

# Seconds waited before each further try.
WAITS = (10, 30, 60, 120)
# The longest a server's Retry-After is obeyed for.
LONGEST = 300

# The failures of a connection that may pass: refused, reset (TLS's too),
# timed out, or a name that did not resolve. Not a certificate refused, or a
# disk full or unwritable, which waiting will not mend.
PASSING = (ConnectionError, TimeoutError, socket.gaierror, ssl.SSLEOFError)


def transient(e):
    """Whether a request that raised `e` may succeed if made again: a refused,
    reset or timed-out connection, a name not resolved, one cut short, or an
    HTTP 5xx or 429. Any other HTTP error, a certificate refused, a URL urllib
    cannot open, or a local file's error will not."""
    if isinstance(e, urllib.error.HTTPError):
        return e.code == 429 or e.code >= 500
    if isinstance(e, urllib.error.URLError):
        return isinstance(e.reason, PASSING)
    return isinstance(e, (*PASSING, http.client.HTTPException))


def retried(url, call, waits=WAITS):
    """call(), made again after each of `waits` while it fails transiently;
    after the wait the server asks for (Retry-After, in seconds), when that is
    longer. call() starts over each time, so it must not keep what a failed
    try left: a file is opened to be written from its start, a hash begun
    inside it."""
    for wait in (*waits, None):
        try:
            return call()
        except (OSError, http.client.HTTPException) as e:
            if wait is None or not transient(e):
                raise
            if isinstance(e, urllib.error.HTTPError):
                asked = e.headers.get("Retry-After", "") if e.headers else ""
                if asked.isdigit():
                    wait = min(max(wait, int(asked)), LONGEST)
            print(f"{url}: {e}; again in {wait} s", file=sys.stderr)
            time.sleep(wait)

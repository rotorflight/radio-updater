"""HTTPS is checked against the operating system's certificate store (Windows certificate
store, macOS keychain, the system certificates on Linux), so certificates the computer
trusts -- including a company proxy's -- work and nothing bundled goes stale."""
import ssl
import sys

ACTIVE = "python default"


def use_system_store():
    global ACTIVE
    try:
        import truststore
        truststore.inject_into_ssl()
        ACTIVE = "operating system certificate store"
    except Exception as error:  # the app still works with Python's own defaults
        ACTIVE = f"python default ({error.__class__.__name__}: {error})"
    return ACTIVE


def check(url="https://api.github.com/"):
    """Open one HTTPS connection and report; used by --check-tls."""
    from urllib.request import Request, urlopen
    try:
        with urlopen(Request(url, headers={"User-Agent": "Rotorflight-Updater"}), timeout=20) as response:
            print(f"TLS OK: {url} HTTP {response.status} via {ACTIVE}")
            return 0
    except ssl.SSLError as error:
        print(f"TLS FAILED: {url}: {error} via {ACTIVE}", file=sys.stderr)
        return 1
    except Exception as error:
        print(f"TLS UNCHECKED: {url}: {error} via {ACTIVE}", file=sys.stderr)
        return 2

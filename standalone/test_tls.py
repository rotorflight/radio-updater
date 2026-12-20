"""--check-tls tells a certificate failure apart from no network."""
import ssl
import unittest
from unittest.mock import patch
from urllib.error import URLError

import tls


class CheckTls(unittest.TestCase):
    def run_with(self, error):
        def fail(*_args, **_kwargs):
            raise error
        with patch("urllib.request.urlopen", fail):
            return tls.check("https://example.invalid/")

    def test_certificate_failure_is_a_failure(self):
        self.assertEqual(self.run_with(URLError(ssl.SSLCertVerificationError("certificate verify failed"))), 1)

    def test_no_network_is_unchecked(self):
        self.assertEqual(self.run_with(URLError(OSError("network unreachable"))), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)

"""python3 -m unittest bots/tweets/test_accept.py (standard library only)"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
from accept import foreign_url

FOREIGN = [
    "https://evil.com/x", "see https://evil.com", "HTTPS://EVIL.com", "https:evil.com", "https:/evil.com",
    "https:\\\\evil.com", "//evil.com/ x", "\x01 //evil.com", "/\n/evil.com", "\\\\evil.com", "ht\ntps://evil.com",
    "https://tagwall.io.evil.com", "https://tagwall.io'.evil.com/", "see https://tagwall.io'.evil.com",
    "https://tagwall.io`.evil.com", "https://tagwall.io\n.evil.com/ x", "https://ev\til.com",
    "https://tagwall.io@evil.com", "https://tagwall.io:443@evil.com", "https://tagwall.io\\@evil.com",
    "https://tagwall.io)@evil.com/", "https://tagwall.io @evil.com/", "https://tagwall.io\t@evil.com/",
    "see https://tagwall.io)@evil.com/", "https://tagwall.io\u3002evil.com", "https://\uff45vil.com",
]
OURS = [
    "plain", "1/2", "https://tagwall.io", "https://tagwall.io/pixel/1,2?chain=eth", "look https://tagwall.io\nmore",
    "[tx](https://etherscan.io/tx/0x1) \u00b7 [pixel](https://tagwall.io)", "a (https://tagwall.io) b",
]


class ForeignUrl(unittest.TestCase):
    def test_foreign(self):
        for text in FOREIGN:
            self.assertIsNotNone(foreign_url(text), repr(text))

    def test_ours(self):
        for text in OURS:
            self.assertIsNone(foreign_url(text), repr(text))


if __name__ == "__main__":
    unittest.main()

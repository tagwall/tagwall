"""Check the scanner's output before the job with write access commits it.

The scan job runs third-party packages, so nothing it hands over is trusted:
only the known files are taken, only as plain data, and only into their own
places. Standard library only, because this runs beside the write token.

  python3 accept.py <folder from the scan job> <repo root>
"""

import json
import os
import re
import shutil
import sys
from urllib.parse import urlsplit

FILES = {
    "state.json": "bots/tweets/state.json",
    "QUEUE.md": "bots/tweets/QUEUE.md",
    "founders_state.json": "bots/tweets/founders_state.json",
    "queue.json": "web/public/queue.json",
    "summary.json": "web/public/summary.json",
    "leaderboard.json": "web/public/leaderboard.json",
}
MAX_BYTES = 10 * 1024 * 1024
# A link that runs code when clicked. The site shows links from these files.
SCRIPT_URL = re.compile(r"(javascript|data|vbscript):", re.I)
LEADING = "".join(map(chr, range(0x21)))


# The only sites these files ever link to. Anything else is not the scanner's
# work, and would be shown on tagwall.io as a link to a transaction.
HOSTS = {
    "tagwall.io",
    "otter.pulsechain.com",
    "etherscan.io",
    "basescan.org",
    "bscscan.com",
    "www.hyperscan.com",
    "robinhoodchain.blockscout.com",
}
# An address and its host. Without a host where what follows it isn't plain: a
# quote can be part of a host, and "tagwall.io)@evil.com" is evil.com to a
# browser. In running text a space or a closing bracket ends an address, too.
ONE_ADDRESS = re.compile(r"https?:(?://([a-z0-9.-]+)(?=[/?#]|\Z))?", re.I | re.A)
ADDRESS = re.compile(r"https?:(?://([a-z0-9.-]+)(?=[/?#\s]|\)(?:\s|\Z)|\Z))?", re.I | re.A)
# The parts the site reads as lists. Another shape would break the page.
LISTS = {"queue.json": ["entries"], "summary.json": ["chains", "founders"], "leaderboard.json": ["referrers"]}


def foreign_url(text):
    """A web address in the text that isn't on one of HOSTS, or None."""
    hosts = allowed_hosts()
    # What a browser makes of the whole text as one address, and a tweet or
    # QUEUE.md with addresses among the words.
    whole = re.sub(r"[\t\r\n]", "", text).lstrip(LEADING)
    if re.match(r"[/\\]{2}", whole):
        return whole
    first = ONE_ADDRESS.match(whole)
    for found in [first] * bool(first) + list(ADDRESS.finditer(re.sub(r"[\t\r]", "", text))):
        if not found[1] or found[1].lower() not in hosts:
            return found.string[found.start() :]
    return None


def allowed_hosts():
    # Mirror operators: the bot links to your site if you set this.
    own = urlsplit(os.environ.get("TAGWALL_BASE_URL") or "").hostname
    return HOSTS | ({own} if own else set())


def not_a_number(name):
    raise ValueError(f"contains {name}")


def is_script_url(text):
    """Read the text as a browser reads a link: tabs and line breaks are
    dropped wherever they are, control characters and spaces at the start."""
    return bool(SCRIPT_URL.match(re.sub(r"[\t\r\n]", "", text).lstrip(LEADING)))


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield key
            yield from strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)


def check(path, name):
    """Raise ValueError unless this is a plain data file."""
    if os.path.islink(path) or not os.path.isfile(path):
        raise ValueError(f"{name}: not a regular file")
    if os.path.getsize(path) > MAX_BYTES:
        raise ValueError(f"{name}: too big")
    with open(path, encoding="utf-8") as f:
        text = f.read()
    if name.endswith(".json"):
        data = json.loads(text, parse_constant=not_a_number)
        if not isinstance(data, (dict, list)):
            raise ValueError(f"{name}: not an object or a list")
        if any(is_script_url(s) for s in strings(data)):
            raise ValueError(f"{name}: contains a script link")
        for key in LISTS.get(name, []):
            if not isinstance(data, dict) or not isinstance(data.get(key), list):
                raise ValueError(f"{name}: {key} is not a list")
        texts = strings(data)
    else:
        texts = [text]
    for item in texts:
        if (url := foreign_url(item)) is not None:
            raise ValueError(f"{name}: links to an unknown site: {url[:80]!r}")


def accept(source, root):
    names = sorted(os.listdir(source))
    unknown = [n for n in names if n not in FILES]
    if unknown:
        raise ValueError(f"unexpected files: {unknown}")
    # All of them pass before any is copied.
    for name in names:
        check(os.path.join(source, name), name)
    for name in names:
        shutil.copyfile(os.path.join(source, name), os.path.join(root, FILES[name]))
    return names


if __name__ == "__main__":
    print("[accept] took", ", ".join(accept(sys.argv[1], sys.argv[2])) or "nothing")

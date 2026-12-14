"""Send a signed event from the isolated demo. Reads the signing key from RU_TEST_SECRET."""

import argparse
import hashlib
import hmac
import os
import time
import urllib.error
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("root")
parser.add_argument("kind", choices=["payment", "shipping", "erp"])
parser.add_argument("channel")
parser.add_argument("body", type=Path)
parser.add_argument("--timestamp", type=int)
parser.add_argument("--bad-signature", action="store_true")
arguments = parser.parse_args()
body = arguments.body.read_bytes()
timestamp = str(arguments.timestamp if arguments.timestamp is not None else int(time.time()))
message = f"{arguments.kind}:{arguments.channel}\n{timestamp}\n".encode() + body
signature = hmac.new(os.environ["RU_TEST_SECRET"].encode(), message, hashlib.sha256).hexdigest()
url = f"{arguments.root.rstrip('/')}/wp-json/ru-store/v1/events/{arguments.kind}/{arguments.channel}"
request = urllib.request.Request(url, body, {
    "Content-Type": "application/json",
    "X-Ru-Timestamp": timestamp,
    "X-Ru-Signature": "0" * 64 if arguments.bad_signature else signature,
})
try:
    with urllib.request.urlopen(request, timeout=20) as response:
        print(response.status, response.read().decode())
except urllib.error.HTTPError as error:
    print(error.code, error.read().decode())
    raise SystemExit(1)

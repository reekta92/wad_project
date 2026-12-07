#!/usr/bin/env python3
"""Compare an Ente code locally; never send or print codes or secrets."""
import argparse
import base64
import getpass
import hashlib
import hmac
import json
from pathlib import Path
import struct
import time


def otp(secret, counter):
    key = base64.b32decode(secret.upper())
    digest = hmac.new(key, struct.pack('>Q', counter), hashlib.sha1).digest()
    offset = digest[-1] & 15
    value = struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7fffffff
    return f'{value % 1000000:06d}'


assert otp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1) == '287082'

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('account', choices=['student.demo', 'invigilator.demo', 'admin.demo'], nargs='?', default='student.demo')
    args = parser.parse_args()
    accounts = json.loads(Path(__file__).with_name('demo-accounts.json').read_text())['accounts']
    account = next(a for a in accounts if a['username'] == args.account)
    entered = getpass.getpass(f'Fresh Ente code for {args.account} (hidden): ').strip()
    if len(entered) != 6 or not entered.isascii() or not entered.isdigit():
        raise SystemExit('Enter exactly six digits.')
    counter = int(time.time()) // 30
    matches = [delta for delta in range(-2, 3) if hmac.compare_digest(entered, otp(account['totp_secret'], counter + delta))]
    if 0 in matches:
        print('MATCH: Ente agrees with the server secret and current time step. This check did not consume the code.')
    elif matches:
        print(f'TIME MISMATCH: code matches a neighboring step ({matches[0] * 30:+d} seconds). Keycloak currently accepts only the current step.')
    else:
        print('MISMATCH: code does not match this account in the current or neighboring time steps. No credentials were changed.')

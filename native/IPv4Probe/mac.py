#!/usr/bin/env python3
"""Paired IPv4 test companion. No relay, listener service or route changes."""
import base64
import hashlib
import hmac
import ipaddress
import os
import re
import select
import socket
import statistics
import struct
import subprocess
import sys
import time

ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
RFC = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
TARGETS = (("192.0.2.10", 3478), ("162.159.207.0", 3478))
COOKIE = 0x2112A442


def encode(raw):
    s = base64.b32encode(raw).decode().rstrip("=").translate(str.maketrans(RFC, ALPHABET))
    return " ".join(s[i:i+4] for i in range(0, len(s), 4))


def public(addr):
    ip = ipaddress.IPv4Address(addr[0])
    return ip.is_global and not ip.is_multicast and not ip.is_reserved and 1024 <= addr[1] <= 65535


def invite(text):
    code = re.sub(r'[\s-]', '', text.upper()).replace('O', '0').replace('L', '1').replace('I', '1')
    if len(code) not in (32, 42) or any(c not in ALPHABET for c in code):
        raise ValueError()
    raw = base64.b32decode(code.translate(str.maketrans(ALPHABET, RFC)) + "=" * (-len(code) % 8))
    if encode(raw).replace(" ", "") != code or hashlib.sha256(raw[:-2]).digest()[:2] != raw[-2:]:
        raise ValueError()
    addresses = [(socket.inet_ntoa(ip), port) for ip, port in struct.iter_unpack("!4sH", raw[:-14])]
    if not all(public(a) for a in addresses):
        raise ValueError()
    return addresses, raw[-14:-2]


def reply(addrs, key):
    data = b''.join(struct.pack("!4sH", socket.inet_aton(host), port) for host, port in addrs)
    return encode(data + hmac.digest(key, data, 'sha256')[:8])


def physical():
    hardware = subprocess.check_output(["/usr/sbin/ioreg", "-r", "-c", "IOEthernetInterface", "-l"])
    if not re.search(rb'"BSD Name"\s*=\s*"en0"', hardware):
        raise OSError("en0")
    local = subprocess.check_output(["/usr/sbin/ipconfig", "getifaddr", "en0"], text=True).strip()
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    idx = socket.if_nametoindex("en0")
    s.setsockopt(socket.IPPROTO_IP, 25, idx)  # Darwin IP_BOUND_IF
    if s.getsockopt(socket.IPPROTO_IP, 25) != idx:
        s.close()
        raise OSError("en0")
    s.bind((local, 0))
    return s


def mapped(packet, tx):
    if len(packet) < 20 or len(packet) % 4:
        return
    if packet[:20] != struct.pack("!HHI12s", 257, len(packet)-20, COOKIE, tx):
        return
    pos = 20
    while pos+4 <= len(packet):
        kind, size = struct.unpack_from("!HH", packet, pos)
        pos += 4
        if pos+size > len(packet):
            return
        if kind == 32 and size == 8:
            family, port, ip = struct.unpack_from("!HHI", packet, pos)
            addr = socket.inet_ntoa(struct.pack("!I", ip ^ COOKIE)), port ^ (COOKIE >> 16)
            if family == 1 and public(addr):
                return addr
        pos += (size + 3) & ~3


def discover(s):
    tx = {a: os.urandom(12) for a in TARGETS}
    found = {}
    for delay in (0.35, 0.65, 1.1):
        for a in TARGETS:
            if a not in found:
                s.sendto(struct.pack("!HHI12s", 1, 0, COOKIE, tx[a]), a)
        end = time.monotonic() + delay
        while len(found) < 2 and time.monotonic() < end:
            if not select.select([s], [], [], max(0, end-time.monotonic()))[0]:
                break
            packet, src = s.recvfrom(1024)
            if src in tx:
                a = mapped(packet, tx[src])
                if a:
                    found[src] = a
    return [found[a] for a in TARGETS if a in found]


def packet(key, kind, seq):
    msg = b'DL1' + kind + seq
    return msg + hmac.digest(key, msg, "sha256")[:16]


def measure(s, phones, key, wait=110):
    active = None
    pending, rtts, received = {}, [], set()
    end, next_send = time.monotonic()+wait, 0
    while time.monotonic() < end:
        now = time.monotonic()
        if now >= next_send:
            seq = os.urandom(4)
            pending[seq] = now
            for addr in ([active] if active else phones):
                s.sendto(packet(key, b'M', seq), addr)
            next_send = now + (0.25 if active else 1)
        if not select.select([s], [], [], 0.08)[0]:
            continue
        data, src = s.recvfrom(128)
        if len(data) != 24 or data[:3] != b'DL1' or data[3:4] not in (b'P', b'B'):
            continue
        kind, seq = data[3:4], data[4:8]
        if not hmac.compare_digest(data, packet(key, kind, seq)):
            continue
        if src not in phones and not public(src):
            continue
        if kind == b'P' and seq not in received:
            received.add(seq)
            s.sendto(packet(key, b'A', seq), src)
        elif kind == b'B' and seq in pending:
            rtts.append((time.monotonic()-pending.pop(seq))*1000)
        else:
            continue
        if not active:
            end = time.monotonic()+17
            next_send = 0
        active = src
        if len(received) >= 12 and len(rtts) >= 3:
            break
    return len(received), rtts, active is not None and active not in phones


def main():
    print("\nDevLauncher  ·  蜂窝 IPv4 直连实测\n")
    print("请在自己的安卓手机上打开「直连实测」，关闭 Wi-Fi，点击「检测蜂窝网」。")
    print("仅使用 en0 和两处 STUN 服务（阿里云、Cloudflare）。请勿转发测试码。")
    while True:
        try:
            phones, key = invite(input("\n输入本轮手机码，空格可省略，回车确认 > "))
            break
        except ValueError:
            print("手机码有误，请核对后重试。")
    with physical() as s:
        found = discover(s)
        if not found:
            print("en0 未获得可用的公网映射。")
            return 1
        addresses = list(dict.fromkeys(found))
        status = "只收到一个目标的回复" if len(found)==1 else ("两个目标映射相同" if len(addresses)==1 else "两个目标映射不同")
        print("\nMac 已绑定 en0，"+status+"。")
        print("\nMac 回码    " + reply(addresses, key))
        print("\n请在 110 秒内将回码填到手机，点击「开始双向验证」。手机出结果后可按 Control+C 结束。", flush=True)
        received, rtts, changed = measure(s, phones, key)
        print("\n收到手机请求 %d 次，Mac 有效回声 %d 次。" % (received, len(rtts)))
        if changed:
            print("手机对 Mac 的实际来源地址或端口与 STUN 映射不同。")
        if len(rtts) >= 3:
            print("双向 IPv4 已验证，Mac 往返中位数 %.1f ms。" % statistics.median(rtts))
        else:
            print("Mac 未收到足够的回声，另请核对手机结果。")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (KeyboardInterrupt, EOFError):
        print("\n本轮已结束。")
    except (OSError, subprocess.SubprocessError):
        print("无法使用物理网卡 en0 或 UDP 网络，请检查网络。")
        sys.exit(1)

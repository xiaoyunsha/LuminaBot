# -*- coding: utf-8 -*-
"""扫描 QQNT 原生模块中的校验/签名/入口相关字符串，定位校验逻辑所在模块。"""
import os, re, struct

APP = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\resources\app"
ROOT = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644"

modules = [
    ("QQNT.dll", os.path.join(ROOT, "QQNT.dll")),
    ("major.node", os.path.join(APP, "major.node")),
    ("wrapper.node", os.path.join(APP, "wrapper.node")),
    ("ipc.node", os.path.join(APP, "ipc.node")),
    ("initIpc_x64.node", os.path.join(APP, "initIpc_x64.node")),
    ("qqex.node", os.path.join(APP, "qqex.node")),
    ("qq-proton.node", os.path.join(APP, "qq-proton.node")),
]

KW = [
    b"application.json", b"signature", b"verify", b"integrity", b"sha256", b"sha1",
    b"digest", b"tamper", b"forbidden", b"publickey", b"public_key", b"hmac",
    b"isPureShell", b"isByteCodeShell", b"app_launcher", b"application.asar",
    b"decrypt", b"cipher", b"checksum", b"authenticity", b"license",
]

def scan(path):
    data = open(path, "rb").read()
    hits = {}
    for kw in KW:
        n = data.count(kw)
        if n:
            hits[kw.decode()] = n
    return len(data), hits

for name, path in modules:
    if not os.path.exists(path):
        print(f"[miss] {name}")
        continue
    size, hits = scan(path)
    print(f"\n=== {name}  ({size/1e6:.1f} MB) ===")
    for k, v in sorted(hits.items(), key=lambda kv: -kv[1]):
        print(f"  {k:24} {v}")

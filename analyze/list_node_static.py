# -*- coding: utf-8 -*-
"""列出 QQNT.dll 导出表中 node:: 静态函数（??YAX / ??YA... ）与 Current 相关符号。"""
import pefile, re

dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll)
pat_node = re.compile(r"node@@YA|node@@YAPEA|node@@YAPEAV")
pat_cur = re.compile(r"Current|GetCurrent", re.I)

print("=== node:: 静态（全局）函数符号 ===")
for s in pe.DIRECTORY_ENTRY_EXPORT.symbols:
    if s.name and pat_node.search(s.name.decode()):
        print(f"  0x{s.address:x}  {s.name.decode()}")

print("\n=== 符号名含 Current 的条目 ===")
for s in pe.DIRECTORY_ENTRY_EXPORT.symbols:
    if s.name and pat_cur.search(s.name.decode()):
        print(f"  0x{s.address:x}  {s.name.decode()}")

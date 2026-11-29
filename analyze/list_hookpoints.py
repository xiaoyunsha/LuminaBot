# -*- coding: utf-8 -*-
"""列出可作为 JS 回调时机 hook 点的候选导出符号。"""
import pefile, re
dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll)
pat = re.compile(r"MakeCallback|CallbackScope|Function@v8@@.*Call|Isolate@v8@@.*Enter|Isolate@v8@@.*Exit|Entered|HandleScope@v8|Script@v8@@.*Run|Context@v8@@.*Enter|CallbackData", re.I)
for s in pe.DIRECTORY_ENTRY_EXPORT.symbols:
    if s.name and pat.search(s.name.decode()):
        print(f"  0x{s.address:x}  {s.name.decode()}")

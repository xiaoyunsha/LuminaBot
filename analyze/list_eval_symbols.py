# -*- coding: utf-8 -*-
import pefile, re
dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll)
pats = ["Global@Context", "ExtrasBinding", "Enter@Context", "NewFromUtf8@String",
        "Compile@Script", "Run@Script", "Enter@Isolate", "Exit@Isolate",
        "GetExtrasBindingObject", "GlobalTemplate", "MaybeLocal"]
for s in pe.DIRECTORY_ENTRY_EXPORT.symbols:
    if not s.name: continue
    n = s.name.decode()
    if any(p in n for p in pats):
        print(f"  0x{s.address:x}  {n}")

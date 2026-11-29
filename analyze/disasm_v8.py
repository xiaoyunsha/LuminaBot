# -*- coding: utf-8 -*-
"""反汇编 QQNT.dll 中 V8 Isolate 导出函数，核对返回值/调用约定。"""
import pefile, capstone, os

dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll)
base = pe.OPTIONAL_HEADER.ImageBase
md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)

want = {
    "?TryGetCurrent@Isolate@v8@@SAPEAV12@XZ": "TryGetCurrent",
    "?GetCurrent@Isolate@v8@@SAPEAV12@XZ": "GetCurrent",
    "?GetCurrentContext@Isolate@v8@@QEAA?AV?$Local@VContext@v8@@@2@XZ": "GetCurrentContext",
}
exp = {e.name.decode(): e for e in pe.DIRECTORY_ENTRY_EXPORT.symbols if e.name}

for mangled, label in want.items():
    e = exp.get(mangled)
    if not e:
        print(label, "NOT EXPORTED"); continue
    rva = e.address
    off = pe.get_offset_from_rva(rva)
    code = pe.__data__[off:off + 64]
    print(f"\n=== {label}  RVA 0x{rva:x}  addr 0x{base+rva:x} ===")
    for i, ins in enumerate(md.disasm(code, base + rva)):
        print(f"  0x{ins.address:x}: {ins.mnemonic:8} {ins.op_str}")
        if i >= 15: break

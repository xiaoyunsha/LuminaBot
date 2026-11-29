# -*- coding: utf-8 -*-
"""完整反汇编 TryGetCurrent / GetCurrentContext，并列出 Isolate/Context/Environment 相关导出符号。"""
import pefile, capstone, re

dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll)
base = pe.OPTIONAL_HEADER.ImageBase
md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
md.detail = True

exp = {e.name.decode(): e for e in pe.DIRECTORY_ENTRY_EXPORT.symbols if e.name}

def disasm_full(name, max_ins=120):
    e = exp.get(name)
    if not e:
        print(name, "NOT EXPORTED"); return
    rva = e.address
    off = pe.get_offset_from_rva(rva)
    code = pe.__data__[off:off + 0x400]
    print(f"\n=== {name}\n    RVA 0x{rva:x}  addr 0x{base+rva:x} ===")
    n = 0
    for ins in md.disasm(code, base + rva):
        print(f"  0x{ins.address:x}: {ins.mnemonic:9} {ins.op_str}")
        n += 1
        if ins.mnemonic == "ret" or n >= max_ins:
            break

for m in [
    "?TryGetCurrent@Isolate@v8@@SAPEAV12@XZ",
    "?GetCurrent@Isolate@v8@@SAPEAV12@XZ",
    "?GetCurrentContext@Isolate@v8@@QEAA?AV?$Local@VContext@v8@@@2@XZ",
]:
    disasm_full(m)

# 符号扫描
print("\n=== 导出符号中含 Isolate / Context / Environment / IsolateData / napi 的条目 ===")
pat = re.compile(r"Isolate|Context|Environment|IsolateData|napi|NativeModule", re.I)
for sym in pe.DIRECTORY_ENTRY_EXPORT.symbols:
    if sym.name and pat.search(sym.name.decode()):
        print(f"  0x{sym.address:x}  {sym.name.decode()}")

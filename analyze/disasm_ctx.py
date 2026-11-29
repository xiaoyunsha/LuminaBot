# -*- coding: utf-8 -*-
import pefile, capstone
dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll); base = pe.OPTIONAL_HEADER.ImageBase
md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64); md.detail = True
exp = {e.name.decode(): e for e in pe.DIRECTORY_ENTRY_EXPORT.symbols if e.name}
e = exp["?GetCurrentContext@Isolate@v8@@QEAA?AV?$Local@VContext@v8@@@2@XZ"]
for target in (e.address, e.address + 0x44, e.address + 0x48):
    off = pe.get_offset_from_rva(target)
    code = pe.__data__[off:off+0x60]
    print(f"\n=== target RVA 0x{target:x} ===")
    n = 0
    for ins in md.disasm(code, base + target):
        print(f"  0x{ins.address:x}: {ins.mnemonic:9} {ins.op_str}")
        n += 1
        if ins.mnemonic == "ret" or n >= 12: break

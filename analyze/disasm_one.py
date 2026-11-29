# -*- coding: utf-8 -*-
import pefile, capstone
dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll); base = pe.OPTIONAL_HEADER.ImageBase
md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64); md.detail = True
exp = {e.name.decode(): e for e in pe.DIRECTORY_ENTRY_EXPORT.symbols if e.name}

def show(label, rva, n=0x80):
    off = pe.get_offset_from_rva(rva); code = pe.__data__[off:off+n]
    print(f"\n=== {label} RVA 0x{rva:x} ===")
    i = 0
    for ins in md.disasm(code, base + rva):
        print(f"  0x{ins.address:x}: {ins.mnemonic:9} {ins.op_str}"); i += 1
        if ins.mnemonic == "ret" or i >= 22: break

show("Compile", exp["?Compile@Script@v8@@SA?AV?$MaybeLocal@VScript@v8@@@2@V?$Local@VContext@v8@@@2@V?$Local@VString@v8@@@2@PEAVScriptOrigin@2@@Z"].address)
# Run thunk jmp 0x180c15750 = base+0xc15750
show("Run entity @0xc15750", 0xc15750)
show("Run export body @0x602ccb0", exp["?Run@Script@v8@@QEAA?AV?$MaybeLocal@VValue@v8@@@2@V?$Local@VContext@v8@@@2@@Z"].address)

# -*- coding: utf-8 -*-
"""反汇编 user32 消息 API 开头指令，供 inline hook 跳板长度判断。"""
import pefile, capstone, ctypes, ctypes.wintypes

import os
u32_path = os.path.join(os.environ["SystemRoot"], "System32", "user32.dll")
print("user32:", u32_path)

pe = pefile.PE(u32_path)
base = pe.OPTIONAL_HEADER.ImageBase
md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
want = {"PeekMessageW", "GetMessageW", "DispatchMessageW"}
for exp in pe.DIRECTORY_ENTRY_EXPORT.symbols:
    if exp.name and exp.name.decode() in want:
        rva = exp.address
        off = pe.get_offset_from_rva(rva)
        code = pe.__data__[off:off + 32]
        print(f"\n--- {exp.name.decode()}  RVA 0x{rva:x}  addr 0x{base+rva:x} ---")
        for i, ins in enumerate(md.disasm(code, base + rva)):
            print(f"  0x{ins.address:x}: {ins.mnemonic:8} {ins.op_str}")
            if i >= 11:
                break

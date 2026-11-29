# -*- coding: utf-8 -*-
"""读取 TLS 静态索引值、PE 段表范围，判断合法 isolate vtable 应落在的地址区间。"""
import pefile, struct

dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll)
base = pe.OPTIONAL_HEADER.ImageBase

# TryGetCurrent: 0x1842940b6 下一条指令; mov eax,[rip+0x8409272]
next_ip = base + 0x42940b6
disp = 0x8409272
target_rva = 0x42940b6 + disp
off = pe.get_offset_from_rva(target_rva)
idx = struct.unpack("<I", pe.__data__[off:off+4])[0]
print(f"static TLS index i = {idx}  (RVA 0x{target_rva:x})")

print("\nPE sections:")
for s in pe.sections:
    name = s.Name.rstrip(b"\x00").decode(errors="replace")
    va = base + s.VirtualAddress
    print(f"  {name:10} VA 0x{va:x}  size 0x{s.Misc_VirtualSize:x}  raw 0x{s.SizeOfRawData:x}  "
          f"range [0x{va:x}, 0x{va+s.Misc_VirtualSize:x})")

# 模块映射范围（所有段并集）
lo = min(base + s.VirtualAddress for s in pe.sections)
hi = max(base + s.VirtualAddress + s.Misc_VirtualSize for s in pe.sections)
print(f"\nmodule mapped range: [0x{lo:x}, 0x{hi:x})")

# 导出表段（代码符号 RVA 分布）
text = [s for s in pe.sections if b".text" in s.Name][0]
print(f".text executable code range: [0x{base+text.VirtualAddress:x}, 0x{base+text.VirtualAddress+text.Misc_VirtualSize:x})")

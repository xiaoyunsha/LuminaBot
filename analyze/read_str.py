# -*- coding: utf-8 -*-
import pefile
dll = r"C:\Program Files\Tencent\QQNT\versions\9.9.36-53644\QQNT.dll"
pe = pefile.PE(dll); base = pe.OPTIONAL_HEADER.ImageBase
data = bytes(pe.__data__)
def rd(rva):
    off = pe.get_offset_from_rva(rva)
    end = data.index(b"\0", off)
    return data[off:end].decode("utf-8", "replace")
# 0x1843041db: lea rcx,[rip+0x6adfbbb]; lea rdx,[rip+0x6adfb87]; call
rcx = 0x43041e2 + 0x6adfbbb
rdx = 0x43041e9 + 0x6adfb87
print("rcx RVA 0x%x: %r" % (rcx, rd(rcx)))
print("rdx RVA 0x%x: %r" % (rdx, rd(rdx)))

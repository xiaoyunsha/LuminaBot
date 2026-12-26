/*
 * rkey_probe.c — 阶段0 native 只读观察探针（QQNT 9.9.38-54985 / build 54985）
 *
 * 职责（只读，不改收发、不主动发包）：
 *  1) 等待 wrapper.node 映射，记录实际模块基址 / 大小，复核 PreferredBase 重定位差；
 *  2) 候选 RVA 落地自检：VirtualQuery 属性 + 前 16 字节 hex + 首指令分类；
 *  3) 仅当 flag 文件 rkey-hook.flag 存在时，对 4 个已确认实体入口挂只读观察 hook：
 *     记录 this(rcx)/rdx/r8/r9、this 对象前 8 qword 与 vtable RVA、各指针前 64B
 *     hex + 可打印 ASCII，供判定明文 protobuf / 密文、会话实例指针与复用性。
 *
 * 仅依据公开接口行为与运行时观察实现，代码为自研。
 *
 * 编译（MSVC x64，见 build_rkey_probe.bat）：
 *   cl /LD /O2 /MT /utf-8 /Fe:rkeyprobe.dll rkey_probe.c psapi.lib
 */
#include <windows.h>
#include <psapi.h>
#include <stdio.h>
#include <wchar.h>
#include <stdint.h>
#include <string.h>

static HANDLE g_log = NULL;
static HINSTANCE g_inst = NULL;
static HMODULE g_wrapper = NULL;
static uintptr_t g_wrapper_base = 0;
static size_t    g_wrapper_size = 0;

/* ---------------- 候选 RVA 自检表 ---------------- */
typedef struct { const char *name; uint32_t rva; } ENTRY;
static ENTRY g_entries[] = {
    { "ECDH_SendOIDB",         0x0007bde4 },
    { "ECDH_SendOIDBv2",       0x0007b7ec },
    { "ECDH_SendSSO",          0x0007c3dc },
    { "ECDH_lambda_OIDB",      0x000806e0 },
    { "ECDH_lambda_OIDBv2",    0x000807d4 },
    { "ECDH_lambda_SSO",       0x000805d0 },
    { "ECDH_InnerSendRequest", 0x000817ba },
    { "RM_RegisterRKey",        0x0092d46c },
    { "RM_GetDownloadRKey",     0x0092d620 },
    { "RM_SetInvalid",          0x0092d8c4 },
    { "Op_ReqDownloadKey",      0x034c78a0 },
    { "Op_ReqUrl",             0x03d423de },
    { "MSFSDK_sendPacket",      0x00c408d0 },
    { "sendPacketImpl",         0x01cc6410 },
    { "onToSendPacket",         0x01d0a430 },
    { "onRecvPacket0",          0x01d0a5c0 },
    { "onRecvPacket1",          0x01d0a650 },
    { "onRecvPacket2",          0x01d0a6c0 },
};
#define N_ENTRIES (sizeof(g_entries) / sizeof(g_entries[0]))

/* ---------------- 观察 hook 槽（仅实体入口，patch_len 为指令对齐边界） ---------------- */
typedef struct {
    const char *name;
    uint32_t rva;
    int patch_len;
    unsigned char *target;
    void *trampoline;
    volatile LONG count;
    int installed;
} SLOT;

static SLOT g_slots[6];
#define N_SLOTS 6

/* ---------------- 日志 ---------------- */
static void log_w(const wchar_t *fmt, ...)
{
    if (!g_log) return;
    wchar_t buf[2048];
    va_list ap; va_start(ap, fmt);
    int n = vswprintf(buf, 2048, fmt, ap);
    va_end(ap);
    if (n > 0) {
        DWORD wr;
        WriteFile(g_log, buf, (DWORD)(n * sizeof(wchar_t)), &wr, NULL);
        WriteFile(g_log, L"\r\n", 4, &wr, NULL);
        FlushFileBuffers(g_log);
    }
}

static const wchar_t *state_name(DWORD s)
{
    switch (s) {
        case MEM_COMMIT:  return L"COMMIT";
        case MEM_RESERVE:  return L"RESERVE";
        case MEM_FREE:     return L"FREE";
        default:           return L"?";
    }
}
static const wchar_t *type_name(DWORD t)
{
    switch (t) {
        case MEM_IMAGE:   return L"IMAGE";
        case MEM_MAPPED:  return L"MAPPED";
        case MEM_PRIVATE: return L"PRIVATE";
        default:          return L"?";
    }
}
static const wchar_t *prot_name(DWORD p)
{
    if (p & PAGE_EXECUTE_READWRITE) return L"RWX";
    if (p & PAGE_EXECUTE_READ)      return L"RX";
    if (p & PAGE_EXECUTE_WRITECOPY) return L"XWC";
    if (p & PAGE_READWRITE)          return L"RW";
    if (p & PAGE_READONLY)           return L"R";
    if (p == PAGE_NOACCESS)          return L"NA";
    return L"?";
}

static const char *classify_prologue(const unsigned char *b, int len)
{
    if (len < 2) return "SHORT";
    if (b[0] == 0xE8 || b[0] == 0xE9 || b[0] == 0xEB) return "THUNK_JMP_CALL";
    if (b[0] == 0xFF && (b[1] == 0x25 || b[1] == 0x15)) return "THUNK_INDIRECT";
    if (b[0] == 0x55 || b[0] == 0x53 || b[0] == 0x56 || b[0] == 0x57) return "PUSH_PROL";
    if ((b[0] & 0xF0) == 0x40 && (b[1] == 0x53 || b[1] == 0x55 || b[1] == 0x56 || b[1] == 0x57))
        return "PUSH_PROL_REX";
    if (b[0] == 0x48 && b[1] == 0x89 && b[2] == 0x5C) return "MOV_RBX_RSP_PROL";
    if (b[0] == 0x48 && b[1] == 0x83 && b[2] == 0xEC) return "SUB_RSP_PROL";
    if (b[0] == 0x48 && b[1] == 0x81 && b[2] == 0xEC) return "SUB_RSP_IMM_PROL";
    if (b[0] == 0x4C && b[1] == 0x89 && b[2] == 0x44) return "MOV_R12_RSP_PROL";
    if (b[0] == 0x41) return "REX_B_PROL?";
    if (b[0] == 0xB8 || b[0] == 0xB9 || b[0] == 0xBA) return "MOV_REG_IMM?";
    return "OTHER";
}

static void selfcheck_entry(const ENTRY *e)
{
    uintptr_t va = g_wrapper_base + e->rva;
    MEMORY_BASIC_INFORMATION mbi;
    unsigned char bytes[16] = {0};
    int readable = 0;

    if (VirtualQuery((void *)va, &mbi, sizeof(mbi)) == 0) {
        log_w(L"%-22hs rva=0x%08X  VirtualQuery FAIL err=%lu", e->name, e->rva, GetLastError());
        return;
    }
    if (mbi.State == MEM_COMMIT && !IsBadReadPtr((void *)va, 16)) {
        memcpy(bytes, (void *)va, 16);
        readable = 1;
    }

    char hex[65] = {0};
    if (readable) {
        for (int i = 0; i < 16; i++) {
            char h[4];
            snprintf(h, sizeof(h), "%02X", bytes[i]);
            strcat(hex, h);
        }
    } else {
        strcpy(hex, "<unreachable>");
    }

    log_w(L"%-22hs rva=0x%08X va=0x%016llX state=%-7hs prot=%-3hs type=%-8hs bytes=%hs",
          e->name, e->rva, (unsigned long long)va,
          state_name(mbi.State), prot_name(mbi.Protect), type_name(mbi.Type), hex);
    if (readable) log_w(L"    classify=%hs", classify_prologue(bytes, 16));
}

static int locate_wrapper(void)
{
    HMODULE mods[2048];
    DWORD needed = 0;
    if (!EnumProcessModules(GetCurrentProcess(), mods, sizeof(mods), &needed)) return 0;
    int count = needed / sizeof(HMODULE);
    for (int i = 0; i < count; i++) {
        wchar_t path[MAX_PATH] = {0};
        if (!GetModuleFileNameExW(GetCurrentProcess(), mods[i], path, MAX_PATH)) continue;
        wchar_t *base = wcsrchr(path, L'\\');
        base = base ? base + 1 : path;
        if (_wcsicmp(base, L"wrapper.node") == 0) {
            MODULEINFO mi;
            if (GetModuleInformation(GetCurrentProcess(), mods[i], &mi, sizeof(mi))) {
                g_wrapper = mods[i];
                g_wrapper_base = (uintptr_t)mi.lpBaseOfDll;
                g_wrapper_size = (size_t)mi.SizeOfImage;
                return 1;
            }
        }
    }
    return 0;
}

static BOOL flag_exists(const char *path)
{
    return GetFileAttributesA(path) != INVALID_FILE_ATTRIBUTES;
}

/* ---------------- 观察 dump 辅助 ---------------- */

/* 对象前 n 个 qword（指针格式） */
static void dump_qwords(const wchar_t *tag, const void *p, int n)
{
    if (!p) { log_w(L"  %s = NULL", tag); return; }
    if (IsBadReadPtr(p, (UINT_PTR)(n * 8))) { log_w(L"  %s = %p unreadable", tag, p); return; }
    const unsigned char *b = (const unsigned char *)p;
    for (int i = 0; i < n; i++) {
        void *q = *(void **)(b + i * 8);
        log_w(L"  %s+0x%03x = %p", tag, i * 8, q);
    }
}

/* 缓冲区前 64B：hex 一行 + ASCII 一行；统计可打印比例供明/密文判读 */
static void dump_buffer(const wchar_t *tag, const void *p)
{
    if (!p) { log_w(L"  %s = NULL", tag); return; }
    if (IsBadReadPtr(p, 64)) { log_w(L"  %s = %p unreadable", tag, p); return; }
    const unsigned char *b = (const unsigned char *)p;
    char hex[129] = {0}, asc[65] = {0};
    int printable = 0;
    for (int i = 0; i < 64; i++) {
        char h[4];
        snprintf(h, sizeof(h), "%02X", b[i]);
        strcat(hex, h);
        unsigned char c = b[i];
        asc[i] = (c >= 0x20 && c <= 0x7E) ? (char)c : '.';
        if (c >= 0x20 && c <= 0x7E) printable++;
    }
    log_w(L"  %s buf=%p hex=%hs", tag, p, hex);
    log_w(L"  %s ascii=%hs printable=%d/64", tag, asc, printable);
}

/* ---------------- inline hook（per-slot 指令对齐长度） ---------------- */

static void write_jmp(unsigned char *dst, void *to)
{
    dst[0] = 0x48; dst[1] = 0xB8;
    *(void **)(dst + 2) = to;
    dst[10] = 0xFF; dst[11] = 0xE0;
}

typedef void *(*fn_obs)(void *, void *, void *, void *);

static int install_slot(SLOT *s, void *hook)
{
    s->target = (unsigned char *)(g_wrapper_base + s->rva);
    if (IsBadReadPtr(s->target, (UINT_PTR)s->patch_len)) return 0;

    void *tr = VirtualAlloc(NULL, 4096, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE);
    if (!tr) return 0;
    memcpy(tr, s->target, s->patch_len);
    write_jmp((unsigned char *)tr + s->patch_len, s->target + s->patch_len);

    DWORD old;
    if (!VirtualProtect(s->target, (SIZE_T)s->patch_len, PAGE_EXECUTE_READWRITE, &old)) {
        VirtualFree(tr, 0, MEM_RELEASE);
        return 0;
    }
    write_jmp(s->target, hook);
    if (s->patch_len > 12) memset(s->target + 12, 0x90, (size_t)(s->patch_len - 12));
    VirtualProtect(s->target, (SIZE_T)s->patch_len, old, &old);
    FlushInstructionCache(GetCurrentProcess(), s->target, (SIZE_T)s->patch_len);

    s->trampoline = tr;
    s->installed = 1;
    return 1;
}

static void uninstall_all(void)
{
    for (int i = 0; i < N_SLOTS; i++) {
        SLOT *s = &g_slots[i];
        if (!s->target || !s->trampoline) continue;
        DWORD old;
        if (VirtualProtect(s->target, (SIZE_T)s->patch_len, PAGE_EXECUTE_READWRITE, &old)) {
            memcpy(s->target, s->trampoline, (SIZE_T)s->patch_len);
            VirtualProtect(s->target, (SIZE_T)s->patch_len, old, &old);
            FlushInstructionCache(GetCurrentProcess(), s->target, (SIZE_T)s->patch_len);
        }
        VirtualFree(s->trampoline, 0, MEM_RELEASE);
        s->trampoline = NULL;
        s->installed = 0;
    }
}

/* ---------------- 观察桩 ---------------- */

#define DUMP_LIMIT_FIRST 5   /* 前 5 次全量 dump */
#define DUMP_SAMPLE_EVERY 100 /* 之后每 100 次记一条计数 */

static void observe_common(int idx, void *rcx, void *rdx, void *r8, void *r9)
{
    SLOT *s = &g_slots[idx];
    LONG n = InterlockedIncrement(&s->count);
    if (n > DUMP_LIMIT_FIRST && (n % DUMP_SAMPLE_EVERY) != 0) return;

    /* napi 回调签名：env=rcx（不透明句柄，不解引用），info=rdx（回调信息结构） */
    log_w(L"[hook] #%ld %hs env(rcx)=%p info(rdx)=%p r8=%p r9=%p",
          n, s->name, rcx, rdx, r8, r9);
    dump_qwords(L"info", rdx, 8);
    dump_buffer(L"info", rdx);
}

static void *h_slot0(void *a, void *b, void *c, void *d)
{ observe_common(0, a, b, c, d); return ((fn_obs)g_slots[0].trampoline)(a, b, c, d); }
static void *h_slot1(void *a, void *b, void *c, void *d)
{ observe_common(1, a, b, c, d); return ((fn_obs)g_slots[1].trampoline)(a, b, c, d); }
static void *h_slot2(void *a, void *b, void *c, void *d)
{ observe_common(2, a, b, c, d); return ((fn_obs)g_slots[2].trampoline)(a, b, c, d); }
static void *h_slot3(void *a, void *b, void *c, void *d)
{ observe_common(3, a, b, c, d); return ((fn_obs)g_slots[3].trampoline)(a, b, c, d); }
static void *h_slot4(void *a, void *b, void *c, void *d)
{ observe_common(4, a, b, c, d); return ((fn_obs)g_slots[4].trampoline)(a, b, c, d); }
static void *h_slot5(void *a, void *b, void *c, void *d)
{ observe_common(5, a, b, c, d); return ((fn_obs)g_slots[5].trampoline)(a, b, c, d); }

static void install_observe_hooks(void)
{
    /* napi 直达回调（env=rcx, info=rdx），RVA 经描述符反推 + prologue 边界校验 */
    struct { uint32_t rva; int len; const char *name; } defs[N_SLOTS] = {
        { 0x00DFB65A, 19, "ECDH_sendOIDB" },
        { 0x00DFB97A, 19, "ECDH_sendOIDBv2" },
        { 0x00DFB2D0, 19, "ECDH_sendSSO" },
        { 0x010EA3FE, 19, "MSF_sendMsfRequest" },
        { 0x00FA4068, 19, "RM_downloadFileUuid" },
        { 0x00FA4CCC, 19, "RM_downloadFileInfo" },
    };
    void *hooks[N_SLOTS] = { h_slot0, h_slot1, h_slot2, h_slot3, h_slot4, h_slot5 };
    for (int i = 0; i < N_SLOTS; i++) {
        g_slots[i].name = defs[i].name;
        g_slots[i].rva = defs[i].rva;
        g_slots[i].patch_len = defs[i].len;
        g_slots[i].count = 0;
        g_slots[i].installed = 0;
        if (install_slot(&g_slots[i], hooks[i])) {
            log_w(L"[hook] installed %hs rva=0x%08X len=%d target=%p tramp=%p",
                  defs[i].name, defs[i].rva, defs[i].len,
                  g_slots[i].target, g_slots[i].trampoline);
        } else {
            log_w(L"[hook] FAILED %hs rva=0x%08X err=%lu", defs[i].name, defs[i].rva, GetLastError());
        }
    }
}

/* ---------------- worker ---------------- */

static DWORD WINAPI worker(LPVOID arg)
{
    (void)arg;
    wchar_t appdata[MAX_PATH], logpath[MAX_PATH];
    GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
    swprintf(logpath, MAX_PATH, L"%s\\QQOneBot", appdata);
    CreateDirectoryW(logpath, NULL);
    swprintf(logpath, MAX_PATH, L"%s\\QQOneBot\\rkey-probe.log", appdata);
    g_log = CreateFileW(logpath, FILE_APPEND_DATA,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (g_log == INVALID_HANDLE_VALUE) g_log = NULL;

    wchar_t dllPath[MAX_PATH] = {0};
    GetModuleFileNameW(g_inst, dllPath, MAX_PATH);
    wchar_t *dllName = wcsrchr(dllPath, L'\\');
    dllName = dllName ? dllName + 1 : dllPath;

    log_w(L"================ rkey probe attached ================");
    log_w(L"pid=%lu tick=%lu dll=%s", GetCurrentProcessId(), GetTickCount(), dllName);

    wchar_t exe[MAX_PATH] = {0};
    GetModuleFileNameW(NULL, exe, MAX_PATH);
    log_w(L"main exe: %s", exe);

    char ejectPid[MAX_PATH], ejectAll[MAX_PATH], hookFlag[MAX_PATH];
    snprintf(ejectPid, sizeof(ejectPid), "C:\\tmp\\qqonebot\\eject-%lu.flag", GetCurrentProcessId());
    snprintf(ejectAll, sizeof(ejectAll), "C:\\tmp\\qqonebot\\eject-all.flag");
    snprintf(hookFlag, sizeof(hookFlag), "C:\\tmp\\qqonebot\\rkey-hook.flag");

    int ready = 0;
    for (int i = 0; i < 120; i++) {
        if (flag_exists(ejectPid) || flag_exists(ejectAll)) {
            log_w(L"eject marker before ready; exit");
            if (g_log) { CloseHandle(g_log); g_log = NULL; }
            FreeLibraryAndExitThread(g_inst, 0);
        }
        if (locate_wrapper()) { ready = 1; break; }
        Sleep(500);
    }

    if (ready) {
        log_w(L"wrapper.node base=0x%016llX size=0x%016llX end=0x%016llX",
              (unsigned long long)g_wrapper_base,
              (unsigned long long)g_wrapper_size,
              (unsigned long long)(g_wrapper_base + g_wrapper_size));
        log_w(L"PreferredBase=0x180000000 relocation delta=0x%016llX",
              (unsigned long long)(g_wrapper_base - 0x180000000ULL));
        log_w(L"---- self-check: candidate RVA landing (%d entries) ----", (int)N_ENTRIES);
        for (size_t i = 0; i < N_ENTRIES; i++) selfcheck_entry(&g_entries[i]);

        if (flag_exists(hookFlag)) {
            log_w(L"[hook] rkey-hook.flag present; installing observe hooks");
            install_observe_hooks();
        } else {
            log_w(L"[hook] observe hooks disabled (no rkey-hook.flag); self-check only");
        }
    } else {
        log_w(L"WARN: wrapper.node not mapped after 60s; enter eject poll");
    }

    for (;;) {
        Sleep(1000);
        if (flag_exists(ejectPid) || flag_exists(ejectAll)) {
            log_w(L"eject marker detected pid=%lu; restoring hooks and freeing library", GetCurrentProcessId());
            uninstall_all();
            if (g_log) { CloseHandle(g_log); g_log = NULL; }
            FreeLibraryAndExitThread(g_inst, 0);
        }
    }
}

BOOL WINAPI DllMain(HINSTANCE inst, DWORD reason, LPVOID reserved)
{
    (void)reserved;
    if (reason == DLL_PROCESS_ATTACH) {
        g_inst = inst;
        DisableThreadLibraryCalls(inst);
        HANDLE t = CreateThread(NULL, 0, worker, NULL, 0, NULL);
        if (t) CloseHandle(t);
    }
    return TRUE;
}

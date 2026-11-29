/*
 * 阶段二-2：V8 isolate 定位探针 Hook DLL
 *
 * 目标：搞清 TryGetCurrent 返回的指针为何被判定无效。
 *  1) hook user32!PeekMessageW（主线程消息泵），在钩子线程内 dump 完整 TLS 链：
 *       T = gs:[0x58]（TLS 数组指针） -> slot0 = *T（TLS 索引 i=0） -> isolate = *(slot0+0x1c0)
 *     逐步 VirtualQuery 记录内存状态，不调用 GetCurrentContext（保持进程稳定）。
 *  2) worker 线程延时枚举本进程所有线程：经 NtQueryInformationThread 取各线程 TEB，
 *     读 TEB+0x58 TLS 指针 -> slot0 -> isolate，记录线程 ID / 指针 / 内存状态，
 *     判断 Node isolate 究竟绑定在哪个线程。
 *
 * 编译（MinGW-w64）：
 *   gcc -shared -static -static-libgcc -O2 -o isolateprobe.dll isolate_probe.c -lpsapi
 */
#include <windows.h>
#include <psapi.h>
#include <intrin.h>
#include <stdio.h>
#include <wchar.h>
#include <tlhelp32.h>
#include <stdint.h>
#include <string.h>
#include <stdlib.h>

static HANDLE g_log = NULL;
static volatile LONG g_attached = 0;
static HMODULE g_qqBase = NULL;
static HINSTANCE g_inst = NULL;      /* DllMain 传入的模块句柄，供 FreeLibraryAndExitThread 使用 */
static volatile LONG g_hooked = 0;    /* PeekMessageW hook 是否已安装（防止重复装） */

/* 多槽 inline hook：0=PeekMessageW(isolate 附着)，1=Shell_NotifyIconW，2=Shell_NotifyIconA(托盘) */
typedef struct {
    unsigned char *target;
    void *trampoline;
    const char *name;
    int installed;
} HOOK_SLOT;
static HOOK_SLOT g_slots[3];
#define SLOT_PEEK   0
#define SLOT_TRAYW  1
#define SLOT_TRAYA  2

/* 托盘拦截开关：flag 文件存在则拦 NIM_ADD/NIM_MODIFY；默认放行只记日志。
   与 eject flag 同机制，由桥/配置层写文件，DLL 被动读取。 */
static volatile LONG g_blockTray = 0;
static const char *TRAY_BLOCK_FLAG = "C:\\tmp\\qqonebot\\tray-block.flag";
static volatile LONG g_trayLogCount = 0;

/* 旧版曾在此硬编码静态 TLS 索引槽 RVA（0xc69d328，9.9.36 专属）。
   版本升级后该偏移漂移、读取到字符串碎片，且 isolate 附着并不依赖 TLS 槽反推：
   直接以 Isolate::TryGetCurrent() 的返回值作为附着 isolate，TLS 链仅作诊断日志。 */
#define TLS_INDEX_RVA 0 /* 已停用：不再读取版本相关的静态槽偏移 */

typedef void *(*fn_IsolateTryGetCurrent)(void);
static fn_IsolateTryGetCurrent pTryGetCurrent = NULL;
typedef void *(*fn_GetCurrentContext)(void *isolate, void *outSlot);
static fn_GetCurrentContext pGetCurrentContext = NULL;
typedef void (*fn_HsCtor)(void *hs, void *isolate);
typedef void (*fn_HsDtor)(void *hs);
static fn_HsCtor pHsCtor = NULL;
static fn_HsDtor pHsDtor = NULL;
/* 0=只 dump 不调 GetCurrentContext（保进程稳定）；1=构造 HandleScope 后调用取 Context */
static int g_callCtx = 1;

/* eval 链路函数指针：静态 sret=rcx,参数 rdx/r8/r9/栈；成员 this=rcx,sret=rdx,参数 r8/r9 */
typedef void *(*fn_Global)(void *ctxSlot, void *outSlot);
typedef void *(*fn_NewUtf8)(void *outSlot, void *iso, const char *ptr, int type, int len);
typedef void *(*fn_Compile)(void *outSlot, void *ctxSlot, void *strSlot, void *origin);
typedef void *(*fn_Run)(void *scriptSlot, void *outSlot, void *ctxSlot);
static fn_Global pGlobal = NULL;
static fn_NewUtf8 pNewUtf8 = NULL;
static fn_Compile pCompile = NULL;
static fn_Run pRun = NULL;
/* 1=在取得 Context 后 eval 常量表达式并 dump 返回值；0=仅取 Context */
static int g_eval = 1;
/* 1=读取 dist JS 脚本、CommonJS 包装后整段 eval 加载；0=仅跑内联表达式 */
static int g_load = 1;

/* 运行期路径：全部相对 DLL 自身位置推导，不写入任何本机绝对路径。
   发布包布局为 <pkg>\out\isolateprobe.dll + <pkg>\dist\*.js，
   探针缓存写到 %APPDATA%\QQOneBot\。 */
static char g_js_dir[MAX_PATH] = {0};
static char g_onebot_path[MAX_PATH] = {0};
static char g_cache_path[MAX_PATH] = {0};
static char g_native_keys_path[MAX_PATH] = {0};

static void resolve_runtime_paths(HINSTANCE inst)
{
    char mod[MAX_PATH] = {0};
    if (!GetModuleFileNameA((HMODULE)inst, mod, MAX_PATH)) return;
    char *slash = strrchr(mod, '\\');
    if (!slash) return;
    *slash = 0;
    char parent[MAX_PATH] = {0};
    snprintf(parent, sizeof(parent), "%s", mod);
    char *s2 = strrchr(parent, '\\');
    if (s2) *s2 = 0;
    snprintf(g_js_dir, sizeof(g_js_dir), "%s\\dist", parent);
    snprintf(g_onebot_path, sizeof(g_onebot_path), "%s\\onebot.js", g_js_dir);
    char appdata[MAX_PATH] = {0};
    if (!GetEnvironmentVariableA("APPDATA", appdata, MAX_PATH) || !appdata[0])
        snprintf(appdata, sizeof(appdata), "%s", parent);
    snprintf(g_cache_path, sizeof(g_cache_path), "%s\\QQOneBot\\cache-probe.txt", appdata);
    snprintf(g_native_keys_path, sizeof(g_native_keys_path), "%s\\QQOneBot\\native-keys.txt", appdata);
}

/* 把 Windows 路径转成可嵌进 JS 单引号字符串的转义形式（反斜杠加倍） */
static const char *js_escape_path(const char *in, char *out, size_t cap)
{
    size_t o = 0;
    for (size_t i = 0; in[i] && o + 2 < cap; i++) {
        if (in[i] == '\\') out[o++] = '\\', out[o++] = '\\';
        else if (in[i] == '\'') out[o++] = '\\', out[o++] = '\'';
        else out[o++] = in[i];
    }
    out[o] = 0;
    return out;
}

static char *read_file(const char *path, long *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (n < 0) { fclose(f); return NULL; }
    char *buf = (char *)malloc((size_t)n + 1);
    if (!buf) { fclose(f); return NULL; }
    size_t rd = fread(buf, 1, (size_t)n, f);
    fclose(f);
    buf[rd] = 0;
    *out_len = (long)rd;
    return buf;
}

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

/* 逐行把文本文件写入探针日志（限前 80 行） */
static void dump_text_file(const char *path) {
    long len = 0;
    char *buf = read_file(path, &len);
    if (!buf) { log_w(L"  [cache dump] file not found"); return; }
    log_w(L"  [cache dump]");
    int rows = 0;
    char *line = buf;
    for (long i = 0; i <= len && rows < 80; i++) {
        if (buf[i] == '\n' || i == len) {
            buf[i] = 0;
            char *e = line + strlen(line) - 1;
            if (e >= line && *e == '\r') *e = 0;
            if (*line) log_w(L"    %S", line);
            rows++;
            line = buf + i + 1;
        }
    }
    free(buf);
}

/* VirtualQuery 摘要：State / Protect / Type，便于判断指针是否落在已提交内存 */
static void log_mem(const wchar_t *tag, const void *p)
{
    MEMORY_BASIC_INFORMATION mbi;
    if (!p) { log_w(L"  %s = NULL", tag); return; }
    if (VirtualQuery(p, &mbi, sizeof(mbi)) == 0) {
        log_w(L"  %s = %p  (VirtualQuery FAILED err=%lu)", tag, p, GetLastError());
        return;
    }
    const wchar_t *state = mbi.State == MEM_COMMIT ? L"COMMIT"
                        : mbi.State == MEM_RESERVE ? L"RESERVE"
                        : mbi.State == MEM_FREE ? L"FREE" : L"?";
    const wchar_t *type = mbi.Type == MEM_IMAGE ? L"IMAGE"
                        : mbi.Type == MEM_MAPPED ? L"MAPPED"
                        : mbi.Type == MEM_PRIVATE ? L"PRIVATE" : L"?";
    log_w(L"  %s = %p  state=%s protect=0x%08lx type=%s base=%p",
          tag, p, state, mbi.Protect, type, mbi.BaseAddress);
}

/* dump n 个 qword */
static void dump_qwords(const wchar_t *tag, const void *p, int n)
{
    if (!p) { log_w(L"  %s = NULL", tag); return; }
    if (IsBadReadPtr(p, (UINT_PTR)(n * 8))) { log_w(L"  %s unreadable", tag); return; }
    const unsigned char *b = (const unsigned char *)p;
    for (int i = 0; i < n; i++) {
        void *q = *(void **)(b + i * 8);
        log_w(L"  %s+0x%03x = %p", tag, i * 8, q);
    }
}

/* ---------------- inline hook 框架（x64，多槽） ---------------- */

static const int g_patch_len = 15;
static int resolve_symbols(void);

static void write_jmp(unsigned char *dst, void *to)
{
    dst[0] = 0x48; dst[1] = 0xB8;
    *(void **)(dst + 2) = to;
    dst[10] = 0xFF; dst[11] = 0xE0;
}

static int install_hook(HOOK_SLOT *slot, void *hook)
{
    if (!slot || !slot->target) return 0;
    void *tr = VirtualAlloc(NULL, 4096, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE);
    if (!tr) return 0;
    memcpy(tr, slot->target, g_patch_len);
    write_jmp((unsigned char *)tr + g_patch_len, slot->target + g_patch_len);

    DWORD old;
    if (!VirtualProtect(slot->target, g_patch_len, PAGE_EXECUTE_READWRITE, &old)) {
        VirtualFree(tr, 0, MEM_RELEASE);
        return 0;
    }
    write_jmp(slot->target, hook);
    VirtualProtect(slot->target, g_patch_len, old, &old);
    FlushInstructionCache(GetCurrentProcess(), slot->target, g_patch_len);
    slot->trampoline = tr;
    slot->installed = 1;
    return 1;
}

/* 恢复所有槽原始字节、释放跳板内存；卸载前调用 */
static void uninstall_hook(void)
{
    for (int i = 0; i < 3; i++) {
        HOOK_SLOT *slot = &g_slots[i];
        if (!slot->target || !slot->trampoline) continue;
        DWORD old;
        if (VirtualProtect(slot->target, g_patch_len, PAGE_EXECUTE_READWRITE, &old)) {
            memcpy(slot->target, slot->trampoline, g_patch_len);
            VirtualProtect(slot->target, g_patch_len, old, &old);
            FlushInstructionCache(GetCurrentProcess(), slot->target, g_patch_len);
        }
        VirtualFree(slot->trampoline, 0, MEM_RELEASE);
        slot->trampoline = NULL;
        slot->installed = 0;
    }
}

/* ---------------- 主线程钩子：dump TLS 链 ---------------- */

static void dump_tls_chain(void)
{
    log_w(L"--- isolate attach on hook thread tid=%lu ---", GetCurrentThreadId());

    /* 附着 isolate 直接取 TryGetCurrent 返回值；不再依赖版本相关的 TLS 静态槽偏移 */
    void *ret = pTryGetCurrent ? pTryGetCurrent() : NULL;
    void *iso = ret;
    log_mem(L"isolate (TryGetCurrent)", iso);

    /* TLS 链仅作诊断：遍历当前线程 TLS 数组槽位，记录非空候选及是否匹配 isolate */
    void *tlsArr = (void *)__readgsqword(0x58);
    log_mem(L"TLS array gs:[0x58]", tlsArr);
    void *chainSlot = NULL, *chainIso = NULL;
    if (tlsArr) {
        for (int i = 0; i < 256; i++) {
            if (IsBadReadPtr((char *)tlsArr + i * sizeof(void *), sizeof(void *))) continue;
            void *s = *(void **)((char *)tlsArr + i * sizeof(void *));
            if (!s || IsBadReadPtr((char *)s + 0x1c0, sizeof(void *))) continue;
            void *ci = *(void **)((char *)s + 0x1c0);
            if (!ci) continue;
            if (!chainSlot) { chainSlot = s; chainIso = ci; }
            if (ci == iso) { chainSlot = s; chainIso = ci; log_w(L"  TLS slot[%d] matches isolate", i); }
        }
    }
    log_mem(L"chain slot (diagnostic)", chainSlot);
    log_mem(L"chain isolate (diagnostic)", chainIso);
    log_w(L"  isolate matches chain: %d", iso == chainIso);

    void *f158 = NULL, *f230 = NULL, *f238 = NULL, *f100d0 = NULL;
    LONG f240 = 0, f244 = 0;
    if (iso && !IsBadReadPtr((char *)iso + 0x100d0, sizeof(void *))) {
        f158 = *(void **)((char *)iso + 0x158);
        f230 = *(void **)((char *)iso + 0x230);
        f238 = *(void **)((char *)iso + 0x238);
        f100d0 = *(void **)((char *)iso + 0x100d0);
        f240 = *(LONG *)((char *)iso + 0x240);
        f244 = *(LONG *)((char *)iso + 0x244);
    }
    log_mem(L"iso+0x158 (current context)", f158);
    log_mem(L"iso+0x230 (handle scope low)", f230);
    log_mem(L"iso+0x238 (handle scope high)", f238);
    log_w(L"iso+0x240 scope level=%ld  iso+0x244 max level=%ld", f240, f244);
    log_mem(L"iso+0x100d0 (scope chain object)", f100d0);

    dump_qwords(L"chain isolate", chainIso, 78);
    if (iso && iso != chainIso) dump_qwords(L"isolate", iso, 78);

    if (g_callCtx && iso && pGetCurrentContext) {
        unsigned char hs[0x20];
        if (pHsCtor) {
            pHsCtor(hs, iso);
            log_w(L"  after HandleScope ctor: hs+0=%p hs+8=%p hs+0x10=%p",
                  *(void **)(hs), *(void **)(hs + 8), *(void **)(hs + 0x10));
            log_mem(L"iso+0x230 after scope", *(void **)((char *)iso + 0x230));
            log_mem(L"iso+0x238 after scope", *(void **)((char *)iso + 0x238));
            log_w(L"iso+0x240 level after scope=%ld", *(LONG *)((char *)iso + 0x240));
        }
        void *ctxSlot = NULL;
        void *ctxLocal = pGetCurrentContext(iso, &ctxSlot);
        void *ctxObj = NULL;
        log_w(L"  GetCurrentContext: outSlot=%p ret=%p", ctxSlot, ctxLocal);
        log_mem(L"context slot", ctxSlot);
        if (ctxSlot && !IsBadReadPtr(ctxSlot, sizeof(void *))) ctxObj = *(void **)ctxSlot;
        log_mem(L"context object", ctxObj);
        if (ctxObj) dump_qwords(L"context", ctxObj, 16);

        if (g_eval && ctxSlot && pNewUtf8 && pCompile && pRun) {
            char *code = NULL;
            long code_len = 0;
            if (g_load) {
                long src_len = 0;
                char load_path[MAX_PATH] = {0};
                snprintf(load_path, sizeof(load_path), "%s\\inject.js", g_js_dir);
                char *src = read_file(load_path, &src_len);
                if (!src) {
                    log_w(L"  [load] cannot read JS file: %S", load_path);
                } else {
                    char ob_escaped[MAX_PATH * 2] = {0};
                    js_escape_path(g_onebot_path, ob_escaped, sizeof(ob_escaped));
                    const char *pre1 =
                        "(function(){try{var module=process.mainModule;"
                        "var exports=module.exports;"
                        "var __origR=process.mainModule.require;"
                        "var __fs=__origR('fs'),__path=__origR('path');"
                        "function __appDir(){try{var exe=process.execPath,root=__path.dirname(exe),vd=__path.join(root,'versions'),best=null;"
                        "if(__fs.existsSync(vd)){var ds=__fs.readdirSync(vd);for(var k=0;k<ds.length;k++){var app=__path.join(vd,ds[k],'resources','app');"
                        "if(__fs.existsSync(__path.join(app,'wrapper.node')))best=app;}}return best;}catch(e){return null;}}"
                        "var __app=__appDir();"
                        "var require=function(id){"
                        "if(id==='../wrapper.node'||id==='../major.node'){var nm=(id==='../wrapper.node')?'wrapper.node':'major.node';"
                        "try{return __origR(id);}catch(e){}if(__app){try{return __origR(__path.join(__app,nm));}catch(e){}}}"
                        "if(id==='./onebot'){"
                        "var __obAbs='";
                    const char *pre2 =
                        "';"
                        "var __fs=__origR('fs');var __src=__fs.readFileSync(__obAbs,'utf8');"
                        "var __m={exports:{}};"
                        "(function(module,exports,require){(0,eval)(__src);})(__m,__m.exports,__origR);"
                        "return __m.exports;}"
                        "return __origR(id);};"
                        "var __dirname=\"\";var __filename=\"\";\n";
                    const char *suf =
                        "\n;global.__obLoaded=1;}catch(e){global.__obLoaded=2;}"
                        "return global.__obLoaded;})()";
                    size_t p1l = strlen(pre1), p2l = strlen(pre2), obl = strlen(ob_escaped), sl = strlen(suf);
                    code = (char *)malloc(p1l + obl + p2l + (size_t)src_len + sl + 1);
                    if (code) {
                        memcpy(code, pre1, p1l);
                        memcpy(code + p1l, ob_escaped, obl);
                        memcpy(code + p1l + obl, pre2, p2l);
                        memcpy(code + p1l + obl + p2l, src, (size_t)src_len);
                        memcpy(code + p1l + obl + p2l + src_len, suf, sl + 1);
                        code_len = (long)(p1l + obl + p2l + src_len + sl);
                    }
                    free(src);
                }
            } else {
                /* 路线 a：绝对路径 require 原生 .node，探测导出对象 */
                char nk_escaped[MAX_PATH * 2] = {0};
                js_escape_path(g_native_keys_path, nk_escaped, sizeof(nk_escaped));
                const char *expr1 =
                    "(function(){var r=process.mainModule.require;var fs=r('fs'),path=r('path');var L=[];"
                    "var base=(function(){try{var vd=path.join(path.dirname(process.execPath),'versions'),b=null;"
                    "if(fs.existsSync(vd)){var ds=fs.readdirSync(vd);for(var k=0;k<ds.length;k++){var app=path.join(vd,ds[k],'resources','app');"
                    "if(fs.existsSync(path.join(app,'wrapper.node')))b=app;}}return b?b+path.sep:'';}catch(e){return '';}})();"
                    "function dump(n,id){try{var m=r(base+id);L.push(n+' type='+typeof m);"
                    "if(m&&typeof m==='object'){Object.keys(m).forEach(function(k){L.push('  '+k+' : '+typeof m[k]);});}}"
                    "catch(e){L.push(n+' ERR '+e.message);}}"
                    "dump('wrapper','wrapper.node');dump('major','major.node');dump('ipc','ipc.node');"
                    "try{fs.writeFileSync('";
                const char *expr2 =
                    "',L.join('\\n'));}catch(e){}"
                    "return L.length;})()";
                size_t e1l = strlen(expr1), e2l = strlen(expr2), nkl = strlen(nk_escaped);
                code_len = (long)(e1l + nkl + e2l);
                code = (char *)malloc(e1l + nkl + e2l + 1);
                if (code) {
                    memcpy(code, expr1, e1l);
                    memcpy(code + e1l, nk_escaped, nkl);
                    memcpy(code + e1l + nkl, expr2, e2l + 1);
                }
            }

            if (code) {
                void *strSlot = NULL, *scriptSlot = NULL, *resultSlot = NULL;
                void *strLocal = pNewUtf8(&strSlot, iso, code, 0, (int)code_len);
                log_w(L"  NewFromUtf8: strSlot=%p ret=%p len=%ld", strSlot, strLocal, code_len);
                void *scriptLocal = pCompile(&scriptSlot, ctxSlot, strSlot, NULL);
                log_w(L"  Compile: scriptSlot=%p ret=%p", scriptSlot, scriptLocal);
                void *resultLocal = pRun(scriptSlot, &resultSlot, ctxSlot);
                log_w(L"  Run: resultSlot=%p ret=%p", resultSlot, resultLocal);
                long long raw = 0;
                if (resultSlot && !IsBadReadPtr(resultSlot, sizeof(void *)))
                    raw = *(long long *)resultSlot;
                log_w(L"  eval result raw=0x%llx tag=%d", raw, (int)(raw & 1));
                if ((raw & 1) == 0) {
                    long long v = (long long)((int32_t)raw) >> 1;
                    if (g_load) {
                        log_w(L"  [load] result=%lld  (1=OK, 2=exception)", v);
                    } else {
                        const char *names[8] = {
                            "wrapper.node object", "major.node object", "ipc.node object",
                            "wrapper has keys", "major has keys", "", "", ""};
                        log_w(L"  probe mask=%lld", v);
                        for (int k = 0; k < 8; k++)
                            if ((v & (1LL << k)) && names[k][0])
                                log_w(L"    [bit%d] %s present", k, names[k]);
                    }
                } else if (raw) {
                    dump_qwords(L"eval heap result", (void *)raw, 8);
                }
                free(code);
                dump_text_file(g_cache_path);
            }
        }
        if (pHsDtor) pHsDtor(hs);
    }
}

static int WINAPI hook_PeekMessageW(LPMSG m, HWND h, UINT a, UINT b, UINT c)
{
    int ret = ((int (WINAPI *)(LPMSG, HWND, UINT, UINT, UINT))g_slots[SLOT_PEEK].trampoline)(m, h, a, b, c);

    /* 仅当主线程此刻附着在 V8 isolate 内才定案；未附着则不占用一次性标志，下次消息泵重试 */
    if (!pTryGetCurrent) resolve_symbols();
    if (pTryGetCurrent) {
        void *isoNow = pTryGetCurrent();
        if (isoNow && InterlockedCompareExchange(&g_attached, 1, 0) == 0) {
            dump_tls_chain();
        }
    }
    return ret;
}

/* ---------------- 托盘注册拦截（Shell_NotifyIconW/A） ---------------- */

static const wchar_t *nim_name(DWORD m)
{
    switch (m) {
        case 0: return L"ADD";
        case 1: return L"MODIFY";
        case 2: return L"DELETE";
        case 3: return L"SETFOCUS";
        case 4: return L"SETVERSION";
        default: return L"?";
    }
}

/* 限频：前 20 条全记，之后每 50 条记一条，避免 MODIFY 频繁刷日志 */
static int tray_log_allowed(void)
{
    LONG n = InterlockedIncrement(&g_trayLogCount);
    return n <= 20 || (n % 50) == 0;
}

static BOOL WINAPI hook_ShellNotifyIconW(DWORD dwMessage, PNOTIFYICONDATAW pnid)
{
    int blocked = g_blockTray && (dwMessage == 0 || dwMessage == 1);
    if (tray_log_allowed()) {
        if (pnid && !IsBadReadPtr(pnid, sizeof(NOTIFYICONDATAW))) {
            log_w(L"[trayW] %s hwnd=%p uID=%u tip=%S%s",
                  nim_name(dwMessage), pnid->hWnd, pnid->uID, pnid->szTip,
                  blocked ? L" [BLOCKED]" : L"");
        } else {
            log_w(L"[trayW] %s pnid=%p%s", nim_name(dwMessage), pnid, blocked ? L" [BLOCKED]" : L"");
        }
    }
    if (blocked) return TRUE;
    return ((BOOL (WINAPI *)(DWORD, PNOTIFYICONDATAW))g_slots[SLOT_TRAYW].trampoline)(dwMessage, pnid);
}

static BOOL WINAPI hook_ShellNotifyIconA(DWORD dwMessage, PNOTIFYICONDATAA pnid)
{
    int blocked = g_blockTray && (dwMessage == 0 || dwMessage == 1);
    if (tray_log_allowed()) {
        if (pnid && !IsBadReadPtr(pnid, sizeof(NOTIFYICONDATAA))) {
            log_w(L"[trayA] %s hwnd=%p uID=%u tip=%S%s",
                  nim_name(dwMessage), pnid->hWnd, pnid->uID, pnid->szTip,
                  blocked ? L" [BLOCKED]" : L"");
        } else {
            log_w(L"[trayA] %s pnid=%p%s", nim_name(dwMessage), pnid, blocked ? L" [BLOCKED]" : L"");
        }
    }
    if (blocked) return TRUE;
    return ((BOOL (WINAPI *)(DWORD, PNOTIFYICONDATAA))g_slots[SLOT_TRAYA].trampoline)(dwMessage, pnid);
}

/* ---------------- 跨线程枚举 isolate 绑定线程 ---------------- */

typedef NTSTATUS (NTAPI *pfn_NtQueryInformationThread)(HANDLE, ULONG, PVOID, ULONG, PULONG);
static pfn_NtQueryInformationThread g_NtQueryInformationThread = NULL;

typedef struct _THREAD_BASIC_INFORMATION {
    LONG ExitStatus;
    LONG _pad;
    PVOID TebBaseAddress;
    PVOID ProcessId;
    PVOID ThreadId;
    PVOID Reserved3;
} THREAD_BASIC_INFORMATION;

static void enum_threads(void)
{
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    if (snap == INVALID_HANDLE_VALUE) { log_w(L"snapshot failed err=%lu", GetLastError()); return; }
    THREADENTRY32 te; te.dwSize = sizeof(te);
    DWORD pid = GetCurrentProcessId();
    log_w(L"--- cross-thread isolate scan, pid=%lu (TLS slots enumerated) ---", pid);

    if (Thread32First(snap, &te)) {
        do {
            if (te.th32OwnerProcessID != pid) continue;
            HANDLE h = OpenThread(THREAD_QUERY_INFORMATION, FALSE, te.th32ThreadID);
            if (!h) continue;
            THREAD_BASIC_INFORMATION tbi;
            ULONG retLen = 0;
            NTSTATUS st = g_NtQueryInformationThread
                ? g_NtQueryInformationThread(h, 0, &tbi, sizeof(tbi), &retLen) : (NTSTATUS)-1;
            DWORD teErr = GetLastError();
            void *teb = st == 0 ? tbi.TebBaseAddress : NULL;
            void *tlsArr = NULL, *slot = NULL, *iso = NULL;
            int slotNo = -1;
            if (teb && !IsBadReadPtr((char *)teb + 0x58, sizeof(void *))) {
                tlsArr = *(void **)((char *)teb + 0x58);
                if (tlsArr) {
                    for (int i = 0; i < 256; i++) {
                        if (IsBadReadPtr((char *)tlsArr + i * sizeof(void *), sizeof(void *))) continue;
                        void *s = *(void **)((char *)tlsArr + i * sizeof(void *));
                        if (!s || IsBadReadPtr((char *)s + 0x1c0, sizeof(void *))) continue;
                        void *ci = *(void **)((char *)s + 0x1c0);
                        if (ci) { slot = s; iso = ci; slotNo = i; break; }
                    }
                }
            }
            MEMORY_BASIC_INFORMATION mbi;
            const wchar_t *isoState = L"?";
            if (iso && VirtualQuery(iso, &mbi, sizeof(mbi)))
                isoState = mbi.State == MEM_COMMIT ? L"COMMIT" : mbi.State == MEM_RESERVE ? L"RESERVE" : L"FREE";
            log_w(L"  tid=%lu st=0x%lx retLen=%lu err=%lu teb=%p tls=%p slot[%d]=%p isolate=%p isoState=%s",
                  te.th32ThreadID, (unsigned long)st, retLen, teErr, teb, tlsArr, slotNo, slot, iso, isoState);
            CloseHandle(h);
        } while (Thread32Next(snap, &te));
    }
    CloseHandle(snap);
}

/* 解析内核模块与 V8/user32 符号。模块尚未映射时返回 0，由 worker 轮询重试；
   已取到的符号指针不清空。返回 1=关键符号（TryGetCurrent + PeekMessageW）就绪。 */
static int resolve_symbols(void)
{
    HMODULE hQQ = GetModuleHandleW(L"QQNT.dll");
    if (!hQQ) return 0;
    g_qqBase = hQQ;

    pTryGetCurrent = (fn_IsolateTryGetCurrent)GetProcAddress(
        hQQ, "?TryGetCurrent@Isolate@v8@@SAPEAV12@XZ");
    pGetCurrentContext = (fn_GetCurrentContext)GetProcAddress(
        hQQ, "?GetCurrentContext@Isolate@v8@@QEAA?AV?$Local@VContext@v8@@@2@XZ");
    pHsCtor = (fn_HsCtor)GetProcAddress(hQQ, "??0HandleScope@v8@@QEAA@PEAVIsolate@1@@Z");
    pHsDtor = (fn_HsDtor)GetProcAddress(hQQ, "??1HandleScope@v8@@QEAA@XZ");
    pGlobal = (fn_Global)GetProcAddress(hQQ, "?Global@Context@v8@@QEAA?AV?$Local@VObject@v8@@@2@XZ");
    pNewUtf8 = (fn_NewUtf8)GetProcAddress(hQQ, "?NewFromUtf8@String@v8@@SA?AV?$MaybeLocal@VString@v8@@@2@PEAVIsolate@2@PEBDW4NewStringType@2@H@Z");
    pCompile = (fn_Compile)GetProcAddress(hQQ, "?Compile@Script@v8@@SA?AV?$MaybeLocal@VScript@v8@@@2@V?$Local@VContext@v8@@@2@V?$Local@VString@v8@@@2@PEAVScriptOrigin@2@@Z");
    pRun = (fn_Run)GetProcAddress(hQQ, "?Run@Script@v8@@QEAA?AV?$MaybeLocal@VValue@v8@@@2@V?$Local@VContext@v8@@@2@@Z");

    HMODULE hNtdll = GetModuleHandleW(L"ntdll.dll");
    if (hNtdll) g_NtQueryInformationThread = (pfn_NtQueryInformationThread)GetProcAddress(hNtdll, "NtQueryInformationThread");

    HMODULE hU32 = GetModuleHandleW(L"user32.dll");
    if (hU32) {
        g_slots[SLOT_PEEK].target = (unsigned char *)GetProcAddress(hU32, "PeekMessageW");
    }
    /* Shell_NotifyIconW/A 由 shell32.dll 导出（user32 不导出） */
    HMODULE hShell32 = GetModuleHandleW(L"shell32.dll");
    if (hShell32) {
        g_slots[SLOT_TRAYW].target = (unsigned char *)GetProcAddress(hShell32, "Shell_NotifyIconW");
        g_slots[SLOT_TRAYA].target = (unsigned char *)GetProcAddress(hShell32, "Shell_NotifyIconA");
    }

    if (!pTryGetCurrent || !g_slots[SLOT_PEEK].target) return 0;
    return 1;
}

static DWORD WINAPI worker(LPVOID arg)
{
    (void)arg;
    wchar_t appdata[MAX_PATH], logpath[MAX_PATH];
    GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
    swprintf(logpath, MAX_PATH, L"%s\\QQOneBot", appdata);
    CreateDirectoryW(logpath, NULL);
    swprintf(logpath, MAX_PATH, L"%s\\QQOneBot\\isolate-probe.log", appdata);
    g_log = CreateFileW(logpath, FILE_APPEND_DATA, FILE_SHARE_READ, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (g_log == INVALID_HANDLE_VALUE) g_log = NULL;

    log_w(L"================ isolate probe attached ================");
    log_w(L"pid=%lu tick=%lu", GetCurrentProcessId(), GetTickCount());

    char ejectPid[MAX_PATH], ejectAll[MAX_PATH];
    snprintf(ejectPid, sizeof(ejectPid), "C:\\tmp\\qqonebot\\eject-%lu.flag", GetCurrentProcessId());
    snprintf(ejectAll, sizeof(ejectAll), "C:\\tmp\\qqonebot\\eject-all.flag");

    /* 前置注入时进程刚从挂起恢复，QQNT.dll/user32.dll 可能尚未映射；
       轮询等待模块就绪后再解析符号、安装 hook，避免符号一次性取空后永不重试。 */
    int ready = 0;
    for (int i = 0; i < 120; i++) {
        if (GetFileAttributesA(ejectPid) != INVALID_FILE_ATTRIBUTES ||
            GetFileAttributesA(ejectAll) != INVALID_FILE_ATTRIBUTES) {
            log_w(L"eject marker before attach; exit worker");
            FreeLibraryAndExitThread(g_inst, 0);
        }
        if (resolve_symbols()) { ready = 1; break; }
        Sleep(500);
    }

    if (ready) {
        log_w(L"QQNT.dll handle=%p", g_qqBase);
        log_w(L"TryGetCurrent=%p GetCurrentContext=%p HsCtor=%p HsDtor=%p",
              pTryGetCurrent, pGetCurrentContext, pHsCtor, pHsDtor);
        log_w(L"Global=%p NewUtf8=%p Compile=%p Run=%p", pGlobal, pNewUtf8, pCompile, pRun);
        log_w(L"NtQueryInformationThread=%p PeekMessageW=%p", g_NtQueryInformationThread, g_slots[SLOT_PEEK].target);
        log_w(L"Shell_NotifyIconW=%p Shell_NotifyIconA=%p", g_slots[SLOT_TRAYW].target, g_slots[SLOT_TRAYA].target);
        if (install_hook(&g_slots[SLOT_PEEK], (void *)hook_PeekMessageW)) {
            InterlockedExchange(&g_hooked, 1);
            log_w(L"PeekMessageW hook installed OK");
        } else {
            log_w(L"PeekMessageW hook install FAILED, err=%lu", GetLastError());
        }
        /* 托盘 hook 独立安装，不依赖 isolate 符号；取不到目标则跳过 */
        if (g_slots[SLOT_TRAYW].target && install_hook(&g_slots[SLOT_TRAYW], (void *)hook_ShellNotifyIconW))
            log_w(L"Shell_NotifyIconW hook installed OK");
        else
            log_w(L"Shell_NotifyIconW hook skipped/failed");
        if (g_slots[SLOT_TRAYA].target && install_hook(&g_slots[SLOT_TRAYA], (void *)hook_ShellNotifyIconA))
            log_w(L"Shell_NotifyIconA hook installed OK");
        else
            log_w(L"Shell_NotifyIconA hook skipped/failed");
        /* 等 Node isolate 初始化后再跨线程扫描 */
        Sleep(1000);
        enum_threads();
    } else {
        log_w(L"WARN: symbols not ready after 60s; enter eject poll with lazy retry");
    }

    for (;;) {
        Sleep(500);
        /* 刷新托盘拦截开关：flag 存在即拦，否则放行 */
        InterlockedExchange(&g_blockTray,
            GetFileAttributesA(TRAY_BLOCK_FLAG) != INVALID_FILE_ATTRIBUTES ? 1 : 0);
        BOOL want = GetFileAttributesA(ejectPid) != INVALID_FILE_ATTRIBUTES
                  || GetFileAttributesA(ejectAll) != INVALID_FILE_ATTRIBUTES;
        if (want) {
            log_w(L"eject marker detected pid=%lu; restoring hook and freeing library", GetCurrentProcessId());
            uninstall_hook();
            log_w(L"hook restored; FreeLibraryAndExitThread");
            FreeLibraryAndExitThread(g_inst, 0);
        }
        /* 兜底：hook 仍未装上时，继续尝试解析符号并安装 */
        if (!g_hooked && resolve_symbols()) {
            if (install_hook(&g_slots[SLOT_PEEK], (void *)hook_PeekMessageW)) {
                InterlockedExchange(&g_hooked, 1);
                log_w(L"lazy retry: PeekMessageW hook installed OK");
                enum_threads();
            }
        }
        /* 兜底：托盘 hook 懒安装 */
        if (!g_slots[SLOT_TRAYW].installed && g_slots[SLOT_TRAYW].target)
            install_hook(&g_slots[SLOT_TRAYW], (void *)hook_ShellNotifyIconW);
        if (!g_slots[SLOT_TRAYA].installed && g_slots[SLOT_TRAYA].target)
            install_hook(&g_slots[SLOT_TRAYA], (void *)hook_ShellNotifyIconA);
    }
}

BOOL WINAPI DllMain(HINSTANCE inst, DWORD reason, LPVOID reserved)
{
    (void)reserved;
    if (reason == DLL_PROCESS_ATTACH) {
        g_inst = inst;
        DisableThreadLibraryCalls(inst);
        resolve_runtime_paths(inst);
        HANDLE t = CreateThread(NULL, 0, worker, NULL, 0, NULL);
        if (t) CloseHandle(t);
    }
    return TRUE;
}

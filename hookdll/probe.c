/*
 * QQNT 探针 Hook DLL（阶段一）
 * 职责：被注入 QQ 主进程后，在本地写探针日志，验证注入链路并枚举已加载模块。
 * 本阶段不接触 V8 / Node 上下文，仅使用 Win32 API。
 * 编译（MinGW-w64）：
 *   gcc -shared -static -static-libgcc -O2 -o hookprobe.dll probe.c -lpsapi
 */
#include <windows.h>
#include <psapi.h>
#include <stdio.h>
#include <wchar.h>

static HANDLE g_log = NULL;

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

static void log_module_summary(HANDLE proc)
{
    HMODULE mods[1024];
    DWORD needed = 0;
    if (!EnumProcessModules(proc, mods, sizeof(mods), &needed)) {
        log_w(L"EnumProcessModules failed, err=%lu", GetLastError());
        return;
    }
    int count = needed / sizeof(HMODULE);
    wchar_t path[MAX_PATH];
    int has_major = 0, has_wrapper = 0, has_ipc = 0, has_qqex = 0, has_sharp = 0;
    log_w(L"loaded modules (%d):", count);
    for (int i = 0; i < count; i++) {
        if (GetModuleFileNameExW(proc, mods[i], path, MAX_PATH) == 0) continue;
        const wchar_t *base = wcsrchr(path, L'\\');
        base = base ? base + 1 : path;
        log_w(L"  - %s", base);
        if      (!_wcsicmp(base, L"major.node"))   has_major = 1;
        else if (!_wcsicmp(base, L"wrapper.node")) has_wrapper = 1;
        else if (!_wcsicmp(base, L"ipc.node"))    has_ipc = 1;
        else if (!_wcsicmp(base, L"qqex.node"))   has_qqex = 1;
        else if (!_wcsnicmp(base, L"sharp-", 6))   has_sharp = 1;
    }
    log_w(L"summary: major.node=%d wrapper.node=%d ipc.node=%d qqex.node=%d sharp=%d",
          has_major, has_wrapper, has_ipc, has_qqex, has_sharp);
}

static DWORD WINAPI worker(LPVOID arg)
{
    (void)arg;
    wchar_t appdata[MAX_PATH];
    wchar_t logpath[MAX_PATH];
    GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
    swprintf(logpath, MAX_PATH, L"%s\\QQOneBot", appdata);
    CreateDirectoryW(logpath, NULL);
    swprintf(logpath, MAX_PATH, L"%s\\QQOneBot\\probe.log", appdata);
    g_log = CreateFileW(logpath, FILE_APPEND_DATA, FILE_SHARE_READ, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (g_log == INVALID_HANDLE_VALUE) g_log = NULL;

    log_w(L"================ probe attached ================");
    log_w(L"time: %lu (GetTickCount), pid=%lu", GetTickCount(), GetCurrentProcessId());

    wchar_t self[MAX_PATH];
    GetModuleFileNameW(NULL, self, MAX_PATH);
    log_w(L"main exe: %s", self);

    HANDLE proc = GetCurrentProcess();
    log_module_summary(proc);

    log_w(L"probe worker finished; DLL remains loaded.");
    return 0;
}

BOOL WINAPI DllMain(HINSTANCE inst, DWORD reason, LPVOID reserved)
{
    (void)inst; (void)reserved;
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(inst);
        HANDLE t = CreateThread(NULL, 0, worker, NULL, 0, NULL);
        if (t) CloseHandle(t);
    }
    return TRUE;
}

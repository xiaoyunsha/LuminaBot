/*
 * uin_probe：外部只读探针，在未注入状态下经内核句柄表把 QQ 进程认到登录账号。
 *
 * 思路（D1，不注入、不写远端进程内存、不挂远程线程）：
 *  1) Toolhelp 快照出所有 QQ.exe 的 PID；
 *  2) NtQuerySystemInformation(SystemExtendedHandleInformation) 取全局句柄表；
 *  3) 对属于 QQ 进程的句柄，DuplicateHandle 到本进程后 NtQueryObject 取对象路径；
 *  4) 只从账号语境目录段提取 uin：Tencent Files\<号>、qqnt_<号>、qq-browser-<号>、
 *     gamecenterpub-<号>；文件名里的序号（leveldb 编号等）不计入。
 *
 * 输出：stdout 纯 JSON，形如 [{"pid":18780,"uin":"1628979913"}, ...]；
 *       诊断与错误只走 stderr，后端解析 stdout。
 *
 * 编译（MSVC BuildTools，x64）：
 *   cl /nologo /O2 /W3 /MT /utf-8 /DUNICODE /D_UNICODE uin_probe.c /Fe:uinprobe.exe /link psapi.lib
 */
#include <windows.h>
#include <stdio.h>
#include <wchar.h>
#include <tlhelp32.h>
#include <stdint.h>
#include <string.h>
#include <stdlib.h>

typedef NTSTATUS (NTAPI *pfn_NtQuerySystemInformation)(ULONG, PVOID, ULONG, PULONG);
typedef NTSTATUS (NTAPI *pfn_NtQueryObject)(HANDLE, ULONG, PVOID, ULONG, PULONG);

#define SystemExtendedHandleInformation 64
#define ObjectNameInformation 1
#define STATUS_INFO_LENGTH_MISMATCH ((NTSTATUS)0xC0000004L)

/* SystemExtendedHandleInformation (0x40) 条目布局，x64，Object 居首 */
typedef struct _SHANDLE_ENTRY {
    PVOID     Object;
    ULONG_PTR UniqueProcessId;
    ULONG_PTR HandleValue;
    ULONG     GrantedAccess;
    USHORT    CreatorBackTraceIndex;
    USHORT    ObjectTypeIndex;
    ULONG     HandleAttributes;
    ULONG     Reserved;
} SHANDLE_ENTRY;

typedef struct _SYS_HANDLE_INFO {
    ULONG_PTR NumberOfHandles;
    ULONG_PTR Reserved;
    SHANDLE_ENTRY Handles[1];
} SYS_HANDLE_INFO;

typedef struct _MY_UNICODE_STRING {
    USHORT Length;
    USHORT MaximumLength;
    PWSTR  Buffer;
} MY_UNICODE_STRING;

typedef struct _OBJ_NAME_INFO {
    MY_UNICODE_STRING Name;
    WCHAR Buffer[1];
} OBJ_NAME_INFO;

static pfn_NtQuerySystemInformation pNtQuerySystemInformation = NULL;
static pfn_NtQueryObject pNtQueryObject = NULL;

#define MAX_PID_UIN 256
typedef struct {
    DWORD pid;
    WCHAR uin[16];
    int   votes;
} PID_UIN;

static PID_UIN g_map[MAX_PID_UIN];
static int g_mapN = 0;

static int enum_qq_pids(DWORD *pids, int cap)
{
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32 pe;
    pe.dwSize = sizeof(pe);
    int n = 0;
    if (Process32First(snap, &pe)) {
        do {
            if (_wcsicmp(pe.szExeFile, L"QQ.exe") == 0 && n < cap)
                pids[n++] = pe.th32ProcessID;
        } while (Process32Next(snap, &pe));
    }
    CloseHandle(snap);
    return n;
}

static int pid_in(const DWORD *pids, int n, DWORD pid)
{
    for (int i = 0; i < n; i++) if (pids[i] == pid) return 1;
    return 0;
}

static int is_digits(const WCHAR *s, int min, int max)
{
    if (!s || !*s) return 0;
    int n = 0;
    while (*s) {
        if (*s < L'0' || *s > L'9') return 0;
        n++; s++;
    }
    return n >= min && n <= max;
}

/* 从内核对象路径的目录段提取账号 uin；命中返回 1，out 写入纯数字串 */
static int extract_uin(const WCHAR *path, WCHAR out[16])
{
    out[0] = 0;
    const WCHAR *prefixes[] = { L"qqnt_", L"qq-browser-", L"gamecenterpub-", NULL };
    WCHAR prev[64] = {0};
    const WCHAR *seg = path;
    while (*seg) {
        const WCHAR *slash = wcschr(seg, L'\\');
        int len = slash ? (int)(slash - seg) : (int)wcslen(seg);
        WCHAR cur[64];
        if (len >= 64) len = 63;
        wcsncpy(cur, seg, len);
        cur[len] = 0;

        /* Tencent Files\<uin>\... */
        if (!wcscmp(prev, L"Tencent Files") && is_digits(cur, 5, 11)) {
            wcscpy(out, cur); return 1;
        }
        /* qqnt_<uin> / qq-browser-<uin> / gamecenterpub-<uin> */
        for (int k = 0; prefixes[k]; k++) {
            int pl = (int)wcslen(prefixes[k]);
            if (!wcsncmp(cur, prefixes[k], pl) && is_digits(cur + pl, 5, 11)) {
                wcscpy(out, cur + pl); return 1;
            }
        }
        wcscpy(prev, cur);
        if (!slash) break;
        seg = slash + 1;
    }
    return 0;
}

static void vote(DWORD pid, const WCHAR *uin)
{
    for (int i = 0; i < g_mapN; i++) {
        if (g_map[i].pid == pid && !wcscmp(g_map[i].uin, uin)) {
            g_map[i].votes++;
            return;
        }
    }
    if (g_mapN < MAX_PID_UIN) {
        g_map[g_mapN].pid = pid;
        wcscpy(g_map[g_mapN].uin, uin);
        g_map[g_mapN].votes = 1;
        g_mapN++;
    }
}

int main(void)
{
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) { fprintf(stderr, "ntdll not found\n"); return 1; }
    pNtQuerySystemInformation = (pfn_NtQuerySystemInformation)GetProcAddress(ntdll, "NtQuerySystemInformation");
    pNtQueryObject = (pfn_NtQueryObject)GetProcAddress(ntdll, "NtQueryObject");
    if (!pNtQuerySystemInformation || !pNtQueryObject) {
        fprintf(stderr, "resolve ntdll symbols failed\n"); return 1;
    }

    DWORD pids[256];
    int pidCount = enum_qq_pids(pids, 256);

    ULONG bufSize = 0x40000;
    SYS_HANDLE_INFO *info = NULL;
    NTSTATUS st;
    for (int attempt = 0; attempt < 5; attempt++) {
        info = (SYS_HANDLE_INFO *)realloc(info, bufSize);
        if (!info) { fprintf(stderr, "alloc failed\n"); return 1; }
        ULONG retLen = 0;
        st = pNtQuerySystemInformation(SystemExtendedHandleInformation, info, bufSize, &retLen);
        if (st == 0) break;
        if (st == STATUS_INFO_LENGTH_MISMATCH) {
            bufSize = retLen ? retLen : bufSize * 2;
            continue;
        }
        fprintf(stderr, "NtQuerySystemInformation failed st=0x%lx\n", (unsigned long)st);
        free(info); return 1;
    }
    if (st != 0) { fprintf(stderr, "handle table too large\n"); free(info); return 1; }

    ULONG_PTR total = info->NumberOfHandles;

    for (ULONG_PTR i = 0; i < total; i++) {
        SHANDLE_ENTRY *e = &info->Handles[i];
        DWORD pid = (DWORD)e->UniqueProcessId;
        if (!pid_in(pids, pidCount, pid)) continue;

        HANDLE hProc = OpenProcess(PROCESS_DUP_HANDLE, FALSE, pid);
        if (!hProc) continue;

        HANDLE hDup = NULL;
        if (!DuplicateHandle(hProc, (HANDLE)(ULONG_PTR)e->HandleValue,
                             GetCurrentProcess(), &hDup, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
            CloseHandle(hProc); continue;
        }

        ULONG nameLen = 0x1000;
        OBJ_NAME_INFO *nameInfo = (OBJ_NAME_INFO *)malloc(nameLen);
        if (nameInfo) {
            ULONG retLen = 0;
            NTSTATUS ost = pNtQueryObject(hDup, ObjectNameInformation, nameInfo, nameLen, &retLen);
            if (ost == 0 && nameInfo->Name.Buffer && nameInfo->Name.Length > 0) {
                WCHAR uin[16] = {0};
                if (extract_uin(nameInfo->Name.Buffer, uin)) vote(pid, uin);
            }
            free(nameInfo);
        }
        CloseHandle(hDup);
        CloseHandle(hProc);
    }

    /* 每个 pid 只保留票数最高的 uin，输出纯 JSON */
    printf("[");
    int first = 1;
    for (int i = 0; i < g_mapN; i++) {
        int best = i;
        for (int j = i + 1; j < g_mapN; j++) {
            if (g_map[j].pid == g_map[i].pid && g_map[j].votes > g_map[best].votes) best = j;
        }
        if (best != i) continue; /* 非该 pid 的最高票槽，跳过 */
        printf("%s{\"pid\":%lu,\"uin\":\"%ls\"}", first ? "" : ",", g_map[i].pid, g_map[i].uin);
        first = 0;
    }
    printf("]\n");

    free(info);
    return 0;
}

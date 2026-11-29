// QQNT 前置注入启动器（A 路线可行性探针）
// 流程：CreateProcess(QQ.exe, CREATE_SUSPENDED) -> 挂起态远程线程 LoadLibraryW 注入 Hook DLL -> ResumeThread 放行
// 编译：csc /nologo /platform:x64 /codepage:65001 /out:BootInjector.exe BootInjector.cs
// 用法：BootInjector.exe <QQ.exe 路径> [isolateprobe.dll 路径]
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace QqBoot
{
    internal static class Native
    {
        public const uint PROCESS_CREATE_THREAD = 0x0002;
        public const uint VM_OPERATION          = 0x0008;
        public const uint VM_WRITE              = 0x0020;
        public const uint VM_READ               = 0x0010;
        public const uint MEM_COMMIT            = 0x1000;
        public const uint MEM_RESERVE           = 0x2000;
        public const uint PAGE_READWRITE        = 0x04;
        public const uint CREATE_SUSPENDED      = 0x00000004;
        public const uint INFINITE              = 0xFFFFFFFF;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessW(string appName, string cmdLine, IntPtr procAttr,
            IntPtr threadAttr, bool inheritHandles, uint creationFlags, IntPtr env, string curDir,
            ref STARTUPINFO si, out PROCESS_INFORMATION pi);

        [DllImport("kernel32.dll")]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr VirtualAllocEx(IntPtr h, IntPtr addr, uint size, uint type, uint protect);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, uint size, out uint written);
        [DllImport("kernel32.dll")]
        public static extern IntPtr GetModuleHandle(string name);
        [DllImport("kernel32.dll")]
        public static extern IntPtr GetProcAddress(IntPtr mod, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateRemoteThread(IntPtr h, IntPtr sa, uint stack, IntPtr start,
            IntPtr param, uint flags, out uint tid);
        [DllImport("kernel32.dll")]
        public static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll")]
        public static extern bool GetExitCodeThread(IntPtr h, out uint code);
        [DllImport("kernel32.dll")]
        public static extern bool CloseHandle(IntPtr h);
    }

    internal static class Program
    {
        // 后端 stdio:'ignore' detached 拉起时无有效控制台句柄，Console 编码/写入可能抛 IOException，统一容错，防启动器在注入前崩溃。
        private static void SafeWriteLine(string text)
        {
            try { Console.WriteLine(text); } catch { /* 无控制台句柄：静默 */ }
        }

        private static void SafeBlank()
        {
            try { Console.WriteLine(); } catch { /* 无控制台句柄：静默 */ }
        }

        private static bool Inject(int pid, string dllPath)
        {
            if (!File.Exists(dllPath))
            {
                SafeWriteLine("[X] Hook DLL 不存在：" + dllPath);
                return false;
            }
            byte[] pathBytes = Encoding.Unicode.GetBytes(dllPath);
            uint written, tid, code;

            IntPtr h = Native.OpenProcess(
                Native.PROCESS_CREATE_THREAD | Native.VM_OPERATION | Native.VM_WRITE | Native.VM_READ,
                false, pid);
            if (h == IntPtr.Zero)
            {
                SafeWriteLine("[X] OpenProcess 失败，ERR=" + Marshal.GetLastWin32Error() + "（建议管理员身份运行）");
                return false;
            }
            try
            {
                IntPtr mem = Native.VirtualAllocEx(h, IntPtr.Zero, (uint)pathBytes.Length,
                    Native.MEM_COMMIT | Native.MEM_RESERVE, Native.PAGE_READWRITE);
                if (mem == IntPtr.Zero)
                {
                    SafeWriteLine("[X] VirtualAllocEx 失败 ERR=" + Marshal.GetLastWin32Error());
                    return false;
                }
                if (!Native.WriteProcessMemory(h, mem, pathBytes, (uint)pathBytes.Length, out written))
                {
                    SafeWriteLine("[X] WriteProcessMemory 失败 ERR=" + Marshal.GetLastWin32Error());
                    return false;
                }

                IntPtr loadLib = Native.GetProcAddress(Native.GetModuleHandle("kernel32.dll"), "LoadLibraryW");
                IntPtr thread = Native.CreateRemoteThread(h, IntPtr.Zero, 0, loadLib, mem, 0, out tid);
                if (thread == IntPtr.Zero)
                {
                    SafeWriteLine("[X] CreateRemoteThread 失败 ERR=" + Marshal.GetLastWin32Error());
                    return false;
                }
                Native.WaitForSingleObject(thread, Native.INFINITE);
                Native.GetExitCodeThread(thread, out code);
                Native.CloseHandle(thread);
                SafeWriteLine("[√] 挂起态注入线程已执行 (tid=" + tid + ", threadExit=" + code + ")");
                return true;
            }
            finally
            {
                Native.CloseHandle(h);
            }
        }

        private static void Main(string[] args)
        {
            try { Console.OutputEncoding = Encoding.UTF8; } catch { /* 无控制台句柄：跳过 */ }

            string qqExe = args != null && args.Length >= 1 ? args[0] : @"C:\Program Files\Tencent\QQNT\QQ.exe";
            string dllPath = args != null && args.Length >= 2
                ? args[1]
                : Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "isolateprobe.dll");

            SafeWriteLine("=== A 路线前置注入探针 ===");
            SafeWriteLine("QQ.exe : " + qqExe);
            SafeWriteLine("DLL    : " + dllPath);

            if (!File.Exists(qqExe)) { SafeWriteLine("[X] QQ.exe 不存在"); return; }

            var si = new Native.STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));
            Native.PROCESS_INFORMATION pi;

            bool ok = Native.CreateProcessW(
                qqExe, null, IntPtr.Zero, IntPtr.Zero, false,
                Native.CREATE_SUSPENDED, IntPtr.Zero, Path.GetDirectoryName(qqExe),
                ref si, out pi);

            if (!ok)
            {
                SafeWriteLine("[X] CreateProcess 失败 ERR=" + Marshal.GetLastWin32Error());
                return;
            }

            SafeWriteLine("[√] 进程已挂起创建 pid=" + pi.dwProcessId + " tid=" + pi.dwThreadId);

            bool injected = Inject(pi.dwProcessId, dllPath);

            uint resumePrev = Native.ResumeThread(pi.hThread);
            SafeWriteLine("[√] ResumeThread 完成，挂起计数原值=" + resumePrev + "，进程继续运行");

            Native.CloseHandle(pi.hThread);
            Native.CloseHandle(pi.hProcess);

            // 探针观察窗口：轮询进程存活，并提示查看日志
            SafeBlank();
            SafeWriteLine("--- 观察窗口 20s（进程存活状态）---");
            for (int i = 0; i < 20; i++)
            {
                try
                {
                    var p = Process.GetProcessById(pi.dwProcessId);
                    SafeWriteLine("  [" + (i + 1) + "s] pid=" + p.Id + " 存活, 标题=" + (p.MainWindowTitle ?? ""));
                }
                catch
                {
                    SafeWriteLine("  [" + (i + 1) + "s] 进程已退出 pid=" + pi.dwProcessId);
                    break;
                }
                System.Threading.Thread.Sleep(1000);
            }

            SafeBlank();
            SafeWriteLine("日志：%APPDATA%\\QQOneBot\\isolate-probe.log / probe.log；桥端口见 C:\\tmp\\qqonebot\\");
        }
    }
}

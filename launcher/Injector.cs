// QQNT 附加注入启动器（控制台）
// 流程：枚举已运行的 QQ 主进程 -> 列出序号 -> 用户选择 -> 远程线程 LoadLibraryW 注入 Hook DLL
// 编译：csc /codepage:65001 /r:System.Management.dll /out:Injector.exe Injector.cs
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Management;

namespace QqInject
{
    // ---- Win32 ----
    internal static class Native
    {
        public const uint PROCESS_CREATE_THREAD = 0x0002;
        public const uint VM_OPERATION          = 0x0008;
        public const uint VM_WRITE              = 0x0020;
        public const uint VM_READ               = 0x0010;
        public const uint MEM_COMMIT            = 0x1000;
        public const uint MEM_RESERVE           = 0x2000;
        public const uint PAGE_READWRITE        = 0x04;
        public const uint INFINITE              = 0xFFFFFFFF;

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr VirtualAllocEx(IntPtr h, IntPtr addr, uint size, uint type, uint protect);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, uint size, out uint written);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetModuleHandle(string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetProcAddress(IntPtr mod, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateRemoteThread(IntPtr h, IntPtr sa, uint stack, IntPtr start, IntPtr param, uint flags, out uint tid);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeThread(IntPtr h, out uint code);
        [DllImport("kernel32.dll")]
        public static extern bool CloseHandle(IntPtr h);
    }

    internal class QqTarget
    {
        public int Pid;
        public string CmdLine;
        public string WindowTitle;
        public string UserDataDir;
        public DateTime? CreationTime;
        public string AccountUin;
    }

    internal static class Program
    {
        private static string DllOverride;

        private static string DllPath
        {
            get
            {
                if (!string.IsNullOrEmpty(DllOverride)) return DllOverride;
                return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "isolateprobe.dll");
            }
        }

        // 无控制台句柄（后端 detached/ignore 拉起）时控制台写入可能抛 IOException，统一容错。
        private static void SafeWriteLine(string text)
        {
            try { Console.WriteLine(text); } catch { /* 静默 */ }
        }

        private static void SafeBlank()
        {
            try { Console.WriteLine(); } catch { /* 静默 */ }
        }

        private static List<QqTarget> EnumerateTargets()
        {
            var list = new List<QqTarget>();
            var searcher = new ManagementObjectSearcher(
                "SELECT ProcessId, CommandLine, CreationDate FROM Win32_Process WHERE Name='QQ.exe'");
            foreach (ManagementObject mo in searcher.Get())
            {
                int pid = Convert.ToInt32(mo["ProcessId"]);
                string cmd = mo["CommandLine"] as string ?? "";
                // 主进程：命令行不带 --type=（gpu-process / utility / renderer 都带）
                if (cmd.IndexOf("--type=", StringComparison.OrdinalIgnoreCase) >= 0) continue;

                DateTime? ct = null;
                object cd = mo["CreationDate"];
                if (cd != null)
                {
                    try { ct = ManagementDateTimeConverter.ToDateTime((string)cd); } catch { }
                }

                string udd = ExtractArg(cmd, "--user-data-dir=");
                string title = "";
                try { title = Process.GetProcessById(pid).MainWindowTitle; } catch { }
                list.Add(new QqTarget { Pid = pid, CmdLine = cmd, WindowTitle = title, UserDataDir = udd, CreationTime = ct });
            }
            return list;
        }

        private static string ExtractArg(string cmd, string key)
        {
            int i = cmd.IndexOf(key, StringComparison.OrdinalIgnoreCase);
            if (i < 0) return "";
            int start = i + key.Length;
            int end = cmd.IndexOf(' ', start);
            string v = end < 0 ? cmd.Substring(start) : cmd.Substring(start, end - start);
            return v.Trim('"');
        }

        private static string CandidateAccounts()
        {
            try
            {
                string part = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "QQ", "Partitions");
                if (!Directory.Exists(part)) return "";
                var ids = new List<string>();
                foreach (var d in Directory.GetDirectories(part, "qqnt_*"))
                {
                    string n = Path.GetFileName(d);
                    int us = n.IndexOf('_');
                    if (us < 0) continue;
                    string id = n.Substring(us + 1);
                    long v;
                    // 排除 9210/9211 这类端口分区，只保留 5 位以上纯数字账号标识
                    if (id.Length >= 5 && long.TryParse(id, out v)) ids.Add(id);
                }
                if (ids.Count == 0) return "";
                return "account-ids: " + string.Join(", ", ids);
            }
            catch { return ""; }
        }

        // 按进程启动时间匹配 qqnt_<uin> 分区目录的最近修改时间，返回最可能的账号 uin；匹配不上返回 null。
        private static string BestAccount(DateTime? ct)
        {
            try
            {
                if (ct == null) return null;
                string part = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "QQ", "Partitions");
                if (!Directory.Exists(part)) return null;
                string best = null;
                long bestDiff = long.MaxValue;
                foreach (var d in Directory.GetDirectories(part, "qqnt_*"))
                {
                    string n = Path.GetFileName(d);
                    int us = n.IndexOf('_');
                    if (us < 0) continue;
                    string id = n.Substring(us + 1);
                    long v;
                    if (id.Length < 5 || !long.TryParse(id, out v)) continue; // 排除 9210/9211 端口分区
                    long diff = (long)Math.Abs((new DirectoryInfo(d).LastWriteTime - ct.Value).TotalSeconds);
                    if (diff < bestDiff) { bestDiff = diff; best = id; }
                }
                return bestDiff <= 300 ? best : null;
            }
            catch { return null; }
        }

        private static bool Inject(int pid)
        {
            if (!File.Exists(DllPath))
            {
                Console.WriteLine("[X] Hook DLL 不存在：" + DllPath);
                return false;
            }
            byte[] pathBytes = Encoding.Unicode.GetBytes(DllPath); // LoadLibraryW 接收宽字符
            uint written, tid, code;

            IntPtr h = Native.OpenProcess(
                Native.PROCESS_CREATE_THREAD | Native.VM_OPERATION | Native.VM_WRITE | Native.VM_READ,
                false, pid);
            if (h == IntPtr.Zero)
            {
                Console.WriteLine("[X] OpenProcess 失败，ERR=" + Marshal.GetLastWin32Error() + "（建议以管理员身份运行）");
                return false;
            }
            try
            {
                IntPtr mem = Native.VirtualAllocEx(h, IntPtr.Zero, (uint)pathBytes.Length,
                    Native.MEM_COMMIT | Native.MEM_RESERVE, Native.PAGE_READWRITE);
                if (mem == IntPtr.Zero) { Console.WriteLine("[X] VirtualAllocEx 失败 ERR=" + Marshal.GetLastWin32Error()); return false; }

                if (!Native.WriteProcessMemory(h, mem, pathBytes, (uint)pathBytes.Length, out written))
                {
                    Console.WriteLine("[X] WriteProcessMemory 失败 ERR=" + Marshal.GetLastWin32Error()); return false;
                }

                IntPtr loadLib = Native.GetProcAddress(Native.GetModuleHandle("kernel32.dll"), "LoadLibraryW");
                IntPtr thread = Native.CreateRemoteThread(h, IntPtr.Zero, 0, loadLib, mem, 0, out tid);
                if (thread == IntPtr.Zero)
                {
                    Console.WriteLine("[X] CreateRemoteThread 失败 ERR=" + Marshal.GetLastWin32Error()); return false;
                }
                Native.WaitForSingleObject(thread, Native.INFINITE);
                Native.GetExitCodeThread(thread, out code);
                Native.CloseHandle(thread);

                Console.WriteLine("[√] 注入线程已执行 (tid=" + tid + ", threadExit=" + code + ")");
                Console.WriteLine("    请查看探针日志确认 DLL 在目标进程内运行：%APPDATA%\\QQOneBot\\probe.log");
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
            // 命令行直注模式：Injector.exe <pid> <dllPath>
            if (args != null && args.Length >= 2)
            {
                DllOverride = args[1];
                int pid = Convert.ToInt32(args[0]);
                Console.WriteLine("=== QQNT 附加注入（直注模式） PID=" + pid + " DLL=" + DllPath);
                Inject(pid);
                return;
            }

            Console.WriteLine("=== QQNT 附加注入启动器 ===");
            Console.WriteLine("Hook DLL: " + DllPath);
            Console.WriteLine();

            while (true)
            {
                List<QqTarget> targets;
                try { targets = EnumerateTargets(); }
                catch (Exception ex)
                {
                    Console.WriteLine("[X] 枚举进程异常: " + ex.GetType().Name + " - " + ex.Message);
                    targets = new List<QqTarget>();
                }
                if (targets.Count == 0)
                {
                    Console.WriteLine("[!] 未发现运行中的 QQ 主进程。请先启动并登录 QQ，再按回车刷新；输入 q 退出。");
                    string k = Console.ReadLine();
                    if (k != null && k.Trim().Equals("q", StringComparison.OrdinalIgnoreCase)) return;
                    continue;
                }

                Console.WriteLine("当前 QQ 主进程：");
                for (int i = 0; i < targets.Count; i++)
                {
                    var t = targets[i];
                    string udd = string.IsNullOrEmpty(t.UserDataDir) ? "-" : t.UserDataDir;
                    string title = string.IsNullOrEmpty(t.WindowTitle) ? "-" : t.WindowTitle;
                    t.AccountUin = BestAccount(t.CreationTime);
                    Console.WriteLine("  [" + (i + 1) + "] PID=" + t.Pid + "  账号=" + (t.AccountUin ?? "未知") + "  标题=" + title);
                    Console.WriteLine("      user-data-dir: " + udd);
                }
                string acc = CandidateAccounts();
                if (acc != "") Console.WriteLine("  本机历史 " + acc);
                Console.WriteLine();
                Console.Write("输入序号或 QQ 号选择要注入的 QQ（r 刷新，q 退出）> ");
                string input = Console.ReadLine();
                if (input == null) return;
                input = input.Trim();
                if (input.Equals("q", StringComparison.OrdinalIgnoreCase)) return;
                if (input.Equals("r", StringComparison.OrdinalIgnoreCase)) continue;

                QqTarget target = null;
                int sel;
                if (int.TryParse(input, out sel) && sel >= 1 && sel <= targets.Count)
                {
                    target = targets[sel - 1];
                }
                else
                {
                    foreach (var t in targets)
                    {
                        if (!string.IsNullOrEmpty(t.AccountUin) && t.AccountUin == input) { target = t; break; }
                    }
                }
                if (target == null)
                {
                    Console.WriteLine("[X] 无效序号或 QQ 号"); continue;
                }
                Console.WriteLine();
                Console.WriteLine("-> 准备注入 PID=" + target.Pid);
                Inject(target.Pid);
                Console.WriteLine();
            }
        }
    }
}

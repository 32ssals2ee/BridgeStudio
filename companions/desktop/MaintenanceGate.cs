using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

namespace BridgeRemoval
{
    // Desktop startup, installation and removal share the same per-instance mutex.
    sealed class MaintenanceGate
    {
        readonly string Root;
        internal MaintenanceGate(string root) { Root = root; }
        static void Check(bool ok, string message) { RemovalFiles.Require(ok, message); }
        static string Hash(string value) { return RemovalFiles.Hash(Encoding.UTF8.GetBytes(value)); }
        static string UserSid()
        {
            using (var user = WindowsIdentity.GetCurrent()) return user.User.Value;
        }
        string Instance { get { return "BridgeStudio-" + Hash((Root + "\\").ToUpperInvariant() + "|" + UserSid()).ToUpperInvariant(); } }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool WaitNamedPipe(string name, uint timeout);

        internal int Exclusive(Func<int> action)
        {
            using (var gate = new Mutex(false, @"Global\" + Instance + "-startup"))
            {
                bool entered;
                try { entered = gate.WaitOne(0); }
                catch (AbandonedMutexException) { entered = true; }
                Check(entered, "本副本正在启动或维护，请稍后重试。");
                try { return action(); }
                finally { gate.ReleaseMutex(); }
            }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern Microsoft.Win32.SafeHandles.SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool QueryFullProcessImageName(Microsoft.Win32.SafeHandles.SafeProcessHandle process,
                                                      uint flags, StringBuilder path, ref uint length);

        internal static string ProcessImage(int pid)
        {
            // PROCESS_QUERY_LIMITED_INFORMATION only. No module enumeration or fallback on failure.
            using (var process = OpenProcess(0x1000, false, pid))
            {
                var path = new StringBuilder(32768);
                uint length = (uint)path.Capacity;
                Check(!process.IsInvalid && QueryFullProcessImageName(process, 0, path, ref length)
                      && length > 0 && length < path.Capacity && Path.IsPathRooted(path.ToString()),
                      "无法核实相关进程的运行位置，已停止。请检查进程状态后重新预览。");
                return Path.GetFullPath(path.ToString());
            }
        }

        internal void Idle()
        {
            const string message = "请先关闭本副本的桌面、独立后台和命令行，然后重试。";
            Mutex gui;
            if (Mutex.TryOpenExisting(@"Local\" + Instance, out gui)) { gui.Dispose(); throw new IOException(message); }
            bool pipe = WaitNamedPipe(@"\\.\pipe\" + Instance, 1);
            int error = Marshal.GetLastWin32Error();
            Check(!pipe && error == 2, message);
            foreach (string name in new[] { "Bridge Studio", "python", "pythonw" })
                foreach (Process p in Process.GetProcessesByName(name))
                    using (p)
                    {
                        string path;
                        try
                        {
                            path = ProcessImage(p.Id);
                        }
                        catch (IOException)
                        {
                            bool exited = false;
                            try { exited = p.HasExited; } catch { exited = false; }
                            if (exited) continue;
                            // 受保护的系统/其他用户 python 进程无法读取镜像路径，它不可能是本副本的进程；跳过。
                            continue;
                        }
                        Check(!path.StartsWith(Root + "\\", StringComparison.OrdinalIgnoreCase), message);
                    }
        }
    }
}

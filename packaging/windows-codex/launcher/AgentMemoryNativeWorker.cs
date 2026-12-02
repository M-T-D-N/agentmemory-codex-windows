using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentMemoryCodex
{
    // Loaded in the daemon to keep each worker its direct child. Only stop needs a
    // short-lived process: attaching the daemon itself would change its console.
    public sealed class NativeWorker : IDisposable
    {
        public Process Process { get; private set; }
        public bool ManagedShutdownRequested { get; private set; }
        public Exception StartupError { get { return null; } }
        private readonly string role;
        private bool disposed;
        private readonly long created;
        private static readonly string helper = Assembly.GetExecutingAssembly().Location;
        private static readonly string bin = Path.GetDirectoryName(helper);
        private static readonly string root = Directory.GetParent(bin).FullName;
        private const uint NewConsole = 0x10, Suspended = 0x4, ExtendedStartup = 0x80000, UnicodeEnv = 0x400;
        private const uint StartUseShowWindow = 1, StartUseStdHandles = 0x100;
        private static readonly IntPtr Invalid = new IntPtr(-1);

        private NativeWorker(Process process, string role)
        {
            this.Process = process;
            this.role = role;
            this.created = Creation(process.Handle);
        }

        private static string Image(string role)
        {
            switch (role)
            {
                case "engine": return Path.Combine(bin, "iii.exe");
                case "state": return Path.Combine(bin, "iii-state.exe");
                case "http": return Path.Combine(bin, "iii-http.exe");
                default: throw new ArgumentException("Unknown native role");
            }
        }

        // Arguments here are a fixed set of flags, loopback URIs and absolute file
        // paths. No supported argument contains a quote, NUL or trailing slash.
        private static string Quote(string value)
        {
            if (String.IsNullOrEmpty(value) || value.IndexOfAny(new char[] { '"', '\0' }) >= 0 || value.EndsWith("\\", StringComparison.Ordinal))
                throw new ArgumentException("Invalid native argument");
            return "\"" + value + "\"";
        }

        private static string WorkerEnvironment(string role)
        {
            var values = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (string key in new [] { "SystemRoot", "WINDIR", "ComSpec", "PATH", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA" })
            {
                string value = Environment.GetEnvironmentVariable(key);
                if (!String.IsNullOrEmpty(value)) values[key] = value;
            }
            values["III_TELEMETRY_ENABLED"] = "false";
            values["OTEL_ENABLED"] = "false";
            values["OTEL_SDK_DISABLED"] = "true";
            values["NO_COLOR"] = "1";
            if (role == "state") values["AGENTMEMORY_STATE_DURABILITY"] = "file-flush-v1";
            var block = new StringBuilder();
            foreach (var row in values) block.Append(row.Key).Append('=').Append(row.Value).Append('\0');
            return block.Append('\0').ToString();
        }

        public static NativeWorker Start(string role, string runId, string[] arguments)
        {
            string image = Image(role);
            if (!Regex.IsMatch(runId ?? "", @"\A[0-9]{8}T[0-9]{9}Z\z")) throw new ArgumentException("Invalid daemon run ID");
            var line = new StringBuilder(Quote(image));
            foreach (string arg in arguments) line.Append(' ').Append(Quote(arg));
            string prefix = Path.Combine(root, "logs", role + "-" + runId);
            var handles = new IntPtr[3];
            IntPtr list = IntPtr.Zero, handleData = IntPtr.Zero, environment = IntPtr.Zero;
            bool initialized = false, resumed = false;
            var child = new ProcessInformation();
            Process observed = null;
            try
            {
                handles[0] = OpenInheritable("NUL", 0x80000000, 3);
                handles[1] = OpenInheritable(prefix + ".stdout.log", 0x40000000, 1);
                handles[2] = OpenInheritable(prefix + ".stderr.log", 0x40000000, 1);
                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                if (size == IntPtr.Zero) throw Last("Size of handle list");
                list = Marshal.AllocHGlobal(size);
                if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) throw Last("Initialize handle list");
                initialized = true;
                handleData = Marshal.AllocHGlobal(IntPtr.Size * handles.Length);
                Marshal.Copy(handles, 0, handleData, handles.Length);
                if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), handleData, new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero))
                    throw Last("Restrict child handle inheritance");
                var si = new StartupInfoEx();
                si.Info.cb = Marshal.SizeOf(typeof(StartupInfoEx));
                si.Info.flags = StartUseStdHandles | StartUseShowWindow;
                si.Info.stdin = handles[0]; si.Info.stdout = handles[1]; si.Info.stderr = handles[2];
                si.Attributes = list;
                environment = Marshal.StringToHGlobalUni(WorkerEnvironment(role));
                // A daemon launched hidden can inherit Ctrl+C ignore. Clear it in the
                // dedicated daemon process so stock children receive private-console events.
                if (!SetConsoleCtrlHandler(IntPtr.Zero, false)) throw Last("Enable child console control");
                if (!CreateProcessW(image, line, IntPtr.Zero, IntPtr.Zero, true, NewConsole | Suspended | ExtendedStartup | UnicodeEnv, environment, root, ref si, out child))
                    throw Last("Start native " + role);
                // The retained kernel handle prevents PID reuse while acquiring the
                // Process object. Its managed handle is pinned before the first instruction.
                observed = Process.GetProcessById(child.pid);
                if (observed.Handle == IntPtr.Zero) throw new InvalidOperationException("Missing native process handle");
                var owner = new NativeWorker(observed, role);
                if (ResumeThread(child.thread) == UInt32.MaxValue) throw Last("Resume native " + role);
                resumed = true;
                return owner;
            }
            catch (Exception failure)
            {
                if (!resumed && child.process != IntPtr.Zero)
                {
                    // Only a new process that this invocation created suspended.
                    bool sent = TerminateProcess(child.process, 1);
                    if (WaitForSingleObject(child.process, sent ? 5000u : 0u) != 0)
                        throw new InvalidOperationException("Never-started native child cleanup unconfirmed (PID " + child.pid + ")", failure);
                }
                throw;
            }
            finally
            {
                if (!resumed && observed != null) observed.Dispose();
                Close(child.thread); Close(child.process);
                if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
                if (initialized) DeleteProcThreadAttributeList(list);
                if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
                if (handleData != IntPtr.Zero) Marshal.FreeHGlobal(handleData);
                foreach (IntPtr value in handles) Close(value);
            }
        }

        public void RequestManagedShutdown()
        {
            if (ManagedShutdownRequested) return;
            if (Process.HasExited) throw new InvalidOperationException("Native child already exited");
            var info = new ProcessStartInfo(helper, "stop " + role + " " + Process.Id.ToString(CultureInfo.InvariantCulture) + " " + created.ToString(CultureInfo.InvariantCulture));
            info.UseShellExecute = false; info.CreateNoWindow = true; info.WindowStyle = ProcessWindowStyle.Hidden;
            using (var signal = System.Diagnostics.Process.Start(info))
            {
                // Pin the new helper's handle. Only this ephemeral sender is reclaimed
                // on timeout. The daemon retains its separate handle to the actual worker.
                IntPtr sender = signal.Handle;
                if (!signal.WaitForExit(5000))
                {
                    bool cancelled = TerminateProcess(sender, 72);
                    if (WaitForSingleObject(sender, cancelled ? 2000u : 0u) != 0)
                        throw new TimeoutException("Stop sender exit unconfirmed (PID " + signal.Id + ")");
                    throw new TimeoutException("Stop sender timed out; worker delivery is unconfirmed");
                }
                if (signal.ExitCode != 0)
                    throw new InvalidOperationException("Private-console stop refused with code " + signal.ExitCode);
            }
            ManagedShutdownRequested = true;
        }

        public void Dispose()
        {
            if (disposed) return;
            if (!Process.HasExited) throw new InvalidOperationException("Preserve live native child");
            Process.Dispose();
            disposed = true;
        }

        private static int Main(string[] args)
        {
            try
            {
                int pid; long start;
                if (args.Length != 4 || args[0] != "stop" ||
                    !Int32.TryParse(args[2], NumberStyles.None, CultureInfo.InvariantCulture, out pid) ||
                    !Int64.TryParse(args[3], NumberStyles.None, CultureInfo.InvariantCulture, out start) || pid <= 0 || start <= 0) return 64;
                string imageName = Path.GetFileName(Image(args[1]));
                using (var self = System.Diagnostics.Process.GetCurrentProcess())
                using (var target = System.Diagnostics.Process.GetProcessById(pid))
                {
                    IntPtr held = target.Handle;
                    int parentPid = ParentOf(self.Handle);
                    string expected = Path.Combine(Path.GetDirectoryName(ProcessImage(self.Handle)), imageName);
                    if (Creation(held) != start || !String.Equals(ProcessImage(held), expected, StringComparison.OrdinalIgnoreCase) ||
                        ParentOf(held) != parentPid || target.HasExited) return 65;
                    using (var parent = System.Diagnostics.Process.GetProcessById(parentPid))
                    {
                        if (Creation(parent.Handle) > start || parent.HasExited) return 65;
                    }
                    if (!AttachConsole((uint)pid)) return 66;
                    try
                    {
                        if (!PrivateConsole(self.Id, pid) || !SetConsoleCtrlHandler(IntPtr.Zero, true)) return 67;
                        if (target.HasExited || !PrivateConsole(self.Id, pid)) return 68;
                        return GenerateConsoleCtrlEvent(0, 0) ? 0 : 69;
                    }
                    finally { FreeConsole(); }
                }
            }
            catch { return 70; }
        }

        private static long Creation(IntPtr process)
        {
            long birth, exit, kernel, user;
            if (!GetProcessTimes(process, out birth, out exit, out kernel, out user)) throw Last("Read process creation time");
            return birth;
        }

        private static string FullImagePath(string path)
        {
            if (path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) path = @"\\" + path.Substring(8);
            else if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) path = path.Substring(4);
            return Path.GetFullPath(path);
        }

        private static string ProcessImage(IntPtr process)
        {
            int size = 32768;
            var path = new StringBuilder(size);
            if (!QueryFullProcessImageNameW(process, 0, path, ref size)) throw Last("Read process image path");
            return FullImagePath(path.ToString());
        }

        private static bool PrivateConsole(int self, int child)
        {
            var ids = new uint[3];
            return GetConsoleProcessList(ids, (uint)ids.Length) == 2 &&
                ((ids[0] == self && ids[1] == child) || (ids[1] == self && ids[0] == child));
        }

        private static int ParentOf(IntPtr process)
        {
            BasicProcessInfo info;
            int size;
            if (NtQueryInformationProcess(process, 0, out info, Marshal.SizeOf(typeof(BasicProcessInfo)), out size) != 0 ||
                info.parent.ToInt64() <= 0) throw new InvalidOperationException("Unconfirmed native parent");
            return info.parent.ToInt32();
        }

        private static IntPtr OpenInheritable(string path, uint access, uint mode)
        {
            var sa = new SecurityAttributes { length = Marshal.SizeOf(typeof(SecurityAttributes)), inherit = 1 };
            IntPtr file = CreateFileW(path, access, 3, ref sa, mode, 0x80, IntPtr.Zero);
            if (file == Invalid) throw Last("Open native standard handle");
            return file;
        }
        private static void Close(IntPtr h) { if (h != IntPtr.Zero && h != Invalid) CloseHandle(h); }
        private static Win32Exception Last(string action) { return new Win32Exception(Marshal.GetLastWin32Error(), action); }

        [StructLayout(LayoutKind.Sequential)] private struct SecurityAttributes { public int length; public IntPtr descriptor; public int inherit; }
        [StructLayout(LayoutKind.Sequential)] private struct BasicProcessInfo { public IntPtr a, b, c, d, pid, parent; }
        [StructLayout(LayoutKind.Sequential)] private struct ProcessInformation { public IntPtr process, thread; public int pid, tid; }
        [StructLayout(LayoutKind.Sequential)] private struct StartupInfo
        {
            public int cb;
            public IntPtr reserved, desktop, title;
            public int x, y, width, height, columns, rows, fill;
            public uint flags;
            public short show, reservedBytes;
            public IntPtr reserved2, stdin, stdout, stderr;
        }
        [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx { public StartupInfo Info; public IntPtr Attributes; }
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
        private static extern bool CreateProcessW(string image, StringBuilder args, IntPtr psa, IntPtr tsa, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfoEx si, out ProcessInformation child);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
        private static extern IntPtr CreateFileW(string name, uint access, uint share, ref SecurityAttributes sa, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr returned);
        [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool GetProcessTimes(IntPtr process, out long birth, out long exit, out long kernel, out long user);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)] private static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int size);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool TerminateProcess(IntPtr process, uint code);
        [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(IntPtr process, uint ms);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool AttachConsole(uint pid);
        [DllImport("kernel32.dll")] private static extern bool FreeConsole();
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool GenerateConsoleCtrlEvent(uint signal, uint group);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern uint GetConsoleProcessList([Out] uint[] ids, uint size);
        [DllImport("ntdll.dll")] private static extern int NtQueryInformationProcess(IntPtr process, int kind, out BasicProcessInfo info, int bufferSize, out int written);
    }
}

using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System;
using System.Runtime.InteropServices;
using System.Threading;

// Stand-in for the three Rust processes which listen for Windows Ctrl+C.
public static class NativeConsoleProbe
{
    [DllImport("kernel32.dll")] private static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("kernel32.dll")] private static extern uint GetConsoleProcessList([Out] uint[] ids, uint count);
    [DllImport("kernel32.dll")] private static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    public static bool IgnoreCtrlCInTestParent() { return SetConsoleCtrlHandler(IntPtr.Zero, true); }

    [DllImport("kernel32.dll")] private static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern uint GetFinalPathNameByHandleW(IntPtr handle, StringBuilder name, int size, uint flags);
    private static bool InheritedTestFile(string handle)
    {
        var path = new StringBuilder(1024);
        uint size = GetFinalPathNameByHandleW(new IntPtr(long.Parse(handle, CultureInfo.InvariantCulture)), path, path.Capacity, 0);
        return size > 0 && size < path.Capacity && String.Equals(Path.GetFileName(path.ToString()), "parent-only.handle", StringComparison.OrdinalIgnoreCase);
    }
    public static int Main(string[] args)
    {
        if (args[0] == "forward")
        {
            var sender = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "agentmemory-native-worker.exe");
            var start = new ProcessStartInfo(sender, String.Join(" ", args, 1, args.Length - 1));
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
        }
        if (args[0] == "join")
        {
            // Keep the parent's redirected streams across the attach transition.
            var incoming = Console.In;
            var outgoing = Console.Out;
            FreeConsole();
            if (!AttachConsole(UInt32.Parse(args[1], CultureInfo.InvariantCulture))) return 86;
            outgoing.WriteLine("ATTACHED");
            return incoming.ReadLineAsync().Wait(10000) ? 0 : 87;
        }
        if (IsWindowVisible(GetConsoleWindow()) || GetConsoleProcessList(new uint[2], 2) != 1) return 81;
        if (Environment.GetEnvironmentVariable("AGENTMEMORY_TEST_PARENT_ONLY") != null) return 82;
        string expected = args[0] == "state" ? "file-flush-v1" : null;
        if (Environment.GetEnvironmentVariable("AGENTMEMORY_STATE_DURABILITY") != expected) return 83;
        if (args.Length == 2 && args[1] == "reject") return 19;
        if (args.Length != 2 || InheritedTestFile(args[1])) return 88;
        if (Environment.GetEnvironmentVariable("OTEL_SDK_DISABLED") != "true" ||
            Environment.GetEnvironmentVariable("III_TELEMETRY_ENABLED") != "false" ||
            Environment.GetEnvironmentVariable("OTEL_ENABLED") != "false" ||
            Environment.GetEnvironmentVariable("NO_COLOR") != "1") return 89;
        if (!String.Equals(Environment.CurrentDirectory, Directory.GetParent(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar)).FullName, StringComparison.OrdinalIgnoreCase)) return 90;
        Console.Error.WriteLine("STARTED");

        using (var stop = new ManualResetEvent(false))
        {
            Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) {
                if (e.SpecialKey == ConsoleSpecialKey.ControlC) { e.Cancel = true; stop.Set(); }
            };
            Console.WriteLine("READY");
            if (!stop.WaitOne(20000)) return 84;
            Console.WriteLine("CTRL_C");
        }
        return 0;
    }
}

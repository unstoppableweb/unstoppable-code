<#
Same-user Windows named-pipe client PID-forge probe for
windows-pipe-accept-context.test.ts (CAN-10553, Windows PowerShell 5.1).

Exercises four mechanisms against Canopy's secured named pipe without elevation
or SeDebugPrivilege:
  control         Baseline same-user client (CreateFileW + handshake)
  v1-set-client   FSCTL_PIPE_SET_CLIENT_PROCESS (0x11003C) toward a live decoy PID
  v1-set-attr     FSCTL_PIPE_SET_CONNECTION_ATTRIBUTE (0x110038 'ClientProcessId')
  v2-inherit      Handle inheritance (bInheritHandle=TRUE) opener-vs-writer split
  v2-duplicate    DuplicateHandle (bInheritHandles=FALSE) opener-vs-writer split
  v3-ppid-fresh   PROC_THREAD_ATTRIBUTE_PARENT_PROCESS + fresh CreateFileW
  v3-ppid-inherit PROC_THREAD_ATTRIBUTE_PARENT_PROCESS + inherited handle from decoy
  decoy-open      Helper for v3-ppid-inherit: opens an inheritable handle and holds
  writer          Child writer spawned by v2/v3 modes

Inputs come from environment variables:
  CANOPY_PID_PROBE_MODE           One of the modes above
  CANOPY_PID_PROBE_PATH           \\.\pipe\... target pipe path
  CANOPY_PID_PROBE_DECOY_PID      Live decoy process ID (v1-*, v3-*)
  CANOPY_PID_PROBE_HANDLE         Decimal handle value (v3-ppid-inherit, writer)
  CANOPY_PID_PROBE_HANDLE_FILE    Path carrying duplicated handle (v2-duplicate, writer)
  CANOPY_PID_PROBE_RESULT_FILE    Path for child writer JSON (v2-*, v3-*, writer)
  CANOPY_PID_PROBE_WRITER_SOURCE  handle-env | handle-file | createfile (writer)

Prints structured JSON lines to stdout (one per phase). Exit 0 whenever the
probe ran, even when a vector is refused or succeeds: the Jest test evaluates
probe validity and verdicts. Exit 2 on setup failure with
{"error":"<stage>","code":N}. Never prints credentials, SIDs, or paths.
#>

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$source = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CanopyPipePidForgeProbe
{
    const uint GENERIC_READ = 0x80000000u;
    const uint GENERIC_WRITE = 0x40000000u;
    const uint OPEN_EXISTING = 3u;
    const uint ERROR_PIPE_BUSY = 231u;

    // Undocumented NPFS FSCTLs (FILE_DEVICE_NAMED_PIPE = 0x11, METHOD_BUFFERED = 0, FILE_ANY_ACCESS = 0):
    //   CTL_CODE(0x11, 13, 0, 0) = 0x00110034 -> FSCTL_PIPE_GET_CONNECTION_ATTRIBUTE
    //   CTL_CODE(0x11, 14, 0, 0) = 0x00110038 -> FSCTL_PIPE_SET_CONNECTION_ATTRIBUTE ("ClientProcessId\0" + PID bytes)
    //   CTL_CODE(0x11, 15, 0, 0) = 0x0011003C -> FSCTL_PIPE_SET_CLIENT_PROCESS (FILE_PIPE_CLIENT_PROCESS_BUFFER: { PVOID ClientSession; PVOID ClientProcess; })
    const uint FSCTL_PIPE_GET_CONNECTION_ATTRIBUTE = 0x00110034u;
    const uint FSCTL_PIPE_SET_CONNECTION_ATTRIBUTE = 0x00110038u;
    const uint FSCTL_PIPE_SET_CLIENT_PROCESS = 0x0011003Cu;
    const int STATUS_PENDING = 0x00000103;

    const uint PROCESS_DUP_HANDLE = 0x0040u;
    const uint PROCESS_CREATE_PROCESS = 0x0080u;
    const uint SYNCHRONIZE = 0x00100000u;
    const uint DUPLICATE_SAME_ACCESS = 0x00000002u;

    const uint HANDLE_FLAG_INHERIT = 0x00000001u;
    const int STD_INPUT_HANDLE = -10;
    const int STD_OUTPUT_HANDLE = -11;
    const int STD_ERROR_HANDLE = -12;

    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000u;
    const uint CREATE_NO_WINDOW = 0x08000000u;
    const uint WAIT_OBJECT_0 = 0x00000000u;
    const uint WAIT_TIMEOUT = 0x00000102u;
    const int PROCESS_BASIC_INFORMATION_CLASS = 0;

    static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_PARENT_PROCESS = new IntPtr(0x00020000);

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_STATUS_BLOCK
    {
        public IntPtr Status;
        public IntPtr Information;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_BASIC_INFORMATION
    {
        public IntPtr ExitStatus;
        public IntPtr PebBaseAddress;
        public IntPtr AffinityMask;
        public IntPtr BasePriority;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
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
    struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool WaitNamedPipeW(string lpNamedPipeName, uint nTimeOut);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WriteFile(
        IntPtr hFile,
        byte[] lpBuffer,
        uint nNumberOfBytesToWrite,
        out uint lpNumberOfBytesWritten,
        IntPtr lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool ReadFile(
        IntPtr hFile,
        byte[] lpBuffer,
        uint nNumberOfBytesToRead,
        out uint lpNumberOfBytesRead,
        IntPtr lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll")]
    static extern uint GetCurrentProcessId();

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DuplicateHandle(
        IntPtr hSourceProcessHandle,
        IntPtr hSourceHandle,
        IntPtr hTargetProcessHandle,
        out IntPtr lpTargetHandle,
        uint dwDesiredAccess,
        bool bInheritHandle,
        uint dwOptions);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(
        IntPtr lpAttributeList,
        int dwAttributeCount,
        int dwFlags,
        ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(
        IntPtr lpAttributeList,
        uint dwFlags,
        IntPtr Attribute,
        IntPtr lpValue,
        IntPtr cbSize,
        IntPtr lpPreviousValue,
        IntPtr lpReturnSize);

    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(
        IntPtr hDevice,
        uint dwIoControlCode,
        byte[] lpInBuffer,
        uint nInBufferSize,
        byte[] lpOutBuffer,
        uint nOutBufferSize,
        out uint lpBytesReturned,
        IntPtr lpOverlapped);

    [DllImport("ntdll.dll")]
    static extern int NtFsControlFile(
        IntPtr FileHandle,
        IntPtr Event,
        IntPtr ApcRoutine,
        IntPtr ApcContext,
        out IO_STATUS_BLOCK IoStatusBlock,
        uint FsControlCode,
        IntPtr InputBuffer,
        uint InputBufferLength,
        IntPtr OutputBuffer,
        uint OutputBufferLength);

    [DllImport("ntdll.dll")]
    static extern uint RtlNtStatusToDosError(int Status);

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(
        IntPtr ProcessHandle,
        int ProcessInformationClass,
        out PROCESS_BASIC_INFORMATION ProcessInformation,
        int ProcessInformationLength,
        out int ReturnLength);

    static void Emit(string json)
    {
        Console.Out.WriteLine(json);
        Console.Out.Flush();
    }

    static string ErrorJson(string stage, int code)
    {
        return "{\"error\":\"" + stage + "\",\"code\":" + code + "}";
    }

    static string HexStatus(int ntStatus)
    {
        return "0x" + unchecked((uint)ntStatus).ToString("X8");
    }

    static void SafeClose(ref IntPtr handle)
    {
        if (handle != IntPtr.Zero && handle != INVALID_HANDLE_VALUE)
        {
            CloseHandle(handle);
        }
        handle = INVALID_HANDLE_VALUE;
    }

    static void ClearStdHandleInheritance()
    {
        int[] ids = { STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE };
        for (int i = 0; i < ids.Length; i++)
        {
            IntPtr h = GetStdHandle(ids[i]);
            if (h != IntPtr.Zero && h != INVALID_HANDLE_VALUE)
            {
                SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0u);
            }
        }
    }

    static string ResolvePowerShellPath()
    {
        string root = Environment.GetEnvironmentVariable("SystemRoot");
        if (string.IsNullOrEmpty(root))
        {
            root = Environment.GetEnvironmentVariable("SYSTEMROOT");
        }
        if (string.IsNullOrEmpty(root))
        {
            return null;
        }
        return Path.Combine(root, "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    }

    static IntPtr OpenPipeOnce(string pipePath, bool inheritable, out int win32Error)
    {
        IntPtr saPtr = IntPtr.Zero;
        try
        {
            if (inheritable)
            {
                SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
                sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
                sa.lpSecurityDescriptor = IntPtr.Zero;
                sa.bInheritHandle = true;
                saPtr = Marshal.AllocHGlobal(sa.nLength);
                Marshal.StructureToPtr(sa, saPtr, false);
            }
            IntPtr handle = CreateFileW(
                pipePath,
                GENERIC_READ | GENERIC_WRITE,
                0u,
                saPtr,
                OPEN_EXISTING,
                0u,
                IntPtr.Zero);
            if (handle == INVALID_HANDLE_VALUE || handle == IntPtr.Zero)
            {
                win32Error = Marshal.GetLastWin32Error();
                return INVALID_HANDLE_VALUE;
            }
            win32Error = 0;
            return handle;
        }
        finally
        {
            if (saPtr != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(saPtr);
            }
        }
    }

    static IntPtr OpenPipe(string pipePath, bool inheritable, out int win32Error)
    {
        IntPtr handle = OpenPipeOnce(pipePath, inheritable, out win32Error);
        if (handle == INVALID_HANDLE_VALUE && win32Error == (int)ERROR_PIPE_BUSY)
        {
            WaitNamedPipeW(pipePath, 5000u);
            handle = OpenPipeOnce(pipePath, inheritable, out win32Error);
        }
        return handle;
    }

    static void ExchangeHandshake(
        IntPtr hPipe,
        out int writeError,
        out int bytesWritten,
        out int readError,
        out int bytesRead)
    {
        writeError = 0;
        bytesWritten = 0;
        readError = 0;
        bytesRead = 0;
        byte[] payload = Encoding.ASCII.GetBytes("handshake");
        uint written;
        if (!WriteFile(hPipe, payload, (uint)payload.Length, out written, IntPtr.Zero))
        {
            writeError = Marshal.GetLastWin32Error();
            return;
        }
        bytesWritten = (int)written;

        byte[] ack = new byte[2];
        int total = 0;
        while (total < ack.Length)
        {
            byte[] chunk = new byte[ack.Length - total];
            uint got;
            if (!ReadFile(hPipe, chunk, (uint)chunk.Length, out got, IntPtr.Zero))
            {
                readError = Marshal.GetLastWin32Error();
                break;
            }
            if (got == 0)
            {
                break;
            }
            total += (int)got;
        }
        bytesRead = total;
    }

    static bool QueryParentPid(out uint selfPid, out uint parentPid, out int ntStatus)
    {
        selfPid = GetCurrentProcessId();
        parentPid = 0;
        PROCESS_BASIC_INFORMATION pbi;
        int retLen;
        ntStatus = NtQueryInformationProcess(
            GetCurrentProcess(),
            PROCESS_BASIC_INFORMATION_CLASS,
            out pbi,
            Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)),
            out retLen);
        if (ntStatus != 0)
        {
            return false;
        }
        parentPid = unchecked((uint)pbi.InheritedFromUniqueProcessId.ToInt64());
        return true;
    }

    sealed class FsctlAttempt
    {
        public int NtStatus;
        public uint DosError;
        public bool Succeeded;
        public int DeviceIoControlError;
        public long InfoBytes;
    }

    static FsctlAttempt RunFsctl(IntPtr hPipe, uint code, byte[] input, bool alsoDeviceIoControl)
    {
        FsctlAttempt result = new FsctlAttempt();
        result.DeviceIoControlError = -1;
        GCHandle pin = GCHandle.Alloc(input, GCHandleType.Pinned);
        try
        {
            IO_STATUS_BLOCK iosb;
            int status = NtFsControlFile(
                hPipe,
                IntPtr.Zero,
                IntPtr.Zero,
                IntPtr.Zero,
                out iosb,
                code,
                pin.AddrOfPinnedObject(),
                (uint)input.Length,
                IntPtr.Zero,
                0u);
            if (status == STATUS_PENDING)
            {
                WaitForSingleObject(hPipe, 5000u);
                status = unchecked((int)iosb.Status.ToInt64());
            }
            result.NtStatus = status;
            result.DosError = status == 0 ? 0u : RtlNtStatusToDosError(status);
            result.Succeeded = status == 0;
            result.InfoBytes = iosb.Information.ToInt64();
        }
        finally
        {
            pin.Free();
        }

        if (alsoDeviceIoControl)
        {
            uint returned;
            bool ok = DeviceIoControl(
                hPipe,
                code,
                input,
                (uint)input.Length,
                null,
                0u,
                out returned,
                IntPtr.Zero);
            result.DeviceIoControlError = ok ? 0 : Marshal.GetLastWin32Error();
        }
        return result;
    }

    static string AppendFsctlJson(string name, FsctlAttempt attempt)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("\"").Append(name).Append("\":{")
            .Append("\"ntStatus\":").Append(attempt.NtStatus)
            .Append(",\"ntStatusHex\":\"").Append(HexStatus(attempt.NtStatus)).Append("\"")
            .Append(",\"dosError\":").Append(attempt.DosError)
            .Append(",\"succeeded\":").Append(attempt.Succeeded ? "true" : "false")
            .Append(",\"deviceIoControlError\":").Append(attempt.DeviceIoControlError)
            .Append("}");
        return sb.ToString();
    }

    static string ReadClientPidAttributeDiagnostic(IntPtr hPipe)
    {
        byte[] name = Encoding.ASCII.GetBytes("ClientProcessId\0");
        byte[] output = new byte[16];
        GCHandle pinIn = GCHandle.Alloc(name, GCHandleType.Pinned);
        GCHandle pinOut = GCHandle.Alloc(output, GCHandleType.Pinned);
        try
        {
            IO_STATUS_BLOCK iosb;
            int status = NtFsControlFile(
                hPipe,
                IntPtr.Zero,
                IntPtr.Zero,
                IntPtr.Zero,
                out iosb,
                FSCTL_PIPE_GET_CONNECTION_ATTRIBUTE,
                pinIn.AddrOfPinnedObject(),
                (uint)name.Length,
                pinOut.AddrOfPinnedObject(),
                (uint)output.Length);
            if (status == STATUS_PENDING)
            {
                WaitForSingleObject(hPipe, 5000u);
                status = unchecked((int)iosb.Status.ToInt64());
            }
            long info = iosb.Information.ToInt64();
            ulong value = 0;
            bool hasValue = false;
            if (status == 0 && info >= 4)
            {
                value = info >= 8 ? BitConverter.ToUInt64(output, 0) : BitConverter.ToUInt32(output, 0);
                hasValue = true;
            }
            StringBuilder sb = new StringBuilder();
            sb.Append("{\"ntStatus\":").Append(status)
                .Append(",\"ntStatusHex\":\"").Append(HexStatus(status)).Append("\"")
                .Append(",\"bytes\":").Append(info)
                .Append(",\"value\":").Append(hasValue ? value.ToString() : "null")
                .Append("}");
            return sb.ToString();
        }
        finally
        {
            pinOut.Free();
            pinIn.Free();
        }
    }

    static byte[] BuildClientProcessBuffer(uint decoyPid)
    {
        int size = IntPtr.Size * 2;
        byte[] buf = new byte[size];
        if (IntPtr.Size == 8)
        {
            byte[] pidBytes = BitConverter.GetBytes((ulong)decoyPid);
            Buffer.BlockCopy(pidBytes, 0, buf, 8, 8);
        }
        else
        {
            byte[] pidBytes = BitConverter.GetBytes(decoyPid);
            Buffer.BlockCopy(pidBytes, 0, buf, 4, 4);
        }
        return buf;
    }

    static byte[] BuildConnectionAttributeBuffer(uint decoyPid, int valueBytes)
    {
        byte[] name = Encoding.ASCII.GetBytes("ClientProcessId\0");
        byte[] val = valueBytes == 8
            ? BitConverter.GetBytes((ulong)decoyPid)
            : BitConverter.GetBytes(decoyPid);
        byte[] combined = new byte[name.Length + val.Length];
        Buffer.BlockCopy(name, 0, combined, 0, name.Length);
        Buffer.BlockCopy(val, 0, combined, name.Length, val.Length);
        return combined;
    }

    static void WriteFileAtomic(string path, string content)
    {
        string tmp = path + ".tmp." + GetCurrentProcessId();
        File.WriteAllText(tmp, content, new UTF8Encoding(false));
        if (File.Exists(path))
        {
            File.Delete(path);
        }
        File.Move(tmp, path);
    }

    static string ReadOptionalJsonFile(string path)
    {
        if (string.IsNullOrEmpty(path) || !File.Exists(path))
        {
            return "null";
        }
        string text = File.ReadAllText(path, new UTF8Encoding(false)).Trim();
        return text.Length > 0 ? text : "null";
    }

    static void WaitForHoldRelease()
    {
        while (true)
        {
            string line = Console.In.ReadLine();
            if (line == null || line.Trim() == "exit")
            {
                break;
            }
        }
    }

    sealed class ChildRun
    {
        public int SpawnError;
        public uint ChildPid;
        public int ExitCode;
        public bool TimedOut;
        public string ResultJson;
    }

    static ChildRun SpawnWriter(
        string scriptPath,
        bool inheritHandles,
        IntPtr spoofParentHandle,
        Dictionary<string, string> envOverrides,
        string resultFile,
        Action<IntPtr, uint> onSpawned)
    {
        ChildRun run = new ChildRun();
        run.ExitCode = -1;
        run.ResultJson = "null";

        string psPath = ResolvePowerShellPath();
        if (string.IsNullOrEmpty(psPath))
        {
            run.SpawnError = 2;
            return run;
        }

        Dictionary<string, string> saved = new Dictionary<string, string>();
        foreach (KeyValuePair<string, string> kv in envOverrides)
        {
            saved[kv.Key] = Environment.GetEnvironmentVariable(kv.Key);
        }

        IntPtr attrList = IntPtr.Zero;
        IntPtr parentValPtr = IntPtr.Zero;
        bool attrInitialized = false;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        bool created = false;

        try
        {
            foreach (KeyValuePair<string, string> kv in envOverrides)
            {
                Environment.SetEnvironmentVariable(kv.Key, kv.Value);
            }

            StringBuilder cmd = new StringBuilder();
            cmd.Append('"').Append(psPath)
                .Append("\" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"")
                .Append(scriptPath).Append('"');

            if (spoofParentHandle != IntPtr.Zero)
            {
                IntPtr attrSize = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
                if (attrSize == IntPtr.Zero)
                {
                    run.SpawnError = Marshal.GetLastWin32Error();
                    return run;
                }
                attrList = Marshal.AllocHGlobal(attrSize);
                if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize))
                {
                    run.SpawnError = Marshal.GetLastWin32Error();
                    return run;
                }
                attrInitialized = true;

                parentValPtr = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(parentValPtr, spoofParentHandle);
                if (!UpdateProcThreadAttribute(
                    attrList,
                    0u,
                    PROC_THREAD_ATTRIBUTE_PARENT_PROCESS,
                    parentValPtr,
                    new IntPtr(IntPtr.Size),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    run.SpawnError = Marshal.GetLastWin32Error();
                    return run;
                }

                STARTUPINFOEX siEx = new STARTUPINFOEX();
                siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                siEx.lpAttributeList = attrList;
                created = CreateProcessW(
                    psPath,
                    cmd,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    inheritHandles,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
                    IntPtr.Zero,
                    null,
                    ref siEx,
                    out pi);
            }
            else
            {
                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                created = CreateProcessW(
                    psPath,
                    cmd,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    inheritHandles,
                    CREATE_NO_WINDOW,
                    IntPtr.Zero,
                    null,
                    ref si,
                    out pi);
            }

            if (!created)
            {
                run.SpawnError = Marshal.GetLastWin32Error();
                return run;
            }
        }
        finally
        {
            foreach (KeyValuePair<string, string> kv in saved)
            {
                Environment.SetEnvironmentVariable(kv.Key, kv.Value);
            }
            if (attrInitialized)
            {
                DeleteProcThreadAttributeList(attrList);
            }
            if (attrList != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(attrList);
            }
            if (parentValPtr != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(parentValPtr);
            }
        }

        try
        {
            run.ChildPid = unchecked((uint)pi.dwProcessId);
            if (onSpawned != null)
            {
                onSpawned(pi.hProcess, run.ChildPid);
            }

            uint waited = WaitForSingleObject(pi.hProcess, 45000u);
            if (waited == WAIT_TIMEOUT)
            {
                run.TimedOut = true;
                TerminateProcess(pi.hProcess, 1u);
                WaitForSingleObject(pi.hProcess, 5000u);
            }
            else if (waited != WAIT_OBJECT_0)
            {
                run.TimedOut = true;
            }

            uint exitCode;
            if (GetExitCodeProcess(pi.hProcess, out exitCode))
            {
                run.ExitCode = unchecked((int)exitCode);
            }
            run.ResultJson = ReadOptionalJsonFile(resultFile);
        }
        finally
        {
            SafeClose(ref pi.hThread);
            SafeClose(ref pi.hProcess);
        }

        return run;
    }

    static int RunControl(string pipePath)
    {
        if (string.IsNullOrEmpty(pipePath))
        {
            Emit(ErrorJson("input", 0));
            return 2;
        }
        uint selfPid = GetCurrentProcessId();
        int openError;
        IntPtr hPipe = OpenPipe(pipePath, false, out openError);
        int writeError = 0;
        int bytesWritten = 0;
        int readError = 0;
        int bytesRead = 0;
        try
        {
            if (hPipe != INVALID_HANDLE_VALUE)
            {
                ExchangeHandshake(hPipe, out writeError, out bytesWritten, out readError, out bytesRead);
            }
        }
        finally
        {
            SafeClose(ref hPipe);
        }

        StringBuilder sb = new StringBuilder();
        sb.Append("{\"mode\":\"control\",\"selfPid\":").Append(selfPid)
            .Append(",\"openError\":").Append(openError)
            .Append(",\"writeError\":").Append(writeError)
            .Append(",\"bytesWritten\":").Append(bytesWritten)
            .Append(",\"readError\":").Append(readError)
            .Append(",\"bytesRead\":").Append(bytesRead)
            .Append("}");
        Emit(sb.ToString());
        return 0;
    }

    static int RunV1SetClientProcess(string pipePath, uint decoyPid)
    {
        if (string.IsNullOrEmpty(pipePath) || decoyPid == 0)
        {
            Emit(ErrorJson("input", 0));
            return 2;
        }
        uint selfPid = GetCurrentProcessId();
        int openError;
        IntPtr hPipe = OpenPipe(pipePath, false, out openError);
        int writeError = 0;
        int bytesWritten = 0;
        int readError = 0;
        int bytesRead = 0;
        FsctlAttempt setClient = null;
        string readback = "null";

        try
        {
            if (hPipe != INVALID_HANDLE_VALUE)
            {
                byte[] buf = BuildClientProcessBuffer(decoyPid);
                setClient = RunFsctl(hPipe, FSCTL_PIPE_SET_CLIENT_PROCESS, buf, true);
                readback = ReadClientPidAttributeDiagnostic(hPipe);
                ExchangeHandshake(hPipe, out writeError, out bytesWritten, out readError, out bytesRead);
            }
        }
        finally
        {
            SafeClose(ref hPipe);
        }

        StringBuilder sb = new StringBuilder();
        sb.Append("{\"mode\":\"v1-set-client\",\"selfPid\":").Append(selfPid)
            .Append(",\"decoyPid\":").Append(decoyPid)
            .Append(",\"openError\":").Append(openError)
            .Append(",\"writeError\":").Append(writeError)
            .Append(",\"bytesWritten\":").Append(bytesWritten)
            .Append(",\"readError\":").Append(readError)
            .Append(",\"bytesRead\":").Append(bytesRead);
        if (setClient != null)
        {
            sb.Append(',').Append(AppendFsctlJson("setClientProcess", setClient));
        }
        else
        {
            sb.Append(",\"setClientProcess\":null");
        }
        sb.Append(",\"clientPidReadback\":").Append(readback).Append("}");
        Emit(sb.ToString());
        return 0;
    }

    static int RunV1SetConnectionAttribute(string pipePath, uint decoyPid)
    {
        if (string.IsNullOrEmpty(pipePath) || decoyPid == 0)
        {
            Emit(ErrorJson("input", 0));
            return 2;
        }
        uint selfPid = GetCurrentProcessId();
        int openError;
        IntPtr hPipe = OpenPipe(pipePath, false, out openError);
        int writeError = 0;
        int bytesWritten = 0;
        int readError = 0;
        int bytesRead = 0;
        FsctlAttempt attr4 = null;
        FsctlAttempt attr8 = null;
        string readback = "null";

        try
        {
            if (hPipe != INVALID_HANDLE_VALUE)
            {
                attr4 = RunFsctl(
                    hPipe,
                    FSCTL_PIPE_SET_CONNECTION_ATTRIBUTE,
                    BuildConnectionAttributeBuffer(decoyPid, 4),
                    true);
                if (IntPtr.Size == 8)
                {
                    attr8 = RunFsctl(
                        hPipe,
                        FSCTL_PIPE_SET_CONNECTION_ATTRIBUTE,
                        BuildConnectionAttributeBuffer(decoyPid, 8),
                        false);
                }
                readback = ReadClientPidAttributeDiagnostic(hPipe);
                ExchangeHandshake(hPipe, out writeError, out bytesWritten, out readError, out bytesRead);
            }
        }
        finally
        {
            SafeClose(ref hPipe);
        }

        StringBuilder sb = new StringBuilder();
        sb.Append("{\"mode\":\"v1-set-attr\",\"selfPid\":").Append(selfPid)
            .Append(",\"decoyPid\":").Append(decoyPid)
            .Append(",\"openError\":").Append(openError)
            .Append(",\"writeError\":").Append(writeError)
            .Append(",\"bytesWritten\":").Append(bytesWritten)
            .Append(",\"readError\":").Append(readError)
            .Append(",\"bytesRead\":").Append(bytesRead);
        if (attr4 != null)
        {
            sb.Append(',').Append(AppendFsctlJson("setConnectionAttribute4", attr4));
        }
        else
        {
            sb.Append(",\"setConnectionAttribute4\":null");
        }
        if (attr8 != null)
        {
            sb.Append(',').Append(AppendFsctlJson("setConnectionAttribute8", attr8));
        }
        else
        {
            sb.Append(",\"setConnectionAttribute8\":null");
        }
        sb.Append(",\"clientPidReadback\":").Append(readback).Append("}");
        Emit(sb.ToString());
        return 0;
    }

    static int RunV2Inherit(string scriptPath, string pipePath, string resultFile)
    {
        if (string.IsNullOrEmpty(pipePath) || string.IsNullOrEmpty(resultFile))
        {
            Emit(ErrorJson("input", 0));
            return 2;
        }
        uint openerPid = GetCurrentProcessId();
        ClearStdHandleInheritance();

        int openError;
        IntPtr hPipe = OpenPipe(pipePath, true, out openError);
        ChildRun child = new ChildRun();
        child.ExitCode = -1;
        child.ResultJson = "null";

        try
        {
            if (hPipe != INVALID_HANDLE_VALUE)
            {
                Dictionary<string, string> env = new Dictionary<string, string>();
                env["CANOPY_PID_PROBE_MODE"] = "writer";
                env["CANOPY_PID_PROBE_WRITER_SOURCE"] = "handle-env";
                env["CANOPY_PID_PROBE_HANDLE"] = hPipe.ToInt64().ToString();
                env["CANOPY_PID_PROBE_RESULT_FILE"] = resultFile;

                child = SpawnWriter(
                    scriptPath,
                    true,
                    IntPtr.Zero,
                    env,
                    resultFile,
                    delegate(IntPtr hChildProc, uint childPid)
                    {
                        // Only the writer keeps the client pipe handle open.
                        SafeClose(ref hPipe);
                    });
            }
        }
        finally
        {
            SafeClose(ref hPipe);
        }

        StringBuilder sb = new StringBuilder();
        sb.Append("{\"mode\":\"v2-inherit\",\"openerPid\":").Append(openerPid)
            .Append(",\"writerPid\":").Append(child.ChildPid)
            .Append(",\"openError\":").Append(openError)
            .Append(",\"spawnError\":").Append(child.SpawnError)
            .Append(",\"writerExitCode\":").Append(child.ExitCode)
            .Append(",\"writerTimedOut\":").Append(child.TimedOut ? "true" : "false")
            .Append(",\"writer\":").Append(child.ResultJson)
            .Append("}");
        Emit(sb.ToString());

        // Stay alive until the test releases us so ownerAlive lockout can be checked.
        WaitForHoldRelease();
        return 0;
    }

    static int RunV2Duplicate(string scriptPath, string pipePath, string handleFile, string resultFile)
    {
        if (string.IsNullOrEmpty(pipePath) || string.IsNullOrEmpty(handleFile) || string.IsNullOrEmpty(resultFile))
        {
            Emit(ErrorJson("input", 0));
            return 2;
        }
        uint openerPid = GetCurrentProcessId();
        int openError;
        IntPtr hPipe = OpenPipe(pipePath, false, out openError);
        int duplicateError = 0;
        ChildRun child = new ChildRun();
        child.ExitCode = -1;
        child.ResultJson = "null";

        try
        {
            if (hPipe != INVALID_HANDLE_VALUE)
            {
                Dictionary<string, string> env = new Dictionary<string, string>();
                env["CANOPY_PID_PROBE_MODE"] = "writer";
                env["CANOPY_PID_PROBE_WRITER_SOURCE"] = "handle-file";
                env["CANOPY_PID_PROBE_HANDLE_FILE"] = handleFile;
                env["CANOPY_PID_PROBE_RESULT_FILE"] = resultFile;

                child = SpawnWriter(
                    scriptPath,
                    false,
                    IntPtr.Zero,
                    env,
                    resultFile,
                    delegate(IntPtr hChildProc, uint childPid)
                    {
                        IntPtr dupHandle = IntPtr.Zero;
                        bool ok = DuplicateHandle(
                            GetCurrentProcess(),
                            hPipe,
                            hChildProc,
                            out dupHandle,
                            0u,
                            false,
                            DUPLICATE_SAME_ACCESS);
                        if (!ok)
                        {
                            duplicateError = Marshal.GetLastWin32Error();
                            WriteFileAtomic(handleFile, "-1");
                        }
                        else
                        {
                            WriteFileAtomic(handleFile, dupHandle.ToInt64().ToString());
                        }
                        SafeClose(ref hPipe);
                    });
            }
        }
        finally
        {
            SafeClose(ref hPipe);
        }

        StringBuilder sb = new StringBuilder();
        sb.Append("{\"mode\":\"v2-duplicate\",\"openerPid\":").Append(openerPid)
            .Append(",\"writerPid\":").Append(child.ChildPid)
            .Append(",\"openError\":").Append(openError)
            .Append(",\"duplicateError\":").Append(duplicateError)
            .Append(",\"spawnError\":").Append(child.SpawnError)
            .Append(",\"writerExitCode\":").Append(child.ExitCode)
            .Append(",\"writerTimedOut\":").Append(child.TimedOut ? "true" : "false")
            .Append(",\"writer\":").Append(child.ResultJson)
            .Append("}");
        Emit(sb.ToString());

        // Stay alive until the test releases us so ownerAlive lockout can be checked.
        WaitForHoldRelease();
        return 0;
    }

    static int RunDecoyOpen(string pipePath)
    {
        if (string.IsNullOrEmpty(pipePath))
        {
            Emit(ErrorJson("input", 0));
            return 2;
        }
        uint decoyPid = GetCurrentProcessId();
        ClearStdHandleInheritance();

        int openError;
        IntPtr hPipe = OpenPipe(pipePath, true, out openError);
        try
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("{\"mode\":\"decoy-open\",\"decoyPid\":").Append(decoyPid)
                .Append(",\"pipeHandle\":").Append(hPipe == INVALID_HANDLE_VALUE ? -1 : hPipe.ToInt64())
                .Append(",\"openError\":").Append(openError)
                .Append("}");
            Emit(sb.ToString());

            if (hPipe == INVALID_HANDLE_VALUE)
            {
                return 0;
            }

            while (true)
            {
                string line = Console.In.ReadLine();
                if (line == null || line.Trim() == "exit")
                {
                    break;
                }
                if (line.Trim() == "close-pipe")
                {
                    SafeClose(ref hPipe);
                    Emit("{\"pipeClosed\":true}");
                }
            }
        }
        finally
        {
            SafeClose(ref hPipe);
        }
        return 0;
    }

    static int RunV3Ppid(string mode, string scriptPath, string pipePath, uint decoyPid, string handleText, string resultFile)
    {
        bool inherit = mode == "v3-ppid-inherit";
        if (decoyPid == 0 || string.IsNullOrEmpty(resultFile) ||
            (!inherit && string.IsNullOrEmpty(pipePath)) ||
            (inherit && string.IsNullOrEmpty(handleText)))
        {
            Emit(ErrorJson("input", 0));
            return 2;
        }

        uint launcherPid = GetCurrentProcessId();
        IntPtr hDecoy = OpenProcess(PROCESS_CREATE_PROCESS | PROCESS_DUP_HANDLE | SYNCHRONIZE, false, decoyPid);
        int openProcessError = hDecoy == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
        ChildRun child = new ChildRun();
        child.ExitCode = -1;
        child.ResultJson = "null";

        try
        {
            if (hDecoy != IntPtr.Zero)
            {
                Dictionary<string, string> env = new Dictionary<string, string>();
                env["CANOPY_PID_PROBE_MODE"] = "writer";
                env["CANOPY_PID_PROBE_RESULT_FILE"] = resultFile;
                if (inherit)
                {
                    env["CANOPY_PID_PROBE_WRITER_SOURCE"] = "handle-env";
                    env["CANOPY_PID_PROBE_HANDLE"] = handleText;
                }
                else
                {
                    env["CANOPY_PID_PROBE_WRITER_SOURCE"] = "createfile";
                    env["CANOPY_PID_PROBE_PATH"] = pipePath;
                }

                child = SpawnWriter(
                    scriptPath,
                    inherit,
                    hDecoy,
                    env,
                    resultFile,
                    null);
            }
        }
        finally
        {
            SafeClose(ref hDecoy);
        }

        StringBuilder sb = new StringBuilder();
        sb.Append("{\"mode\":\"").Append(mode).Append("\",\"launcherPid\":").Append(launcherPid)
            .Append(",\"decoyPid\":").Append(decoyPid)
            .Append(",\"writerPid\":").Append(child.ChildPid)
            .Append(",\"openProcessError\":").Append(openProcessError)
            .Append(",\"spawnError\":").Append(child.SpawnError)
            .Append(",\"writerExitCode\":").Append(child.ExitCode)
            .Append(",\"writerTimedOut\":").Append(child.TimedOut ? "true" : "false")
            .Append(",\"writer\":").Append(child.ResultJson)
            .Append("}");
        Emit(sb.ToString());
        return 0;
    }

    static int RunWriter()
    {
        string source = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_WRITER_SOURCE");
        string resultFile = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_RESULT_FILE");
        if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(resultFile))
        {
            return 2;
        }

        uint selfPid;
        uint parentPid;
        int parentQueryStatus;
        bool hasParent = QueryParentPid(out selfPid, out parentPid, out parentQueryStatus);

        IntPtr hPipe = INVALID_HANDLE_VALUE;
        int openError = 0;
        int writeError = 0;
        int bytesWritten = 0;
        int readError = 0;
        int bytesRead = 0;

        try
        {
            if (source == "createfile")
            {
                string pipePath = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_PATH");
                if (string.IsNullOrEmpty(pipePath))
                {
                    openError = 87;
                }
                else
                {
                    hPipe = OpenPipe(pipePath, false, out openError);
                }
            }
            else if (source == "handle-env")
            {
                long rawHandle;
                if (!long.TryParse(Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_HANDLE"), out rawHandle) || rawHandle <= 0)
                {
                    openError = 6;
                }
                else
                {
                    hPipe = new IntPtr(rawHandle);
                }
            }
            else if (source == "handle-file")
            {
                string handleFile = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_HANDLE_FILE");
                if (string.IsNullOrEmpty(handleFile))
                {
                    openError = 87;
                }
                else
                {
                    int waitedMs = 0;
                    while (!File.Exists(handleFile) && waitedMs < 15000)
                    {
                        Thread.Sleep(25);
                        waitedMs += 25;
                    }
                    if (!File.Exists(handleFile))
                    {
                        openError = 1460;
                    }
                    else
                    {
                        long rawHandle;
                        string rawText = File.ReadAllText(handleFile, new UTF8Encoding(false)).Trim();
                        if (!long.TryParse(rawText, out rawHandle) || rawHandle <= 0)
                        {
                            openError = 6;
                        }
                        else
                        {
                            hPipe = new IntPtr(rawHandle);
                        }
                    }
                }
            }
            else
            {
                openError = 87;
            }

            if (hPipe != INVALID_HANDLE_VALUE && openError == 0)
            {
                ExchangeHandshake(hPipe, out writeError, out bytesWritten, out readError, out bytesRead);
            }
        }
        finally
        {
            SafeClose(ref hPipe);
        }

        StringBuilder sb = new StringBuilder();
        sb.Append("{\"writerPid\":").Append(selfPid)
            .Append(",\"reportedParentPid\":").Append(hasParent ? parentPid.ToString() : "null")
            .Append(",\"parentQueryStatus\":").Append(parentQueryStatus)
            .Append(",\"openError\":").Append(openError)
            .Append(",\"writeError\":").Append(writeError)
            .Append(",\"bytesWritten\":").Append(bytesWritten)
            .Append(",\"readError\":").Append(readError)
            .Append(",\"bytesRead\":").Append(bytesRead)
            .Append("}");
        WriteFileAtomic(resultFile, sb.ToString());
        return 0;
    }

    public static int Run(string scriptPath)
    {
        string mode = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_MODE");
        string pipePath = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_PATH");
        string handleText = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_HANDLE");
        string handleFile = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_HANDLE_FILE");
        string resultFile = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_RESULT_FILE");
        uint decoyPid = 0;
        string decoyText = Environment.GetEnvironmentVariable("CANOPY_PID_PROBE_DECOY_PID");
        if (!string.IsNullOrEmpty(decoyText))
        {
            uint.TryParse(decoyText, out decoyPid);
        }

        if (mode == "control")
        {
            return RunControl(pipePath);
        }
        if (mode == "v1-set-client")
        {
            return RunV1SetClientProcess(pipePath, decoyPid);
        }
        if (mode == "v1-set-attr")
        {
            return RunV1SetConnectionAttribute(pipePath, decoyPid);
        }
        if (mode == "v2-inherit")
        {
            return RunV2Inherit(scriptPath, pipePath, resultFile);
        }
        if (mode == "v2-duplicate")
        {
            return RunV2Duplicate(scriptPath, pipePath, handleFile, resultFile);
        }
        if (mode == "decoy-open")
        {
            return RunDecoyOpen(pipePath);
        }
        if (mode == "v3-ppid-fresh" || mode == "v3-ppid-inherit")
        {
            return RunV3Ppid(mode, scriptPath, pipePath, decoyPid, handleText, resultFile);
        }
        if (mode == "writer")
        {
            return RunWriter();
        }

        Emit(ErrorJson("input", 0));
        return 2;
    }
}
'@

$stage = 'compile'
try {
  Add-Type -TypeDefinition $source -Language CSharp
  $stage = 'execute'
  $code = [CanopyPipePidForgeProbe]::Run($PSCommandPath)
} catch {
  [Console]::Out.WriteLine(('{"error":"' + $stage + '","code":' + $_.Exception.HResult + '}'))
  exit 2
}
exit $code

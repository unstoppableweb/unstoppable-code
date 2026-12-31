// Test-only probe for the Windows owned-child suite; never staged or shipped.
// Reports the calling process's job, console and handle count, and inspects
// or ends one process by PID only at a recorded creation time. For CAN-5865
// it also reports the access fresh opens get and the caller's own handles,
// holds an inheritable sentinel a child can look for, and switches the
// caller's SeDebugPrivilege.
#ifndef _WIN32
#error "owned-child probe is Windows-only"
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <tlhelp32.h>
#include <winternl.h>

#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#include <node_api.h>

#define MAX_LISTED 1024

static napi_value make_null(napi_env env) {
  napi_value out;
  napi_get_null(env, &out);
  return out;
}

static napi_value make_bool(napi_env env, bool value) {
  napi_value out;
  napi_get_boolean(env, value, &out);
  return out;
}

static napi_value make_number(napi_env env, double value) {
  napi_value out;
  napi_create_double(env, value, &out);
  return out;
}

static void set(napi_env env, napi_value object, const char *key,
                napi_value value) {
  napi_set_named_property(env, object, key, value);
}

// FILETIME ticks as decimal text: exact beyond 2^53.
static napi_value make_ticks(napi_env env, const FILETIME *time) {
  char text[32];
  unsigned long long ticks =
      ((unsigned long long)time->dwHighDateTime << 32) | time->dwLowDateTime;
  snprintf(text, sizeof text, "%llu", ticks);
  napi_value out;
  napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &out);
  return out;
}

static bool pid_arg(napi_env env, napi_callback_info info, size_t expected,
                    DWORD *pid, napi_value *rest) {
  size_t argc = 2;
  napi_value argv[2];
  int64_t value = 0;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      argc != expected ||
      napi_get_value_int64(env, argv[0], &value) != napi_ok || value < 1 ||
      value > 0xFFFFFFFFLL) {
    napi_throw_error(env, NULL, "probe: invalid arguments");
    return false;
  }
  *pid = (DWORD)value;
  if (rest && expected > 1) *rest = argv[1];
  return true;
}

static napi_value handle_count(napi_env env, napi_callback_info info) {
  (void)info;
  DWORD count = 0;
  if (!GetProcessHandleCount(GetCurrentProcess(), &count)) {
    DWORD error = GetLastError();
    char message[96];
    snprintf(message, sizeof message,
             "probe: GetProcessHandleCount failed (Win32 %lu)",
             (unsigned long)error);
    napi_throw_error(env, NULL, message);
    return NULL;
  }
  return make_number(env, count);
}

// Opens DELETE access without setting a disposition. A mapped image can deny
// replacement after exit; this probes sharing without waiting for image teardown.
static napi_value delete_access(napi_env env, napi_callback_info info) {
  size_t argc = 1, length = 0, copied = 0;
  napi_value arg;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok ||
      argc != 1 || napi_get_value_string_utf16(env, arg, NULL, 0, &length) != napi_ok ||
      !length || length > 32767) {
    napi_throw_error(env, NULL, "probe: invalid file path");
    return NULL;
  }
  WCHAR *path = calloc(length + 1, sizeof *path);
  if (!path) {
    napi_throw_error(env, NULL, "probe: file path allocation failed");
    return NULL;
  }
  if (napi_get_value_string_utf16(env, arg, (char16_t *)path, length + 1, &copied) != napi_ok ||
      copied != length || wcslen(path) != length) {
    free(path);
    napi_throw_error(env, NULL, "probe: invalid file path");
    return NULL;
  }
  HANDLE file = CreateFileW(path, DELETE,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  DWORD error = file == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_SUCCESS;
  if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
  free(path);
  return make_number(env, error);
}

// jobInfo() -> { inJob, limitFlags, activeProcesses, totalProcesses,
//   assignedProcesses, pids, console: { window, visible } }
// Job fields are null outside a job or when a query fails. The job is the
// caller's immediate job when it is nested.
static napi_value job_info(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value out;
  napi_create_object(env, &out);
  BOOL in_job = FALSE;
  bool known = IsProcessInJob(GetCurrentProcess(), NULL, &in_job) != 0;
  set(env, out, "inJob", known ? make_bool(env, in_job != 0) : make_null(env));
  napi_value flags = make_null(env), active = make_null(env),
             total = make_null(env), assigned = make_null(env),
             pids = make_null(env);
  if (known && in_job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
    if (QueryInformationJobObject(NULL, JobObjectExtendedLimitInformation,
                                  &limits, (DWORD)sizeof limits, NULL))
      flags = make_number(env, limits.BasicLimitInformation.LimitFlags);
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
    if (QueryInformationJobObject(NULL, JobObjectBasicAccountingInformation,
                                  &accounting, (DWORD)sizeof accounting,
                                  NULL)) {
      active = make_number(env, accounting.ActiveProcesses);
      total = make_number(env, accounting.TotalProcesses);
    }
    size_t size = sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) +
                  (MAX_LISTED - 1) * sizeof(ULONG_PTR);
    JOBOBJECT_BASIC_PROCESS_ID_LIST *list = calloc(1, size);
    if (list && QueryInformationJobObject(NULL, JobObjectBasicProcessIdList,
                                          list, (DWORD)size, NULL)) {
      assigned = make_number(env, list->NumberOfAssignedProcesses);
      napi_create_array_with_length(env, list->NumberOfProcessIdsInList,
                                    &pids);
      for (DWORD n = 0; n < list->NumberOfProcessIdsInList; n++)
        napi_set_element(env, pids, n,
                         make_number(env, (double)list->ProcessIdList[n]));
    }
    free(list);
  }
  set(env, out, "limitFlags", flags);
  set(env, out, "activeProcesses", active);
  set(env, out, "totalProcesses", total);
  set(env, out, "assignedProcesses", assigned);
  set(env, out, "pids", pids);
  napi_value console;
  napi_create_object(env, &console);
  HWND window = GetConsoleWindow();
  set(env, console, "window", make_bool(env, window != NULL));
  set(env, console, "visible",
      make_bool(env, window != NULL && IsWindowVisible(window)));
  set(env, out, "console", console);
  return out;
}

// inspect(pid) -> { name, created, running } | null when no process has it.
static napi_value inspect(napi_env env, napi_callback_info info) {
  DWORD pid;
  if (!pid_arg(env, info, 1, &pid, NULL)) return NULL;
  HANDLE process =
      OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  if (!process) {
    if (GetLastError() == ERROR_INVALID_PARAMETER) return make_null(env);
    napi_value out;
    napi_create_object(env, &out);
    set(env, out, "error", make_number(env, GetLastError()));
    return out;
  }
  napi_value out;
  napi_create_object(env, &out);
  WCHAR image[MAX_PATH * 4];
  DWORD length = (DWORD)(sizeof image / sizeof *image);
  napi_value name = make_null(env);
  if (QueryFullProcessImageNameW(process, 0, image, &length)) {
    DWORD start = length;
    while (start > 0 && image[start - 1] != L'\\') start--;
    napi_create_string_utf16(env, (const char16_t *)(image + start),
                             length - start, &name);
  }
  set(env, out, "name", name);
  FILETIME created, exited, kernel, user;
  set(env, out, "created",
      GetProcessTimes(process, &created, &exited, &kernel, &user)
          ? make_ticks(env, &created)
          : make_null(env));
  set(env, out, "running",
      make_bool(env, WaitForSingleObject(process, 0) == WAIT_TIMEOUT));
  CloseHandle(process);
  return out;
}

// terminate(pid, created) -> true only when that PID still names the process
// created at `created` and it was ended through the same handle.
static napi_value terminate(napi_env env, napi_callback_info info) {
  DWORD pid;
  napi_value expected;
  if (!pid_arg(env, info, 2, &pid, &expected)) return NULL;
  char wanted[32] = {0};
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, expected, wanted, sizeof wanted,
                                 &copied) != napi_ok)
    return make_bool(env, false);
  HANDLE process = OpenProcess(
      PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) return make_bool(env, false);
  FILETIME created, exited, kernel, user;
  char actual[32] = {0};
  bool same = false;
  if (GetProcessTimes(process, &created, &exited, &kernel, &user)) {
    unsigned long long ticks =
        ((unsigned long long)created.dwHighDateTime << 32) |
        created.dwLowDateTime;
    snprintf(actual, sizeof actual, "%llu", ticks);
    same = strcmp(actual, wanted) == 0;
  }
  bool ended = same && TerminateProcess(process, 1);
  CloseHandle(process);
  return make_bool(env, ended);
}

// CAN-5865 Unit A: the access a handle grants, from the kernel.
typedef NTSTATUS(NTAPI *query_object_fn)(HANDLE, OBJECT_INFORMATION_CLASS,
                                         PVOID, ULONG, PULONG);
typedef NTSTATUS(NTAPI *query_process_fn)(HANDLE, PROCESSINFOCLASS, PVOID,
                                          ULONG, PULONG);

static FARPROC ntdll_export(const char *name) {
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  return ntdll ? GetProcAddress(ntdll, name) : NULL;
}

static bool granted(HANDLE handle, ULONG *mask) {
  query_object_fn query = (query_object_fn)(void *)ntdll_export("NtQueryObject");
  PUBLIC_OBJECT_BASIC_INFORMATION basic;
  memset(&basic, 0, sizeof basic);
  if (!query || query(handle, ObjectBasicInformation, &basic,
                      (ULONG)sizeof basic, NULL) < 0)
    return false;
  *mask = basic.GrantedAccess;
  return true;
}

// { granted } for an opened handle, else { error } (5 is a refusal).
static napi_value opened(napi_env env, HANDLE handle) {
  napi_value out;
  napi_create_object(env, &out);
  ULONG mask = 0;
  if (!handle) {
    set(env, out, "error", make_number(env, GetLastError()));
  } else {
    if (granted(handle, &mask)) set(env, out, "granted", make_number(env, mask));
    else set(env, out, "error", make_number(env, ERROR_INVALID_HANDLE));
    CloseHandle(handle);
  }
  return out;
}

static bool access_arg(napi_env env, napi_value value, DWORD *access) {
  uint32_t raw = 0;
  if (napi_get_value_uint32(env, value, &raw) != napi_ok) {
    napi_throw_error(env, NULL, "probe: invalid access mask");
    return false;
  }
  *access = raw;
  return true;
}

// openProcess(pid, access) -> { granted } | { error }: a fresh open.
static napi_value open_process(napi_env env, napi_callback_info info) {
  DWORD pid, access;
  napi_value rest;
  if (!pid_arg(env, info, 2, &pid, &rest) || !access_arg(env, rest, &access))
    return NULL;
  return opened(env, OpenProcess(access, FALSE, pid));
}

// openPrimaryThread(pid, access) -> { granted } | { error } | null: a fresh
// open of the process's earliest-created live thread.
static napi_value open_primary_thread(napi_env env, napi_callback_info info) {
  DWORD pid, access;
  napi_value rest;
  if (!pid_arg(env, info, 2, &pid, &rest) || !access_arg(env, rest, &access))
    return NULL;
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return make_null(env);
  THREADENTRY32 entry;
  entry.dwSize = sizeof entry;
  DWORD primary = 0;
  ULONGLONG earliest = ~0ULL;
  for (BOOL more = Thread32First(snapshot, &entry); more;
       more = Thread32Next(snapshot, &entry)) {
    if (entry.th32OwnerProcessID != pid) continue;
    HANDLE thread = OpenThread(THREAD_QUERY_LIMITED_INFORMATION, FALSE,
                               entry.th32ThreadID);
    FILETIME created, exited, kernel, user;
    if (thread && GetThreadTimes(thread, &created, &exited, &kernel, &user)) {
      ULONGLONG ticks = ((ULONGLONG)created.dwHighDateTime << 32) |
                        created.dwLowDateTime;
      if (ticks < earliest) {
        earliest = ticks;
        primary = entry.th32ThreadID;
      }
    }
    if (thread) CloseHandle(thread);
  }
  CloseHandle(snapshot);
  if (!primary) return make_null(env);
  return opened(env, OpenThread(access, FALSE, primary));
}

typedef struct {
  HANDLE value;
  ULONG_PTR handles;
  ULONG_PTR pointers;
  ULONG granted;
  ULONG type;
  ULONG attributes;
  ULONG reserved;
} handle_entry;

typedef struct {
  ULONG_PTR count;
  ULONG_PTR reserved;
  handle_entry entries[1];
} handle_snapshot;

#define PROCESS_HANDLE_INFORMATION_CLASS 51
#define INFO_LENGTH_MISMATCH ((NTSTATUS)0xC0000004L)

static bool type_is(HANDLE handle, const wchar_t *name) {
  query_object_fn query = (query_object_fn)(void *)ntdll_export("NtQueryObject");
  ULONG_PTR buffer[128];
  size_t chars = wcslen(name);
  if (!query ||
      query(handle, ObjectTypeInformation, buffer, (ULONG)sizeof buffer,
            NULL) < 0)
    return false;
  const PUBLIC_OBJECT_TYPE_INFORMATION *type = (void *)buffer;
  return type->TypeName.Buffer &&
         type->TypeName.Length == chars * sizeof(wchar_t) &&
         wcsncmp(type->TypeName.Buffer, name, chars) == 0;
}

// retainedAccess(pid) -> { process: [mask], thread: [mask], unknownThreads,
// unknownProcesses }: this process's own handles to `pid` and its threads. A
// handle that cannot name its process (no query right) counts as unknown.
static napi_value retained_access(napi_env env, napi_callback_info info) {
  DWORD pid;
  if (!pid_arg(env, info, 1, &pid, NULL)) return NULL;
  query_process_fn query =
      (query_process_fn)(void *)ntdll_export("NtQueryInformationProcess");
  ULONG size = 1 << 16, needed = 0;
  handle_snapshot *snapshot = NULL;
  NTSTATUS status = INFO_LENGTH_MISMATCH;
  for (int attempt = 0; query && attempt < 8 && status == INFO_LENGTH_MISMATCH;
       attempt++) {
    free(snapshot);
    snapshot = malloc(size);
    if (!snapshot) break;
    status = query(GetCurrentProcess(),
                   (PROCESSINFOCLASS)PROCESS_HANDLE_INFORMATION_CLASS,
                   snapshot, size, &needed);
    if (status == INFO_LENGTH_MISMATCH) size = needed > size ? needed + 4096 : size * 2;
  }
  if (!snapshot || status < 0) {
    free(snapshot);
    napi_throw_error(env, NULL, "probe: handle snapshot failed");
    return NULL;
  }
  napi_value out, processes, threads;
  napi_create_object(env, &out);
  napi_create_array(env, &processes);
  napi_create_array(env, &threads);
  uint32_t process_count = 0, thread_count = 0, unknown = 0,
           unknown_processes = 0;
  for (ULONG_PTR n = 0; n < snapshot->count; n++) {
    const handle_entry *entry = &snapshot->entries[n];
    if (type_is(entry->value, L"Process")) {
      DWORD owner = GetProcessId(entry->value);
      if (owner == pid)
        napi_set_element(env, processes, process_count++,
                         make_number(env, entry->granted));
      else if (owner == 0)
        unknown_processes++;
    } else if (type_is(entry->value, L"Thread")) {
      DWORD owner = GetProcessIdOfThread(entry->value);
      if (owner == pid)
        napi_set_element(env, threads, thread_count++,
                         make_number(env, entry->granted));
      else if (owner == 0)
        unknown++;
    }
  }
  free(snapshot);
  set(env, out, "process", processes);
  set(env, out, "thread", threads);
  set(env, out, "unknownThreads", make_number(env, unknown));
  set(env, out, "unknownProcesses", make_number(env, unknown_processes));
  return out;
}

// CAN-5865 I8: an inheritable sentinel that only a handle list keeps out of a
// child. Inheritance keeps the handle value, so the child looks there.
// inheritableEvent() -> { handle, name }: a named event this process holds.
static napi_value inheritable_event(napi_env env, napi_callback_info info) {
  static LONG serial = 0;
  size_t argc = 0;
  wchar_t name[96], local[112];
  if (napi_get_cb_info(env, info, &argc, NULL, NULL, NULL) != napi_ok ||
      argc != 0) {
    napi_throw_error(env, NULL, "probe: invalid arguments");
    return NULL;
  }
  swprintf(name, sizeof name / sizeof *name, L"canopy-i8-%lu-%ld",
           (unsigned long)GetCurrentProcessId(),
           (long)InterlockedIncrement(&serial));
  swprintf(local, sizeof local / sizeof *local, L"Local\\%ls", name);
  SECURITY_ATTRIBUTES inherit = {(DWORD)sizeof inherit, NULL, TRUE};
  HANDLE event = CreateEventW(&inherit, TRUE, FALSE, local);
  if (!event || GetLastError() == ERROR_ALREADY_EXISTS) {
    if (event) CloseHandle(event);
    napi_throw_error(env, NULL, "probe: sentinel creation failed");
    return NULL;
  }
  napi_value out, text;
  napi_create_object(env, &out);
  set(env, out, "handle", make_number(env, (double)(uintptr_t)event));
  napi_create_string_utf16(env, (const char16_t *)name, wcslen(name), &text);
  set(env, out, "name", text);
  return out;
}

// Handle values fit pid_arg's 1..0xFFFFFFFF range.
static HANDLE handle_value(napi_env env, napi_callback_info info) {
  DWORD value = 0;
  return pid_arg(env, info, 1, &value, NULL) ? (HANDLE)(uintptr_t)value
                                             : NULL;
}

// closeHandle(handle) -> whether it closed.
static napi_value close_handle(napi_env env, napi_callback_info info) {
  HANDLE handle = handle_value(env, info);
  return handle ? make_bool(env, CloseHandle(handle) != 0) : NULL;
}

// eventName(handle) -> the object name ('' if unnamed) when this process's
// handle at that value is an event, else null. Only events are named here:
// a name query can block on a synchronous pipe.
static napi_value event_name(napi_env env, napi_callback_info info) {
  HANDLE handle = handle_value(env, info);
  if (!handle) return NULL;
  if (!type_is(handle, L"Event")) return make_null(env);
  query_object_fn query =
      (query_object_fn)(void *)ntdll_export("NtQueryObject");
  ULONG_PTR buffer[256];
  memset(buffer, 0, sizeof buffer);
  // ObjectNameInformation (1) is absent from winternl.h.
  if (!query || query(handle, (OBJECT_INFORMATION_CLASS)1, buffer,
                      (ULONG)sizeof buffer, NULL) < 0)
    return make_null(env);
  const UNICODE_STRING *name = (const UNICODE_STRING *)buffer;
  napi_value out;
  const wchar_t *text = name->Buffer ? name->Buffer : L"";
  napi_create_string_utf16(env, (const char16_t *)text,
                           name->Buffer ? name->Length / sizeof(wchar_t) : 0,
                           &out);
  return out;
}

static bool debug_privilege_state(LUID luid, bool *held, bool *enabled) {
  HANDLE token;
  DWORD size = 0;
  bool ok = false;
  *held = *enabled = false;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  GetTokenInformation(token, TokenPrivileges, NULL, 0, &size);
  TOKEN_PRIVILEGES *list = size ? malloc(size) : NULL;
  if (list && GetTokenInformation(token, TokenPrivileges, list, size, &size)) {
    ok = true;
    for (DWORD n = 0; n < list->PrivilegeCount; n++) {
      const LUID_AND_ATTRIBUTES *entry = &list->Privileges[n];
      if (entry->Luid.LowPart == luid.LowPart &&
          entry->Luid.HighPart == luid.HighPart) {
        *held = true;
        *enabled = (entry->Attributes & SE_PRIVILEGE_ENABLED) != 0;
      }
    }
  }
  DWORD error = ok ? ERROR_SUCCESS : GetLastError();
  free(list);
  CloseHandle(token);
  SetLastError(error);
  return ok;
}

// CAN-5865: debugPrivilege([enabled]) -> { held, enabled }, read back from
// this process's token after setting the state when `enabled` is given and
// the privilege is held. Children copy the state at creation.
static napi_value debug_privilege(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  bool wanted = false, held = false, enabled = false;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok ||
      argc > 1 ||
      (argc == 1 && napi_get_value_bool(env, arg, &wanted) != napi_ok)) {
    napi_throw_error(env, NULL, "probe: invalid arguments");
    return NULL;
  }
  LUID luid;
  bool ok = LookupPrivilegeValueW(NULL, SE_DEBUG_NAME, &luid) &&
            debug_privilege_state(luid, &held, &enabled);
  DWORD error = ok ? ERROR_SUCCESS : GetLastError();
  if (ok && argc == 1 && held && enabled != wanted) {
    HANDLE token;
    TOKEN_PRIVILEGES change;
    change.PrivilegeCount = 1;
    change.Privileges[0].Luid = luid;
    change.Privileges[0].Attributes = wanted ? SE_PRIVILEGE_ENABLED : 0;
    ok = OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES,
                          &token) != 0;
    if (ok) {
      // ERROR_NOT_ALL_ASSIGNED comes with a nonzero return.
      ok = AdjustTokenPrivileges(token, FALSE, &change, 0, NULL, NULL) &&
           GetLastError() == ERROR_SUCCESS;
      error = ok ? ERROR_SUCCESS : GetLastError();
      CloseHandle(token);
    } else {
      error = GetLastError();
    }
    if (ok && !debug_privilege_state(luid, &held, &enabled)) {
      error = GetLastError();
      ok = false;
    } else if (ok && enabled != wanted) {
      error = ERROR_NOT_ALL_ASSIGNED;
      ok = false;
    }
  }
  if (!ok) {
    char message[96];
    snprintf(message, sizeof message,
             "probe: debug privilege query or change failed (Win32 %lu)",
             (unsigned long)error);
    napi_throw_error(env, NULL, message);
    return NULL;
  }
  napi_value out;
  napi_create_object(env, &out);
  set(env, out, "held", make_bool(env, held));
  set(env, out, "enabled", make_bool(env, enabled));
  return out;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
      {"debugPrivilege", NULL, debug_privilege, NULL, NULL, NULL, napi_enumerable, NULL},
      {"inheritableEvent", NULL, inheritable_event, NULL, NULL, NULL, napi_enumerable, NULL},
      {"closeHandle", NULL, close_handle, NULL, NULL, NULL, napi_enumerable, NULL},
      {"eventName", NULL, event_name, NULL, NULL, NULL, napi_enumerable, NULL},
      {"openProcess", NULL, open_process, NULL, NULL, NULL, napi_enumerable, NULL},
      {"openPrimaryThread", NULL, open_primary_thread, NULL, NULL, NULL, napi_enumerable, NULL},
      {"retainedAccess", NULL, retained_access, NULL, NULL, NULL, napi_enumerable, NULL},
      {"jobInfo", NULL, job_info, NULL, NULL, NULL, napi_enumerable, NULL},
      {"handleCount", NULL, handle_count, NULL, NULL, NULL, napi_enumerable, NULL},
      {"deleteAccess", NULL, delete_access, NULL, NULL, NULL, napi_enumerable, NULL},
      {"inspect", NULL, inspect, NULL, NULL, NULL, napi_enumerable, NULL},
      {"terminate", NULL, terminate, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  if (napi_define_properties(env, exports, sizeof methods / sizeof *methods,
                             methods) != napi_ok)
    return NULL;
  return exports;
}

// Handle-confined reads of W5 capture files (CAN-5202, Windows).
//
// The trusted root is opened by its resolved path without following a final
// reparse point, and that handle's final path must be exactly the root, so an
// ancestor swapped in after the caller resolved the root is refused as
// `root-changed`, and a root that no longer opens as `root-unavailable`;
// both are root-level, so the caller refuses the whole capture. Each
// later component is opened with NtCreateFile relative to its parent's
// handle, one name at a time, with FILE_OPEN_REPARSE_POINT: renaming or
// replacing an ancestor cannot redirect the walk, and a symlink, junction,
// mount point or any other reparse point is refused, never followed. Before
// any byte is read, the file handle's final path must still be the intended
// in-root path, as Linux checks its descriptor. One no longer under the
// root's path at all means the root, an ancestor or a directory below it
// moved mid-walk, and is `root-changed` too. Every handle shares read, write
// and delete, except the file being read, which shares read and write only
// (a writer's replace of it retries until the short read ends). Results
// carry no paths or error text.
//
// Bytes are read only from a file whose handle reports exactly one link and
// the root's volume: a hard link to a file outside the root has two or more
// links, and is `unsafe-path` like any reparse point. The file to read is
// opened without FILE_SHARE_DELETE, so while its handle is open no name of
// it, in the root or outside, can be removed or renamed: one link counted on
// that handle is the in-root name the walk opened, not an outside one left
// after the in-root name was deleted. Every walked component must be on the
// root's volume. The file's identity (volume serial, file index and, where
// the file system reports it, the 128-bit FileIdInfo ID) is taken before the
// read and must be unchanged afterwards with still one link; otherwise the
// bytes are dropped.
// Names are any Win32 file name, Unicode included, but never `.`, `..`, a
// separator, stream (`:`) or wildcard syntax, a control character, a trailing
// dot or space, or a reserved device name; the whole path is bounded by the
// 32767-character NT limit rather than a component count.
//
// The same walk also serves the worktree residue report (CAN-9905) off the
// JS thread: readConfinedFileAsync is readConfinedFile on a libuv pool
// thread, and listConfinedDirectory enumerates a directory reached the same
// way through its own handle (FileIdBothDirectoryInfo), so a name swapped for
// a junction mid-listing cannot redirect it. The listed directory's handle
// must name its intended in-root path before and after enumeration, keep its
// identity across it, and still be what its name binds to afterwards (not
// deleted, not a reparse point): a directory swapped mid-listing, such as the
// empty one Node makes before turning it into a junction, is refused, never
// listed. The listing carries both identities for the caller to compare.
#ifndef _WIN32
#error "core-owned-child (Windows) supports Windows only"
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
#include <winternl.h>
#include <sddl.h>

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#include <node_api.h>

#include "confined_read_win.h"

#ifndef OBJ_CASE_INSENSITIVE
#define OBJ_CASE_INSENSITIVE 0x00000040L
#endif
#ifndef FILE_OPEN
#define FILE_OPEN 0x00000001
#endif
#ifndef FILE_CREATE
#define FILE_CREATE 0x00000002
#endif
#ifndef FILE_DIRECTORY_FILE
#define FILE_DIRECTORY_FILE 0x00000001
#endif
#ifndef FILE_NON_DIRECTORY_FILE
#define FILE_NON_DIRECTORY_FILE 0x00000040
#endif
#ifndef FILE_ADD_FILE
#define FILE_ADD_FILE 0x0002
#endif
#ifndef FILE_ADD_SUBDIRECTORY
#define FILE_ADD_SUBDIRECTORY 0x0004
#endif
#ifndef FILE_SEQUENTIAL_ONLY
#define FILE_SEQUENTIAL_ONLY 0x00000004
#endif
#ifndef FILE_SYNCHRONOUS_IO_NONALERT
#define FILE_SYNCHRONOUS_IO_NONALERT 0x00000020
#endif
#ifndef FILE_OPEN_REPARSE_POINT
#define FILE_OPEN_REPARSE_POINT 0x00200000
#endif

// NTSTATUS values, named here: ntstatus.h conflicts with windows.h.
#define CR_STATUS_STOPPED_ON_SYMLINK 0x8000002DUL
#define CR_STATUS_INVALID_INFO_CLASS 0xC0000003UL
#define CR_STATUS_INVALID_PARAMETER 0xC000000DUL
#define CR_STATUS_NO_SUCH_FILE 0xC000000FUL
#define CR_STATUS_INVALID_DEVICE_REQUEST 0xC0000010UL
#define CR_STATUS_OBJECT_NAME_NOT_FOUND 0xC0000034UL
#define CR_STATUS_OBJECT_PATH_NOT_FOUND 0xC000003AUL
#define CR_STATUS_OBJECT_NAME_COLLISION 0xC0000035UL
#define CR_STATUS_NOT_SUPPORTED 0xC00000BBUL
#define CR_STATUS_NOT_A_DIRECTORY 0xC0000103UL
#define CR_STATUS_ACCESS_DENIED 0xC0000022UL
#define CR_STATUS_SHARING_VIOLATION 0xC0000043UL
#define CR_STATUS_REPARSE_POINT_ENCOUNTERED 0xC000050BUL

// The NT path limit, in characters, bounds `\\?\` + root + components; a
// component is at least one character and a separator.
#define CR_MAX_PATH_CHARS 32767
#define CR_MAX_COMPONENTS (CR_MAX_PATH_CHARS / 2)
#define CR_MAX_NAME_CHARS 255
// Leaves room for the `\\?\UNC\` prefix and some components within 32767.
#define CR_MAX_ROOT_CHARS 30000
// Above the capture's own 8 MiB bound; the caller passes what remains of it.
#define CR_MAX_BYTES (64u * 1024u * 1024u)
#define CR_SHARE_ALL (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
// The file being read: no name of it can be removed or renamed meanwhile.
#define CR_SHARE_READ_FILE (FILE_SHARE_READ | FILE_SHARE_WRITE)

// FileIdInfo (18) with FILE_ID_INFO's documented layout: SDK headers hide
// both below a Windows 8 compile target (as windows-process does).
#define CR_FILE_ID_INFO ((FILE_INFO_BY_HANDLE_CLASS)18)
typedef struct {
  ULONGLONG volume;
  BYTE id[16];
} cr_file_id_info;

typedef NTSTATUS(NTAPI *nt_create_file_fn)(PHANDLE, ACCESS_MASK,
                                           POBJECT_ATTRIBUTES,
                                           PIO_STATUS_BLOCK, PLARGE_INTEGER,
                                           ULONG, ULONG, ULONG, ULONG, PVOID,
                                           ULONG);
typedef NTSTATUS(NTAPI *nt_set_information_file_fn)(HANDLE, PIO_STATUS_BLOCK,
                                                    PVOID, ULONG, ULONG);
typedef ULONG(NTAPI *rtl_nt_status_to_dos_error_fn)(NTSTATUS);

typedef enum {
  CR_PRESENT,
  CR_ABSENT,
  CR_UNSAFE,
  CR_NOT_FILE,
  CR_IO,
  CR_TOO_LARGE,
  // The root, not one file: the caller refuses the whole capture.
  CR_ROOT_UNAVAILABLE,
  CR_ROOT_CHANGED,
  // A listing's last component is not a directory.
  CR_NOT_DIRECTORY
} cr_state;

typedef enum { CR_FILE, CR_DIRECTORY, CR_REPARSE, CR_OTHER, CR_UNKNOWN } cr_kind;

// CR_RENAMED: still under the root's path; CR_ELSEWHERE: not under it.
typedef enum { CR_NAMED, CR_RENAMED, CR_ELSEWHERE, CR_UNNAMED } cr_name;

typedef struct {
  wchar_t *text;
  size_t length;
} cr_string;

// Copies a JS string as UTF-16 without embedded NULs. Returns false with no
// exception pending.
static bool cr_copy_string(napi_env env, napi_value value, size_t maximum,
                           cr_string *out) {
  napi_valuetype type;
  size_t size = 0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string ||
      napi_get_value_string_utf16(env, value, NULL, 0, &size) != napi_ok ||
      size == 0 || size > maximum)
    return false;
  char16_t *text = calloc(size + 1, sizeof *text);
  if (!text) return false;
  size_t copied = 0;
  if (napi_get_value_string_utf16(env, value, text, size + 1, &copied) !=
          napi_ok ||
      copied != size || wcslen((const wchar_t *)text) != size) {
    free(text);
    return false;
  }
  out->text = (wchar_t *)text;
  out->length = size;
  return true;
}

// A reserved DOS device name, as the base before any extension, less
// trailing spaces: CON, PRN, AUX, NUL, COM0-9, LPT0-9 (and the superscript
// digits Win32 also maps), CONIN$ and CONOUT$, in any case.
static bool cr_reserved_name(const cr_string *name) {
  size_t base = 0;
  while (base < name->length && name->text[base] != L'.') base++;
  while (base > 0 && name->text[base - 1] == L' ') base--;
  if (base < 3 || base > 7) return false;
  wchar_t upper[8];
  for (size_t at = 0; at < base; at++) {
    wchar_t c = name->text[at];
    upper[at] = c >= L'a' && c <= L'z' ? (wchar_t)(c - (L'a' - L'A')) : c;
  }
  if (base == 3)
    return wmemcmp(upper, L"CON", 3) == 0 || wmemcmp(upper, L"PRN", 3) == 0 ||
           wmemcmp(upper, L"AUX", 3) == 0 || wmemcmp(upper, L"NUL", 3) == 0;
  if (base == 4) {
    wchar_t digit = upper[3];
    return (wmemcmp(upper, L"COM", 3) == 0 || wmemcmp(upper, L"LPT", 3) == 0) &&
           ((digit >= L'0' && digit <= L'9') || digit == 0x00B9 ||
            digit == 0x00B2 || digit == 0x00B3);
  }
  return (base == 6 && wmemcmp(upper, L"CONIN$", 6) == 0) ||
         (base == 7 && wmemcmp(upper, L"CONOUT$", 7) == 0);
}

// One plain Win32 name, Unicode allowed: no control character, separator,
// stream (`:`) or wildcard syntax, no trailing dot or space (which also
// excludes `.` and `..`), and no reserved device name.
static bool cr_valid_name(const cr_string *name) {
  wchar_t last = name->text[name->length - 1];
  if (last == L'.' || last == L' ') return false;
  for (size_t at = 0; at < name->length; at++) {
    wchar_t c = name->text[at];
    if (c < 0x20 || wcschr(L"\\/:*?\"<>|", c)) return false;
  }
  return !cr_reserved_name(name);
}

// A drive (`C:\...`) or UNC (`\\server\share...`) path as Node's realpath
// returns it: backslashes only, no `\\?\` or `\\.\` device prefix. The root
// handle's final-path check refuses any other spelling.
static bool cr_valid_root(const cr_string *root) {
  const wchar_t *text = root->text;
  if (wcschr(text, L'/')) return false;
  wchar_t drive = (wchar_t)(text[0] | 0x20);
  if (root->length >= 3 && drive >= L'a' && drive <= L'z' && text[1] == L':' &&
      text[2] == L'\\')
    return true;
  return root->length > 4 && text[0] == L'\\' && text[1] == L'\\' &&
         text[2] != L'?' && text[2] != L'.' && text[2] != L'\\';
}

// `\\?\` + root (`\\?\UNC\` for a UNC root), as GetFinalPathNameByHandleW
// names it, then each component. `root_chars` receives the root's length.
static wchar_t *cr_expected_path(const cr_string *root, const cr_string *names,
                                 size_t count, size_t *root_chars,
                                 size_t *total_chars) {
  bool unc = root->text[1] == L'\\';
  const wchar_t *prefix = unc ? L"\\\\?\\UNC\\" : L"\\\\?\\";
  const wchar_t *tail = unc ? root->text + 2 : root->text;
  size_t prefix_length = wcslen(prefix);
  size_t tail_length = unc ? root->length - 2 : root->length;
  size_t capacity = prefix_length + tail_length + 1;
  for (size_t at = 0; at < count; at++) capacity += names[at].length + 1;
  wchar_t *path = calloc(capacity, sizeof *path);
  if (!path) return NULL;
  size_t length = 0;
  wmemcpy(path + length, prefix, prefix_length);
  length += prefix_length;
  wmemcpy(path + length, tail, tail_length);
  length += tail_length;
  *root_chars = length;
  for (size_t at = 0; at < count; at++) {
    if (path[length - 1] != L'\\') path[length++] = L'\\';
    wmemcpy(path + length, names[at].text, names[at].length);
    length += names[at].length;
  }
  path[length] = 0;
  *total_chars = length;
  return path;
}

static nt_create_file_fn cr_nt_create_file(void) {
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  return ntdll ? (nt_create_file_fn)GetProcAddress(ntdll, "NtCreateFile")
               : NULL;
}

static nt_set_information_file_fn cr_nt_set_information_file(void) {
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  return ntdll ? (nt_set_information_file_fn)(void *)GetProcAddress(
                     ntdll, "NtSetInformationFile")
               : NULL;
}

static DWORD cr_ntstatus_to_win32(NTSTATUS status) {
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  rtl_nt_status_to_dos_error_fn convert =
      ntdll ? (rtl_nt_status_to_dos_error_fn)(void *)GetProcAddress(
                  ntdll, "RtlNtStatusToDosError")
            : NULL;
  return convert ? (DWORD)convert(status) : ERROR_GEN_FAILURE;
}

static cr_kind cr_inspect(HANDLE handle) {
  FILE_ATTRIBUTE_TAG_INFO tag;
  if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag,
                                    sizeof tag))
    return CR_UNKNOWN;
  if (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) return CR_REPARSE;
  if (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) return CR_DIRECTORY;
  return GetFileType(handle) == FILE_TYPE_DISK ? CR_FILE : CR_OTHER;
}

// A handle's volume and file identity. `extended` holds FileIdInfo's 64-bit
// volume serial and 128-bit file ID where the file system reports them (ReFS
// IDs do not fit the 64-bit index).
typedef struct {
  DWORD serial;
  DWORD links;
  uint64_t index;
  bool extended;
  cr_file_id_info id;
} cr_identity;

static bool cr_identify(HANDLE handle, cr_identity *out) {
  BY_HANDLE_FILE_INFORMATION info;
  memset(out, 0, sizeof *out);
  if (!GetFileInformationByHandle(handle, &info)) return false;
  out->serial = info.dwVolumeSerialNumber;
  out->links = info.nNumberOfLinks;
  out->index = ((uint64_t)info.nFileIndexHigh << 32) | info.nFileIndexLow;
  out->extended = GetFileInformationByHandleEx(handle, CR_FILE_ID_INFO,
                                               &out->id, sizeof out->id) != 0;
  if (out->extended) return true;
  // Only a file system without FileIdInfo means "no extended ID"; any other
  // failure is an I/O one, never a volume mismatch.
  DWORD error = GetLastError();
  return error == ERROR_INVALID_PARAMETER || error == ERROR_NOT_SUPPORTED ||
         error == ERROR_INVALID_FUNCTION || error == ERROR_INVALID_LEVEL ||
         error == ERROR_CALL_NOT_IMPLEMENTED;
}

// Both on one volume. One identity with FileIdInfo and one without is not.
static bool cr_same_volume(const cr_identity *a, const cr_identity *b) {
  return a->serial == b->serial && a->extended == b->extended &&
         (!a->extended || a->id.volume == b->id.volume);
}

static bool cr_same_file(const cr_identity *a, const cr_identity *b) {
  return cr_same_volume(a, b) && a->index == b->index &&
         (!a->extended || memcmp(a->id.id, b->id.id, sizeof a->id.id) == 0);
}

// The handle's normalized final path, or NULL. A path that grew between the
// two calls is NULL too.
static wchar_t *cr_final_path(HANDLE handle, size_t hint, size_t *length) {
  DWORD capacity = (DWORD)hint + 2;
  for (int attempt = 0; attempt < 2; attempt++) {
    wchar_t *path = calloc(capacity, sizeof *path);
    if (!path) return NULL;
    DWORD got = GetFinalPathNameByHandleW(handle, path, capacity,
                                          FILE_NAME_NORMALIZED |
                                              VOLUME_NAME_DOS);
    if (got > 0 && got < capacity) {
      *length = got;
      return path;
    }
    free(path);
    // Too small: `got` is the size needed, with its terminator.
    if (got == 0) return NULL;
    capacity = got;
  }
  return NULL;
}

// Whether the handle's normalized final path is exactly `expected`, and if
// not, whether it is still under its first `root_chars`, the root's path.
static cr_name cr_handle_named(HANDLE handle, const wchar_t *expected,
                               size_t length, size_t root_chars) {
  size_t got = 0;
  wchar_t *actual = cr_final_path(handle, length, &got);
  if (!actual) return CR_UNNAMED;
  cr_name result;
  if (got == length && wmemcmp(actual, expected, length) == 0)
    result = CR_NAMED;
  else if (got > root_chars && wmemcmp(actual, expected, root_chars) == 0 &&
           (expected[root_chars - 1] == L'\\' || actual[root_chars] == L'\\'))
    result = CR_RENAMED;
  else
    result = CR_ELSEWHERE;
  free(actual);
  return result;
}

// Opens one name relative to `parent` with `access`, never following a
// reparse point.
static NTSTATUS cr_open_child_as(nt_create_file_fn create, HANDLE parent,
                                 const cr_string *name, ACCESS_MASK access,
                                 ULONG share, ULONG options, HANDLE *out) {
  UNICODE_STRING object_name;
  object_name.Buffer = name->text;
  object_name.Length = (USHORT)(name->length * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes;
  memset(&attributes, 0, sizeof attributes);
  attributes.Length = sizeof attributes;
  attributes.RootDirectory = parent;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  IO_STATUS_BLOCK io;
  memset(&io, 0, sizeof io);
  HANDLE handle = NULL;
  NTSTATUS status = create(
      &handle, access | FILE_READ_ATTRIBUTES | SYNCHRONIZE, &attributes, &io,
      NULL, 0, share, FILE_OPEN,
      FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | options, NULL,
      0);
  *out = status >= 0 && handle ? handle : INVALID_HANDLE_VALUE;
  return status;
}

static cr_state cr_open_failure(NTSTATUS status) {
  switch ((ULONG)status) {
    case CR_STATUS_NO_SUCH_FILE:
    case CR_STATUS_OBJECT_NAME_NOT_FOUND:
    case CR_STATUS_OBJECT_PATH_NOT_FOUND:
      return CR_ABSENT;
    case CR_STATUS_STOPPED_ON_SYMLINK:
    case CR_STATUS_REPARSE_POINT_ENCOUNTERED:
      return CR_UNSAFE;
    default:
      return CR_IO;
  }
}

// A file no longer under the root's path was reached while the root, or
// something above it, was moved: root-level, even if the root is back by the
// time it is checked again. A rename within the root is that file's own.
static cr_state cr_name_failure(cr_name name) {
  switch (name) {
    case CR_RENAMED:
      return CR_UNSAFE;
    case CR_ELSEWHERE:
      return CR_ROOT_CHANGED;
    default:
      return CR_IO;
  }
}

// Archive states must fit in full. Previews take a bounded head or tail
// from this same verified handle. No extra probe can consume list budget.
typedef enum { CR_FULL = 0, CR_HEAD = 1, CR_TAIL = 2 } cr_mode;
// Only compared inside the daemon. Never used to reopen a file or sent
// over the protocol. Job allocation zeroes all bytes including padding.
typedef struct {
  cr_identity file;
  LARGE_INTEGER modified;
  LARGE_INTEGER changed;
  LARGE_INTEGER size;
} cr_revision;

typedef struct {
  cr_revision revision;
  cr_mode mode;
  bool truncated;
} cr_window;

static cr_state cr_read_window(HANDLE file, uint32_t maximum, cr_window *window,
                               uint8_t **out, size_t *out_size) {
  LARGE_INTEGER size, after, offset;
  FILE_BASIC_INFO initial, final_info;
  if (!GetFileInformationByHandleEx(file, FileBasicInfo, &initial,
                                    sizeof initial)) return CR_IO;
  if (!GetFileSizeEx(file, &size) || size.QuadPart < 0) return CR_IO;
  window->truncated = (uint64_t)size.QuadPart > maximum;
  if (window->truncated && window->mode == CR_FULL) return CR_TOO_LARGE;
  DWORD length = window->truncated ? maximum : (DWORD)size.QuadPart;
  if (window->truncated && window->mode == CR_TAIL) {
    offset.QuadPart = size.QuadPart - length;
    if (!SetFilePointerEx(file, offset, NULL, FILE_BEGIN)) return CR_IO;
  }
  uint8_t *data = malloc(length ? length : 1);
  if (!data) return CR_IO;
  DWORD at = 0;
  while (at < length) {
    DWORD got = 0;
    if (!ReadFile(file, data + at, length - at, &got, NULL) || !got) {
      free(data);
      return CR_IO;
    }
    at += got;
  }
  if (!GetFileSizeEx(file, &after) || after.QuadPart != size.QuadPart ||
      !GetFileInformationByHandleEx(file, FileBasicInfo, &final_info,
                                    sizeof final_info) ||
      initial.LastWriteTime.QuadPart != final_info.LastWriteTime.QuadPart ||
      initial.ChangeTime.QuadPart != final_info.ChangeTime.QuadPart) {
    free(data);
    return CR_IO;
  }
  window->revision.modified = initial.LastWriteTime;
  window->revision.changed = initial.ChangeTime;
  window->revision.size = size;
  *out = data;
  *out_size = length;
  return CR_PRESENT;
}

// Reads at most `maximum` bytes; one more means the file is too large, even
// if it grew after its size was read.
static cr_state cr_read_all(HANDLE file, uint32_t maximum, uint8_t **out,
                            size_t *out_size) {
  LARGE_INTEGER size;
  if (!GetFileSizeEx(file, &size) || size.QuadPart < 0) return CR_IO;
  if ((uint64_t)size.QuadPart > maximum) return CR_TOO_LARGE;
  size_t capacity = (size_t)size.QuadPart + 1;
  size_t length = 0;
  uint8_t *data = malloc(capacity);
  if (!data) return CR_IO;
  for (;;) {
    if (length == capacity) {
      if (capacity > maximum) {
        free(data);
        return CR_TOO_LARGE;
      }
      size_t next = capacity * 2;
      if (next > (size_t)maximum + 1) next = (size_t)maximum + 1;
      uint8_t *grown = realloc(data, next);
      if (!grown) {
        free(data);
        return CR_IO;
      }
      data = grown;
      capacity = next;
    }
    DWORD got = 0;
    if (!ReadFile(file, data + length, (DWORD)(capacity - length), &got,
                  NULL)) {
      free(data);
      return CR_IO;
    }
    if (got == 0) break;
    length += got;
  }
  if (length > maximum) {
    free(data);
    return CR_TOO_LARGE;
  }
  *out = data;
  *out_size = length;
  return CR_PRESENT;
}

// A root handle that no longer names the root makes any per-file outcome
// meaningless: the walk ran in a directory moved away or deleted.
static cr_state cr_root_failure(cr_name name) {
  return name == CR_UNNAMED ? CR_ROOT_UNAVAILABLE : CR_ROOT_CHANGED;
}

#define CL_DIRECTORY_ACCESS (FILE_LIST_DIRECTORY | FILE_TRAVERSE)

// Opens the root with `access` without following a final reparse point. It
// must be a directory whose handle names exactly the root; its identity is
// the volume every component must share. Every failure is root-level, never
// one file's: the caller resolved the root just before.
static cr_state cr_open_root_shared(const wchar_t *root, size_t root_chars,
                                    ACCESS_MASK access, DWORD share,
                                    HANDLE *out, cr_identity *identity) {
  *out = INVALID_HANDLE_VALUE;
  HANDLE handle = CreateFileW(
      root, access | FILE_READ_ATTRIBUTES | SYNCHRONIZE, share, NULL,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      NULL);
  if (handle == INVALID_HANDLE_VALUE) return CR_ROOT_UNAVAILABLE;
  cr_state state = CR_PRESENT;
  cr_kind kind = cr_inspect(handle);
  if (kind != CR_DIRECTORY) {
    // The resolved root is a real directory; anything else replaced it.
    state = kind == CR_UNKNOWN ? CR_ROOT_UNAVAILABLE : CR_ROOT_CHANGED;
  } else {
    cr_name name = cr_handle_named(handle, root, root_chars, root_chars);
    if (name != CR_NAMED)
      state = cr_root_failure(name);
    else if (!cr_identify(handle, identity))
      state = CR_ROOT_UNAVAILABLE;
  }
  if (state != CR_PRESENT) {
    CloseHandle(handle);
    return state;
  }
  *out = handle;
  return CR_PRESENT;
}

static cr_state cr_open_root(const wchar_t *root, size_t root_chars,
                             ACCESS_MASK access, HANDLE *out,
                             cr_identity *identity) {
  return cr_open_root_shared(root, root_chars, access, CR_SHARE_ALL, out,
                             identity);
}

// Checks one opened component: never a reparse point, on the root's volume,
// a directory unless it is the file to read (`file` and `last`).
static cr_state cr_check_component(HANDLE handle, const cr_identity *root,
                                   bool last, bool file) {
  cr_kind kind = cr_inspect(handle);
  if (kind == CR_REPARSE) return CR_UNSAFE;
  if (kind == CR_UNKNOWN) return CR_IO;
  if (last && file) {
    if (kind != CR_FILE) return CR_NOT_FILE;
  } else if (kind != CR_DIRECTORY) {
    return last ? CR_NOT_DIRECTORY : CR_IO;
  }
  cr_identity identity;
  if (!cr_identify(handle, &identity)) return CR_IO;
  return cr_same_volume(&identity, root) ? CR_PRESENT : CR_UNSAFE;
}

// Opens each of `names` relative to its parent's handle, from the root's,
// never following a reparse point, checking each with cr_check_component.
// The last is opened to read (`file`) or list. `*out` is the last handle
// (the root's for no names) on CR_PRESENT, else INVALID_HANDLE_VALUE. With
// `parent_out`, the last component's parent stays open there on CR_PRESENT
// (the root's handle for one name, INVALID_HANDLE_VALUE for none); every
// other handle the walk opened is closed.
static cr_state cr_walk_keeping(nt_create_file_fn create, HANDLE root_handle,
                                const cr_identity *root,
                                const cr_string *names, size_t count,
                                bool file, HANDLE *out, HANDLE *parent_out) {
  HANDLE current = root_handle;
  *out = INVALID_HANDLE_VALUE;
  if (parent_out) *parent_out = INVALID_HANDLE_VALUE;
  for (size_t at = 0; at < count; at++) {
    bool last = at + 1 == count;
    bool keep = parent_out && last;
    ACCESS_MASK access = !last  ? FILE_TRAVERSE
                         : file ? FILE_READ_DATA
                                : CL_DIRECTORY_ACCESS;
    HANDLE child = INVALID_HANDLE_VALUE;
    NTSTATUS status =
        cr_open_child_as(create, current, &names[at], access,
                         last && file ? CR_SHARE_READ_FILE : CR_SHARE_ALL,
                         last && file ? FILE_SEQUENTIAL_ONLY : 0, &child);
    HANDLE parent = current;
    if (parent != root_handle && !keep) CloseHandle(parent);
    current = child;
    cr_state state =
        current == INVALID_HANDLE_VALUE
            ? (status >= 0 ? CR_IO : cr_open_failure(status))
            : cr_check_component(current, root, last, file);
    if (state != CR_PRESENT) {
      if (current != INVALID_HANDLE_VALUE) CloseHandle(current);
      if (keep && parent != root_handle) CloseHandle(parent);
      return state;
    }
    if (keep) *parent_out = parent;
  }
  *out = current;
  return CR_PRESENT;
}

static cr_state cr_walk(nt_create_file_fn create, HANDLE root_handle,
                        const cr_identity *root, const cr_string *names,
                        size_t count, bool file, HANDLE *out) {
  return cr_walk_keeping(create, root_handle, root, names, count, file, out,
                         NULL);
}

// Reads the file behind `file` only while it has exactly one link and is on
// the root's volume. A hard link names a file that may also live outside the
// root, so it is `unsafe-path`; the bytes always come from this handle, never
// a pathname. The link count is the protection: `file` was opened without
// FILE_SHARE_DELETE, so no name can be removed while it is open, and its one
// link is the in-root name the walk opened. Re-reading the identity after the
// read adds that no link appeared meanwhile.
static cr_state cr_read_verified(HANDLE file, const cr_identity *root,
                                 uint32_t maximum, uint8_t **data,
                                 size_t *size, cr_window *window) {
  cr_identity before, after;
  if (!cr_identify(file, &before)) return CR_IO;
  // Exactly one: a volume that reports no link counts (0 for every file)
  // fails closed rather than skipping the check.
  if (!cr_same_volume(&before, root) || before.links != 1) return CR_UNSAFE;
  if (window) window->revision.file = before;
  cr_state state = window ? cr_read_window(file, maximum, window, data, size)
                          : cr_read_all(file, maximum, data, size);
  if (state != CR_PRESENT) return state;
  // No name can go while `file` is open, so a count other than one means a
  // link was added mid-read.
  bool identified = cr_identify(file, &after);
  if (identified && cr_same_file(&before, &after) && after.links == 1)
    return CR_PRESENT;
  free(*data);
  *data = NULL;
  *size = 0;
  // A handle that no longer answers is an I/O failure, not a refusal.
  return identified ? CR_UNSAFE : CR_IO;
}

// The root handle stays open for the walk, and any per-file outcome but
// `present` is checked against it again, so a root moved mid-walk is not
// misreported as a file's absence or unsafety. A file outside the root's path
// is root-level without that check, which a root moved and back could pass.
// The walk and read below an already opened and identified root handle, which
// it always closes.
static cr_state cr_read_opened(nt_create_file_fn create, HANDLE root_handle,
                               const cr_identity *root_identity_in,
                               const wchar_t *root, size_t root_chars,
                               const wchar_t *expected, size_t expected_chars,
                               const cr_string *names, size_t count,
                               uint32_t maximum, uint8_t **data, size_t *size,
                               cr_window *window) {
  HANDLE current = INVALID_HANDLE_VALUE;
  cr_identity root_identity = *root_identity_in;
  cr_name name = CR_UNNAMED;
  cr_state state = cr_walk(create, root_handle, &root_identity, names, count,
                           true, &current);
  if (state != CR_PRESENT) goto checked;
  name = cr_handle_named(current, expected, expected_chars, root_chars);
  // The file's final path holds the root's, so `present` needs no root check.
  if (name == CR_NAMED) {
    state = cr_read_verified(current, &root_identity, maximum, data, size,
                             window);
    goto done;
  }
  state = cr_name_failure(name);
  if (state == CR_ROOT_CHANGED) goto done;
checked:
  name = cr_handle_named(root_handle, root, root_chars, root_chars);
  if (name != CR_NAMED) state = cr_root_failure(name);
done:
  if (current != INVALID_HANDLE_VALUE && current != root_handle)
    CloseHandle(current);
  CloseHandle(root_handle);
  return state;
}

static cr_state cr_read(const wchar_t *root, size_t root_chars,
                        const wchar_t *expected, size_t expected_chars,
                        const cr_string *names, size_t count,
                        uint32_t maximum, uint8_t **data, size_t *size,
                        cr_window *window) {
  nt_create_file_fn create = cr_nt_create_file();
  if (!create) return CR_IO;
  HANDLE root_handle = INVALID_HANDLE_VALUE;
  cr_identity root_identity;
  cr_state state = cr_open_root(root, root_chars, FILE_TRAVERSE, &root_handle,
                                &root_identity);
  if (state != CR_PRESENT) return state;
  return cr_read_opened(create, root_handle, &root_identity, root, root_chars,
                        expected, expected_chars, names, count, maximum, data,
                        size, window);
}

static bool cr_set_text(napi_env env, napi_value object, const char *key,
                        const char *value) {
  napi_value text;
  return napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &text) ==
             napi_ok &&
         napi_set_named_property(env, object, key, text) == napi_ok;
}

static napi_value cr_result(napi_env env, cr_state state, const uint8_t *data,
                            size_t size) {
  napi_value out, bytes;
  void *copy = NULL;
  if (napi_create_object(env, &out) != napi_ok) return NULL;
  switch (state) {
    case CR_PRESENT:
      if (!cr_set_text(env, out, "state", "present") ||
          napi_create_buffer_copy(env, size, data, &copy, &bytes) != napi_ok ||
          napi_set_named_property(env, out, "bytes", bytes) != napi_ok)
        return NULL;
      return out;
    case CR_ABSENT:
      return cr_set_text(env, out, "state", "absent") ? out : NULL;
    case CR_TOO_LARGE:
      return cr_set_text(env, out, "state", "too-large") ? out : NULL;
    case CR_ROOT_UNAVAILABLE:
      return cr_set_text(env, out, "state", "root-unavailable") ? out : NULL;
    case CR_ROOT_CHANGED:
      return cr_set_text(env, out, "state", "root-changed") ? out : NULL;
    default:
      return cr_set_text(env, out, "state", "unreadable") &&
                     cr_set_text(env, out, "reason",
                                 state == CR_UNSAFE     ? "unsafe-path"
                                 : state == CR_NOT_FILE ? "not-file"
                                                        : "io")
                 ? out
                 : NULL;
  }
}


// ---- Directory listing (CAN-9905) ----

// The most entries one listing returns; the caller's bound is at most this.
#define CL_MAX_ENTRIES 65536u
// One enumeration call's buffer: hundreds of entries at the 255-char limit.
#define CL_BUFFER_BYTES (64u * 1024u)

typedef struct {
  wchar_t *name;
  size_t length;
  cr_kind kind;
  uint64_t size;
} cl_entry;

// A directory identity as the listing reports it: volume serial, extended
// flag, file index, FileIdInfo volume and ID, packed with no padding. Only
// compared for equality, inside the daemon; never used to reopen anything.
#define CL_STAMP_BYTES (4u + 1u + 8u + 8u + 16u)

typedef struct {
  cl_entry *entries;
  size_t count;
  // More entries than the caller's bound exist; `entries` holds the first.
  bool truncated;
  // The listed handle's identity, taken before enumeration, and the identity
  // its name binds to after it; equal on CR_PRESENT.
  uint8_t identity[CL_STAMP_BYTES];
  uint8_t bound[CL_STAMP_BYTES];
} cl_listing;

static void cl_listing_free(cl_listing *listing) {
  for (size_t at = 0; at < listing->count; at++)
    free(listing->entries[at].name);
  free(listing->entries);
  memset(listing, 0, sizeof *listing);
}

// Appends one entry, growing the array geometrically up to `limit`.
static bool cl_append(cl_listing *listing, size_t *capacity, uint32_t limit,
                      const FILE_ID_BOTH_DIR_INFO *info, size_t length) {
  if (listing->count == *capacity) {
    size_t next = *capacity ? *capacity * 2 : 64;
    if (next > limit) next = limit;
    cl_entry *grown = realloc(listing->entries, next * sizeof *grown);
    if (!grown) return false;
    listing->entries = grown;
    *capacity = next;
  }
  wchar_t *name = calloc(length + 1, sizeof *name);
  if (!name) return false;
  wmemcpy(name, info->FileName, length);
  cl_entry *entry = &listing->entries[listing->count++];
  entry->name = name;
  entry->length = length;
  // A reparse point is reported as one, whatever it targets, and never sized.
  if (info->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
    entry->kind = CR_REPARSE;
  else if (info->FileAttributes & FILE_ATTRIBUTE_DIRECTORY)
    entry->kind = CR_DIRECTORY;
  else
    entry->kind = CR_FILE;
  entry->size = entry->kind == CR_FILE && info->EndOfFile.QuadPart > 0
                    ? (uint64_t)info->EndOfFile.QuadPart
                    : 0;
  return true;
}

// Enumerates the directory behind `directory` from its start, at most `limit`
// entries besides `.` and `..`; one more marks the listing truncated.
static cr_state cl_enumerate(HANDLE directory, uint32_t limit,
                             cl_listing *listing) {
  uint8_t *buffer = malloc(CL_BUFFER_BYTES);
  if (!buffer) return CR_IO;
  size_t capacity = 0;
  cr_state state = CR_PRESENT;
  FILE_INFO_BY_HANDLE_CLASS kind = FileIdBothDirectoryRestartInfo;
  for (;;) {
    if (!GetFileInformationByHandleEx(directory, kind, buffer,
                                      CL_BUFFER_BYTES)) {
      if (GetLastError() != ERROR_NO_MORE_FILES) state = CR_IO;
      break;
    }
    kind = FileIdBothDirectoryInfo;
    size_t offset = 0;
    for (;;) {
      const size_t header = offsetof(FILE_ID_BOTH_DIR_INFO, FileName);
      if (offset > CL_BUFFER_BYTES - header) {
        state = CR_IO;
        goto finished;
      }
      const FILE_ID_BOTH_DIR_INFO *info =
          (const FILE_ID_BOTH_DIR_INFO *)(buffer + offset);
      size_t bytes = info->FileNameLength;
      size_t length = bytes / sizeof(wchar_t);
      if (bytes % sizeof(wchar_t) != 0 ||
          bytes > CL_BUFFER_BYTES - header - offset || length == 0 ||
          length > CR_MAX_NAME_CHARS) {
        state = CR_IO;
        goto finished;
      }
      bool dots = (length == 1 && info->FileName[0] == L'.') ||
                  (length == 2 && info->FileName[0] == L'.' &&
                   info->FileName[1] == L'.');
      if (!dots) {
        if (listing->count == limit) {
          listing->truncated = true;
          goto finished;
        }
        if (!cl_append(listing, &capacity, limit, info, length)) {
          state = CR_IO;
          goto finished;
        }
      }
      if (info->NextEntryOffset == 0) break;
      offset += info->NextEntryOffset;
    }
  }
finished:
  free(buffer);
  if (state != CR_PRESENT) cl_listing_free(listing);
  return state;
}

static void cl_pack(uint8_t *at, const void *value, size_t bytes,
                    size_t *offset) {
  memcpy(at + *offset, value, bytes);
  *offset += bytes;
}

// Packs a directory handle's identity, or fails when the handle is a reparse
// point, is not a directory, is marked for deletion or does not answer: a
// directory the racer is deleting (the empty one Node makes before turning it
// into a junction, removed when that fails) is never listed.
static cr_state cl_stamp(HANDLE handle, uint8_t out[CL_STAMP_BYTES]) {
  cr_kind kind = cr_inspect(handle);
  if (kind == CR_REPARSE) return CR_UNSAFE;
  if (kind != CR_DIRECTORY) return CR_IO;
  FILE_STANDARD_INFO standard;
  if (!GetFileInformationByHandleEx(handle, FileStandardInfo, &standard,
                                    sizeof standard))
    return CR_IO;
  if (standard.DeletePending) return CR_UNSAFE;
  cr_identity identity;
  if (!cr_identify(handle, &identity)) return CR_IO;
  memset(out, 0, CL_STAMP_BYTES);
  size_t offset = 0;
  uint32_t serial = identity.serial;
  uint8_t extended = identity.extended ? 1 : 0;
  uint64_t volume = identity.extended ? identity.id.volume : 0;
  cl_pack(out, &serial, sizeof serial, &offset);
  cl_pack(out, &extended, sizeof extended, &offset);
  cl_pack(out, &identity.index, sizeof identity.index, &offset);
  cl_pack(out, &volume, sizeof volume, &offset);
  if (identity.extended)
    cl_pack(out, identity.id.id, sizeof identity.id.id, &offset);
  return CR_PRESENT;
}

// What the listed directory's name binds to now, packed as cl_stamp packs:
// the root reopened by its path, or the last name reopened relative to its
// parent's still-open handle, with no data access (so no share mode is
// contested) and never following a reparse point. Any failure means the name
// no longer binds to a live directory: CR_UNSAFE, CR_ROOT_CHANGED for the
// root, or CR_IO when nothing answers.
static cr_state cl_rebind(nt_create_file_fn create, const wchar_t *root,
                          size_t root_chars, HANDLE parent,
                          const cr_string *last, uint8_t out[CL_STAMP_BYTES]) {
  HANDLE handle = INVALID_HANDLE_VALUE;
  cr_state state;
  if (!last) {
    cr_identity unused;
    state = cr_open_root(root, root_chars, 0, &handle, &unused);
    if (state != CR_PRESENT) return state;
  } else {
    NTSTATUS status =
        cr_open_child_as(create, parent, last, 0, CR_SHARE_ALL, 0, &handle);
    if (handle == INVALID_HANDLE_VALUE) return status >= 0 ? CR_IO : CR_UNSAFE;
  }
  state = cl_stamp(handle, out);
  CloseHandle(handle);
  return state;
}

// Lists the directory `count` components below the root, opened as cr_read
// opens a file's ancestors (each on the root's volume). Its outcomes are
// cr_read's, but a last component that is not a directory is
// CR_NOT_DIRECTORY, and the listed handle's final path is checked both before
// and after enumeration, so a directory moved out of the root mid-listing is
// refused rather than listed. The listing is also `present` only while its
// name still binds to the directory it enumerated: the handle's identity is
// taken before enumeration and again after, and the name is then reopened
// from its parent's held handle (the root by its path) and must be that same
// directory, not deleted and not a reparse point. A directory swapped,
// removed or made again mid-listing (as when a junction replaces it) is
// CR_UNSAFE, or CR_ROOT_CHANGED for the root; it is never listed, even
// empty. Both identities go back with the listing for the caller to compare.
static cr_state cl_list(const wchar_t *root, size_t root_chars,
                        const wchar_t *expected, size_t expected_chars,
                        const cr_string *names, size_t count, uint32_t limit,
                        cl_listing *listing) {
  nt_create_file_fn create = cr_nt_create_file();
  if (!create) return CR_IO;
  HANDLE root_handle = INVALID_HANDLE_VALUE;
  HANDLE current = INVALID_HANDLE_VALUE;
  HANDLE parent = INVALID_HANDLE_VALUE;
  cr_identity root_identity;
  cr_name name = CR_UNNAMED;
  uint8_t after[CL_STAMP_BYTES];
  cr_state state = cr_open_root(root, root_chars, CL_DIRECTORY_ACCESS,
                                &root_handle, &root_identity);
  if (state != CR_PRESENT) return state;
  state = cr_walk_keeping(create, root_handle, &root_identity, names, count,
                          false, &current, &parent);
  if (state != CR_PRESENT) goto checked;
  name = cr_handle_named(current, expected, expected_chars, root_chars);
  if (name == CR_NAMED) {
    state = cl_stamp(current, listing->identity);
    if (state != CR_PRESENT) goto swapped;
    state = cl_enumerate(current, limit, listing);
    if (state != CR_PRESENT) goto checked;
    name = cr_handle_named(current, expected, expected_chars, root_chars);
    if (name == CR_NAMED) {
      state = cl_stamp(current, after);
      if (state == CR_PRESENT &&
          memcmp(after, listing->identity, CL_STAMP_BYTES) != 0)
        state = CR_UNSAFE;
      if (state == CR_PRESENT)
        state = cl_rebind(create, root, root_chars, parent,
                          count ? &names[count - 1] : NULL, listing->bound);
      if (state == CR_PRESENT &&
          memcmp(listing->bound, listing->identity, CL_STAMP_BYTES) != 0)
        state = CR_UNSAFE;
      if (state == CR_PRESENT) goto done;
      goto swapped;
    }
    cl_listing_free(listing);
  }
  // The root itself is listed with no components: any move is root-level.
  if (current == root_handle) {
    state = cr_root_failure(name);
    goto done;
  }
  state = cr_name_failure(name);
  if (state == CR_ROOT_CHANGED) goto done;
  goto checked;
swapped:
  // The listed directory itself changed under its name; for the root that is
  // root-level, as any move of it is. An unanswering handle stays io.
  if (count == 0) {
    if (state == CR_UNSAFE) state = CR_ROOT_CHANGED;
    if (state != CR_IO) goto done;
  }
checked:
  name = cr_handle_named(root_handle, root, root_chars, root_chars);
  if (name != CR_NAMED) state = cr_root_failure(name);
done:
  if (current != INVALID_HANDLE_VALUE && current != root_handle)
    CloseHandle(current);
  if (parent != INVALID_HANDLE_VALUE && parent != root_handle)
    CloseHandle(parent);
  CloseHandle(root_handle);
  if (state != CR_PRESENT) cl_listing_free(listing);
  return state;
}

static const char *cl_kind_text(cr_kind kind) {
  switch (kind) {
    case CR_DIRECTORY:
      return "directory";
    case CR_REPARSE:
      return "reparse";
    default:
      return "file";
  }
}

static napi_value cl_result(napi_env env, cr_state state,
                            const cl_listing *listing) {
  napi_value out;
  if (napi_create_object(env, &out) != napi_ok) return NULL;
  switch (state) {
    case CR_PRESENT: {
      napi_value entries, truncated;
      if (!cr_set_text(env, out, "state", "listed") ||
          napi_create_array_with_length(env, listing->count, &entries) !=
              napi_ok)
        return NULL;
      for (size_t at = 0; at < listing->count; at++) {
        const cl_entry *entry = &listing->entries[at];
        napi_value item, name, size;
        if (napi_create_object(env, &item) != napi_ok ||
            napi_create_string_utf16(env, (const char16_t *)entry->name,
                                     entry->length, &name) != napi_ok ||
            napi_set_named_property(env, item, "name", name) != napi_ok ||
            !cr_set_text(env, item, "kind", cl_kind_text(entry->kind)) ||
            napi_create_double(env, (double)entry->size, &size) != napi_ok ||
            napi_set_named_property(env, item, "size", size) != napi_ok ||
            napi_set_element(env, entries, (uint32_t)at, item) != napi_ok)
          return NULL;
      }
      napi_value identity, bound;
      if (napi_set_named_property(env, out, "entries", entries) != napi_ok ||
          napi_get_boolean(env, listing->truncated, &truncated) != napi_ok ||
          napi_set_named_property(env, out, "truncated", truncated) !=
              napi_ok ||
          napi_create_buffer_copy(env, CL_STAMP_BYTES, listing->identity,
                                  NULL, &identity) != napi_ok ||
          napi_set_named_property(env, out, "identity", identity) !=
              napi_ok ||
          napi_create_buffer_copy(env, CL_STAMP_BYTES, listing->bound, NULL,
                                  &bound) != napi_ok ||
          napi_set_named_property(env, out, "boundIdentity", bound) != napi_ok)
        return NULL;
      return out;
    }
    case CR_ABSENT:
      return cr_set_text(env, out, "state", "absent") ? out : NULL;
    case CR_ROOT_UNAVAILABLE:
      return cr_set_text(env, out, "state", "root-unavailable") ? out : NULL;
    case CR_ROOT_CHANGED:
      return cr_set_text(env, out, "state", "root-changed") ? out : NULL;
    default:
      return cr_set_text(env, out, "state", "unreadable") &&
                     cr_set_text(env, out, "reason",
                                 state == CR_UNSAFE ? "unsafe-path"
                                 : state == CR_NOT_DIRECTORY
                                     ? "not-directory"
                                     : "io")
                 ? out
                 : NULL;
  }
}

// ---- Claude worker transcript reads (CAN-9909) ----
//
// The daemon's pinned transcript reader identifies an allowed root once
// (transcriptRootIdentityAsync), then reads a transcript below it
// (readTranscriptWindowAsync) only through a root handle whose identity still
// matches that stamp. The root is opened as cr_read opens it (exact final
// path, no reparse point), so a root renamed away and replaced by another
// directory at the same path between the two calls is `root-changed`, never
// read. The walk and read are cr_read's.

// The root's identity stamp (as cl_stamp packs it), its volume and file
// index, and its creation time (FILETIME units).
static cr_state tr_identify(const wchar_t *root, size_t root_chars,
                            uint8_t stamp[CL_STAMP_BYTES],
                            cr_identity *identity, LARGE_INTEGER *created) {
  HANDLE handle = INVALID_HANDLE_VALUE;
  cr_state state =
      cr_open_root(root, root_chars, FILE_TRAVERSE, &handle, identity);
  if (state != CR_PRESENT) return state;
  state = cl_stamp(handle, stamp);
  if (state == CR_PRESENT) {
    FILE_BASIC_INFO basic;
    if (!GetFileInformationByHandleEx(handle, FileBasicInfo, &basic,
                                      sizeof basic))
      state = CR_IO;
    else
      *created = basic.CreationTime;
  }
  CloseHandle(handle);
  // A root that is no longer a plain live directory is root-level.
  return state == CR_UNSAFE ? CR_ROOT_CHANGED : state;
}

static cr_state tr_read(const wchar_t *root, size_t root_chars,
                        const wchar_t *expected, size_t expected_chars,
                        const cr_string *names, size_t count,
                        uint32_t maximum, const uint8_t stamp[CL_STAMP_BYTES],
                        uint8_t **data, size_t *size, cr_window *window) {
  nt_create_file_fn create = cr_nt_create_file();
  if (!create) return CR_IO;
  HANDLE root_handle = INVALID_HANDLE_VALUE;
  cr_identity root_identity;
  cr_state state = cr_open_root(root, root_chars, FILE_TRAVERSE, &root_handle,
                                &root_identity);
  if (state != CR_PRESENT) return state;
  uint8_t current[CL_STAMP_BYTES];
  if (cl_stamp(root_handle, current) != CR_PRESENT ||
      memcmp(current, stamp, CL_STAMP_BYTES) != 0) {
    CloseHandle(root_handle);
    return CR_ROOT_CHANGED;
  }
  return cr_read_opened(create, root_handle, &root_identity, root, root_chars,
                        expected, expected_chars, names, count, maximum, data,
                        size, window);
}

// ---- Requests ----

// A validated (root, components, bound) request. `rooted` is the root as
// GetFinalPathNameByHandleW names it and `expected` the last component's
// path; either is NULL only when memory ran out, which reads as `io`.
typedef struct {
  cr_string root;
  cr_string *names;
  size_t count;
  uint32_t bound;
  wchar_t *rooted;
  wchar_t *expected;
  size_t root_chars;
  size_t expected_chars;
  bool windowed;
  cr_window window;
} cr_request;

static void cr_request_free(cr_request *request) {
  free(request->rooted);
  free(request->expected);
  free(request->root.text);
  for (size_t at = 0; at < request->count; at++)
    free(request->names[at].text);
  free(request->names);
  memset(request, 0, sizeof *request);
}

// Validates `argv` as (root, components, bound): at least `min_count`
// components, each a valid name, whose whole `\\?\` path fits the NT limit,
// and a whole `bound` no greater than `max_bound`. Returns false,
// with no exception pending, for an invalid request; `request` is then
// still freed by cr_request_free.
static bool cr_parse(napi_env env, size_t argc, napi_value *argv,
                     uint32_t min_count, uint32_t max_bound,
                     cr_request *request) {
  bool array = false;
  uint32_t length = 0;
  double bound = -1;
  if (argc != 3 ||
      !cr_copy_string(env, argv[0], CR_MAX_ROOT_CHARS, &request->root) ||
      !cr_valid_root(&request->root) ||
      napi_is_array(env, argv[1], &array) != napi_ok || !array ||
      napi_get_array_length(env, argv[1], &length) != napi_ok ||
      length < min_count || length > CR_MAX_COMPONENTS ||
      napi_get_value_double(env, argv[2], &bound) != napi_ok ||
      !(bound >= 0) || bound > max_bound ||
      bound != (double)(uint32_t)bound)
    return false;
  request->names = calloc(length ? length : 1, sizeof *request->names);
  if (!request->names) return false;
  // `\\?\UNC\` less the root's leading `\\` is the longest prefix.
  size_t chars = 6 + request->root.length;
  for (uint32_t at = 0; at < length; at++) {
    napi_value item;
    if (napi_get_element(env, argv[1], at, &item) != napi_ok ||
        !cr_copy_string(env, item, CR_MAX_NAME_CHARS, &request->names[at]))
      return false;
    request->count = (size_t)at + 1;
    chars += request->names[at].length + 1;
    if (!cr_valid_name(&request->names[at]) || chars >= CR_MAX_PATH_CHARS)
      return false;
  }
  request->bound = (uint32_t)bound;
  request->expected =
      cr_expected_path(&request->root, request->names, request->count,
                       &request->root_chars, &request->expected_chars);
  if (request->expected)
    request->rooted = calloc(request->root_chars + 1, sizeof *request->rooted);
  if (request->rooted)
    wmemcpy(request->rooted, request->expected, request->root_chars);
  return true;
}

static cr_state cr_read_request(cr_request *request, uint8_t **data,
                                size_t *size) {
  if (!request->rooted) return CR_IO;
  return cr_read(request->rooted, request->root_chars, request->expected,
                 request->expected_chars, request->names, request->count,
                 request->bound, data, size,
                 request->windowed ? &request->window : NULL);
}

napi_value confined_read_file(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  cr_request request;
  uint8_t *data = NULL;
  size_t size = 0;
  napi_value result = NULL;
  memset(&request, 0, sizeof request);
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      !cr_parse(env, argc, argv, 1, CR_MAX_BYTES, &request)) {
    napi_throw_error(env, "ERR_CONFINED_READ_ARGUMENT",
                     "Confined read request is invalid.");
  } else {
    cr_state state = cr_read_request(&request, &data, &size);
    result = cr_result(env, state, data, size);
  }
  free(data);
  cr_request_free(&request);
  return result;
}

// ---- Asynchronous calls (CAN-9905) ----

// One queued read or listing. The request is copied on the JS thread; the
// work runs on a libuv pool thread with no napi call; the result is built
// back on the JS thread, which also frees the job.
typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  bool list;
  cr_request request;
  cr_state state;
  uint8_t *data;
  size_t size;
  cl_listing listing;
  // CAN-9909: TR_NONE, or a transcript read / root identity call.
  int transcript;
  uint8_t stamp[CL_STAMP_BYTES];
  cr_identity root_identity;
  LARGE_INTEGER created;
} cr_job;

#define TR_NONE 0
#define TR_READ 1
#define TR_IDENTIFY 2

static void cr_job_free(cr_job *job) {
  cr_request_free(&job->request);
  free(job->data);
  cl_listing_free(&job->listing);
  free(job);
}

static void cr_job_execute(napi_env env, void *data) {
  (void)env;
  cr_job *job = data;
  if (job->transcript != TR_NONE && !job->request.rooted) {
    job->state = CR_IO;
  } else if (job->transcript == TR_IDENTIFY) {
    job->state = tr_identify(job->request.rooted, job->request.root_chars,
                             job->stamp, &job->root_identity, &job->created);
  } else if (job->transcript == TR_READ) {
    job->state =
        tr_read(job->request.rooted, job->request.root_chars,
                job->request.expected, job->request.expected_chars,
                job->request.names, job->request.count, job->request.bound,
                job->stamp, &job->data, &job->size, &job->request.window);
  } else if (!job->list) {
    job->state = cr_read_request(&job->request, &job->data, &job->size);
  } else if (!job->request.rooted) {
    job->state = CR_IO;
  } else {
    job->state = cl_list(job->request.rooted, job->request.root_chars,
                         job->request.expected, job->request.expected_chars,
                         job->request.names, job->request.count,
                         job->request.bound, &job->listing);
  }
}

// Rejects with a fixed code, so a job that did not complete never leaves its
// promise pending.
static void cr_job_reject(napi_env env, napi_deferred deferred) {
  napi_value code = NULL;
  napi_value message = NULL;
  napi_value error = NULL;
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
    napi_value ignored;
    napi_get_and_clear_last_exception(env, &ignored);
  }
  if (napi_create_string_utf8(env, "ERR_CONFINED_ASYNC", NAPI_AUTO_LENGTH,
                              &code) == napi_ok &&
      napi_create_string_utf8(env, "Confined call did not complete.",
                              NAPI_AUTO_LENGTH, &message) == napi_ok &&
      napi_create_error(env, code, message, &error) == napi_ok)
    napi_reject_deferred(env, deferred, error);
}

// transcriptRootIdentityAsync's `present` result: the stamp the later read
// must match, and the volume, file index and creation time the JS reader
// compares as its pinned identity.
static napi_value tr_identity_result(napi_env env, const cr_job *job) {
  const cr_identity *id = &job->root_identity;
  uint64_t volume_id = id->extended ? id->id.volume : (uint64_t)id->serial;
  napi_value out, stamp, volume, index, created;
  if (napi_create_object(env, &out) != napi_ok ||
      !cr_set_text(env, out, "state", "present") ||
      napi_create_buffer_copy(env, CL_STAMP_BYTES, job->stamp, NULL,
                              &stamp) != napi_ok ||
      napi_set_named_property(env, out, "stamp", stamp) != napi_ok ||
      napi_create_bigint_uint64(env, volume_id, &volume) != napi_ok ||
      napi_set_named_property(env, out, "volume", volume) != napi_ok ||
      napi_create_bigint_uint64(env, id->index, &index) != napi_ok ||
      napi_set_named_property(env, out, "index", index) != napi_ok ||
      napi_create_bigint_int64(env, job->created.QuadPart, &created) !=
          napi_ok ||
      napi_set_named_property(env, out, "created", created) != napi_ok)
    return NULL;
  return out;
}

static void cr_job_complete(napi_env env, napi_status status, void *data) {
  cr_job *job = data;
  napi_value value = NULL;
  if (status == napi_ok && job->transcript == TR_IDENTIFY &&
      job->state == CR_PRESENT) {
    value = tr_identity_result(env, job);
  } else if (status == napi_ok)
    value = job->list ? cl_result(env, job->state, &job->listing)
                      : cr_result(env, job->state, job->data, job->size);
  if (value && job->request.windowed && job->state == CR_PRESENT) {
    napi_value truncated, revision, file_size;
    const cr_revision *version = &job->request.window.revision;
    if (napi_create_buffer_copy(env, sizeof *version, version, NULL,
                                &revision) != napi_ok ||
        napi_set_named_property(env, value, "revision", revision) != napi_ok ||
        napi_create_int64(env, version->size.QuadPart, &file_size) != napi_ok ||
        napi_set_named_property(env, value, "fileSize", file_size) != napi_ok ||
        napi_get_boolean(env, job->request.window.truncated, &truncated) !=
            napi_ok ||
        napi_set_named_property(env, value, "truncated", truncated) != napi_ok)
      value = NULL;
  }
  if (value)
    napi_resolve_deferred(env, job->deferred, value);
  else
    cr_job_reject(env, job->deferred);
  napi_delete_async_work(env, job->work);
  cr_job_free(job);
}

static napi_value cr_job_start(napi_env env, napi_callback_info info,
                               bool list, bool windowed) {
  size_t argc = 4;
  napi_value argv[4];
  double mode = CR_FULL;
  napi_value promise = NULL;
  napi_value name = NULL;
  cr_job *job = calloc(1, sizeof *job);
  if (!job) {
    napi_throw_error(env, "ERR_CONFINED_ASYNC",
                     "Confined call could not start.");
    return NULL;
  }
  job->list = list;
  job->state = CR_IO;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      argc != (windowed ? 4u : 3u) ||
      (windowed && (napi_get_value_double(env, argv[3], &mode) != napi_ok ||
                    (mode != CR_FULL && mode != CR_HEAD && mode != CR_TAIL))) ||
      !cr_parse(env, 3, argv, list ? 0 : 1,
                list ? CL_MAX_ENTRIES : CR_MAX_BYTES, &job->request)) {
    cr_job_free(job);
    if (list)
      napi_throw_error(env, "ERR_CONFINED_LIST_ARGUMENT",
                       "Confined listing request is invalid.");
    else
      napi_throw_error(env, "ERR_CONFINED_READ_ARGUMENT",
                       "Confined read request is invalid.");
    return NULL;
  }
  job->request.windowed = windowed;
  job->request.window.mode = (cr_mode)(int)mode;
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok) {
    cr_job_free(job);
    napi_throw_error(env, "ERR_CONFINED_ASYNC",
                     "Confined call could not start.");
    return NULL;
  }
  if (napi_create_string_utf8(
          env, list ? "listConfinedDirectory" : "readConfinedFileAsync",
          NAPI_AUTO_LENGTH, &name) == napi_ok &&
      napi_create_async_work(env, NULL, name, cr_job_execute,
                             cr_job_complete, job, &job->work) == napi_ok) {
    if (napi_queue_async_work(env, job->work) == napi_ok) return promise;
    napi_delete_async_work(env, job->work);
  }
  // The promise exists, so it is rejected rather than left pending.
  cr_job_reject(env, job->deferred);
  cr_job_free(job);
  return promise;
}

napi_value confined_read_file_async(napi_env env, napi_callback_info info) {
  return cr_job_start(env, info, false, false);
}

napi_value confined_read_window_async(napi_env env, napi_callback_info info) {
  return cr_job_start(env, info, false, true);
}

napi_value confined_list_directory(napi_env env, napi_callback_info info) {
  return cr_job_start(env, info, true, false);
}

// transcriptRootIdentityAsync(root, [], 0) and
// readTranscriptWindowAsync(root, components, maxBytes, stamp) (CAN-9909).
static napi_value tr_job_start(napi_env env, napi_callback_info info,
                               int kind) {
  size_t argc = 4;
  napi_value argv[4];
  napi_value promise = NULL;
  napi_value name = NULL;
  bool is_buffer = false;
  void *stamp = NULL;
  size_t stamp_length = 0;
  bool is_read = kind == TR_READ;
  cr_job *job = calloc(1, sizeof *job);
  if (!job) {
    napi_throw_error(env, "ERR_CONFINED_ASYNC",
                     "Confined call could not start.");
    return NULL;
  }
  job->transcript = kind;
  job->state = CR_IO;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      argc != (is_read ? 4u : 3u) ||
      !cr_parse(env, 3, argv, is_read ? 1 : 0, is_read ? CR_MAX_BYTES : 0,
                &job->request) ||
      (!is_read && job->request.count != 0) ||
      (is_read && (napi_is_buffer(env, argv[3], &is_buffer) != napi_ok ||
                !is_buffer ||
                napi_get_buffer_info(env, argv[3], &stamp, &stamp_length) !=
                    napi_ok ||
                !stamp || stamp_length != CL_STAMP_BYTES))) {
    cr_job_free(job);
    napi_throw_error(env, "ERR_CONFINED_READ_ARGUMENT",
                     "Transcript read request is invalid.");
    return NULL;
  }
  if (is_read) {
    memcpy(job->stamp, stamp, CL_STAMP_BYTES);
    job->request.windowed = true;
    job->request.window.mode = CR_FULL;
  }
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok) {
    cr_job_free(job);
    napi_throw_error(env, "ERR_CONFINED_ASYNC",
                     "Confined call could not start.");
    return NULL;
  }
  if (napi_create_string_utf8(env,
                              is_read ? "readTranscriptWindowAsync"
                                   : "transcriptRootIdentityAsync",
                              NAPI_AUTO_LENGTH, &name) == napi_ok &&
      napi_create_async_work(env, NULL, name, cr_job_execute,
                             cr_job_complete, job, &job->work) == napi_ok) {
    if (napi_queue_async_work(env, job->work) == napi_ok) return promise;
    napi_delete_async_work(env, job->work);
  }
  cr_job_reject(env, job->deferred);
  cr_job_free(job);
  return promise;
}

napi_value transcript_root_identity_async(napi_env env,
                                          napi_callback_info info) {
  return tr_job_start(env, info, TR_IDENTIFY);
}

napi_value read_transcript_window_async(napi_env env,
                                        napi_callback_info info) {
  return tr_job_start(env, info, TR_READ);
}

// ---- Handle-relative regular file unlink & rename (CAN-9905) ----

#define CR_FOLDER_CHANGED "ERR_MEMORY_FOLDER_CHANGED"
#define CR_FOLDER_COMMIT "ERR_MEMORY_FOLDER_COMMIT"
// NT FileInformationClass values for NtSetInformationFile:
// FileRenameInformation (10) and FileRenameInformationEx (65).
// Renames MUST go through NtSetInformationFile with the verified parent
// directory HANDLE as RootDirectory: kernel32's SetFileInformationByHandle
// treats a relative FileName as a Win32 path against the process's current
// working directory instead of resolving relative to RootDirectory.
#define CR_NT_FILE_RENAME_INFORMATION 10u
#define CR_NT_FILE_RENAME_INFORMATION_EX 65u
#define CR_RENAME_REPLACE_IF_EXISTS 0x1u
#define CR_RENAME_POSIX_SEMANTICS 0x2u
#define CR_RENAME_IGNORE_READONLY_ATTRIBUTE 0x40u

typedef struct {
  ULONG flags;
  HANDLE root;
  ULONG length;
  WCHAR name[CR_MAX_NAME_CHARS + 1];
} cr_rename_ex_info;

typedef struct {
  BOOLEAN replace;
  HANDLE root;
  ULONG length;
  WCHAR name[CR_MAX_NAME_CHARS + 1];
} cr_rename_info;

static bool cr_copy_utf8(napi_env env, napi_value value, char *out,
                         size_t capacity) {
  napi_valuetype type;
  size_t length = 0;
  size_t copied = 0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string ||
      napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok ||
      length == 0 || length >= capacity ||
      napi_get_value_string_utf8(env, value, out, capacity, &copied) !=
          napi_ok ||
      copied != length || strlen(out) != length)
    return false;
  return true;
}

static bool cr_copy_components(napi_env env, napi_value array_value,
                               const cr_string *root, cr_string **out_names,
                               size_t *out_count) {
  bool is_array = false;
  uint32_t length = 0;
  if (napi_is_array(env, array_value, &is_array) != napi_ok || !is_array ||
      napi_get_array_length(env, array_value, &length) != napi_ok ||
      length < 1 || length > CR_MAX_COMPONENTS)
    return false;
  cr_string *names = calloc(length, sizeof *names);
  if (!names) return false;
  size_t chars = root->length + 8;
  size_t copied = 0;
  for (uint32_t at = 0; at < length; at++) {
    napi_value item;
    if (napi_get_element(env, array_value, at, &item) != napi_ok ||
        !cr_copy_string(env, item, CR_MAX_NAME_CHARS, &names[at])) {
      for (size_t i = 0; i < copied; i++) free(names[i].text);
      free(names);
      return false;
    }
    copied = (size_t)at + 1;
    chars += names[at].length + 1;
    if (!cr_valid_name(&names[at]) || chars >= CR_MAX_PATH_CHARS) {
      for (size_t i = 0; i < copied; i++) free(names[i].text);
      free(names);
      return false;
    }
  }
  *out_names = names;
  *out_count = copied;
  return true;
}

static bool cr_identity_matches(const cr_identity *identity,
                                const char *expected) {
  char observed[64];
  int written = snprintf(observed, sizeof observed, "%lu:%llu",
                         (unsigned long)identity->serial,
                         (unsigned long long)identity->index);
  return written > 0 && (size_t)written < sizeof observed &&
         strcmp(observed, expected) == 0;
}

static const char *cr_win32_unlink_code(DWORD error) {
  if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND)
    return "ENOENT";
  if (error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION)
    return "EBUSY";
  if (error == ERROR_ACCESS_DENIED) return "EACCES";
  if (error == ERROR_WRITE_PROTECT) return "EROFS";
  return "EIO";
}

static const char *cr_nt_unlink_code(NTSTATUS status) {
  cr_state open_state = cr_open_failure(status);
  if (open_state == CR_ABSENT) return "ENOENT";
  if (open_state == CR_UNSAFE) return CR_FOLDER_CHANGED;
  if ((ULONG)status == CR_STATUS_SHARING_VIOLATION) return "EBUSY";
  if ((ULONG)status == CR_STATUS_ACCESS_DENIED) return "EACCES";
  return "EIO";
}

static bool cr_clear_readonly_if_needed(HANDLE file_handle) {
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(file_handle, &info)) return false;
  if ((info.dwFileAttributes & FILE_ATTRIBUTE_READONLY) == 0) return true;
  FILE_BASIC_INFO basic;
  memset(&basic, 0, sizeof basic);
  DWORD updated = info.dwFileAttributes & ~(DWORD)FILE_ATTRIBUTE_READONLY;
  basic.FileAttributes = updated ? updated : FILE_ATTRIBUTE_NORMAL;
  return SetFileInformationByHandle(file_handle, FileBasicInfo, &basic,
                                    sizeof basic) != 0;
}

static bool cr_rename_ex_unsupported_status(NTSTATUS status) {
  ULONG code = (ULONG)status;
  return code == CR_STATUS_INVALID_PARAMETER ||
         code == CR_STATUS_NOT_SUPPORTED ||
         code == CR_STATUS_INVALID_DEVICE_REQUEST ||
         code == CR_STATUS_INVALID_INFO_CLASS;
}

// `replace` false (CAN-9912): a target the caller checked "absent" is never
// replaced; a name created there after the check fails the rename
// (STATUS_OBJECT_NAME_COLLISION, EEXIST) instead of being overwritten.
static bool cr_rename_handle_to_parent(HANDLE file_handle,
                                       HANDLE to_parent_handle,
                                       const cr_string *leaf, bool replace) {
  if (leaf->length == 0 || leaf->length > CR_MAX_NAME_CHARS) {
    SetLastError(ERROR_INVALID_PARAMETER);
    return false;
  }
  nt_set_information_file_fn set_info = cr_nt_set_information_file();
  if (!set_info) {
    SetLastError(ERROR_PROC_NOT_FOUND);
    return false;
  }
  size_t leaf_bytes = leaf->length * sizeof(wchar_t);
  cr_rename_ex_info ex;
  memset(&ex, 0, sizeof ex);
  ex.flags = (replace ? CR_RENAME_REPLACE_IF_EXISTS : 0) |
             CR_RENAME_POSIX_SEMANTICS | CR_RENAME_IGNORE_READONLY_ATTRIBUTE;
  ex.root = to_parent_handle;
  ex.length = (ULONG)leaf_bytes;
  wmemcpy(ex.name, leaf->text, leaf->length);
  IO_STATUS_BLOCK io;
  memset(&io, 0, sizeof io);
  NTSTATUS status = set_info(
      file_handle, &io, &ex,
      (ULONG)(offsetof(cr_rename_ex_info, name) + leaf_bytes + sizeof(wchar_t)),
      CR_NT_FILE_RENAME_INFORMATION_EX);
  if (status >= 0) return true;
  if (!cr_rename_ex_unsupported_status(status)) {
    SetLastError(cr_ntstatus_to_win32(status));
    return false;
  }
  cr_rename_info basic;
  memset(&basic, 0, sizeof basic);
  basic.replace = replace ? TRUE : FALSE;
  basic.root = to_parent_handle;
  basic.length = (ULONG)leaf_bytes;
  wmemcpy(basic.name, leaf->text, leaf->length);
  memset(&io, 0, sizeof io);
  status = set_info(
      file_handle, &io, &basic,
      (ULONG)(offsetof(cr_rename_info, name) + leaf_bytes + sizeof(wchar_t)),
      CR_NT_FILE_RENAME_INFORMATION);
  if (status < 0) {
    SetLastError(cr_ntstatus_to_win32(status));
    return false;
  }
  return true;
}

// The token user alone, full control, protected from inheritance and
// inherited by children (CAN-9912 private rollback staging). LocalFree it.
static PSECURITY_DESCRIPTOR cr_private_directory_descriptor(void) {
  HANDLE token = NULL;
  union {
    TOKEN_USER user;
    BYTE bytes[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
  } info;
  DWORD size = 0;
  LPWSTR sid = NULL;
  bool ok = OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) &&
            GetTokenInformation(token, TokenUser, &info, (DWORD)sizeof info,
                                &size) &&
            ConvertSidToStringSidW(info.user.User.Sid, &sid);
  if (token) CloseHandle(token);
  wchar_t sddl[512];
  ok = ok && swprintf(sddl, sizeof sddl / sizeof *sddl,
                      L"O:%lsD:P(A;OICI;FA;;;%ls)", sid, sid) > 0;
  if (sid) LocalFree(sid);
  PSECURITY_DESCRIPTOR descriptor = NULL;
  if (!ok || !ConvertStringSecurityDescriptorToSecurityDescriptorW(
                 sddl, SDDL_REVISION_1, &descriptor, NULL))
    return NULL;
  return descriptor;
}

// "mkdir": creates `name` as a directory relative to the checked parent
// handle with the private descriptor above; never opens an existing name
// (FILE_CREATE: STATUS_OBJECT_NAME_COLLISION is EEXIST).
static const char *cr_make_private_directory(nt_create_file_fn create,
                                             HANDLE parent,
                                             const cr_string *name) {
  PSECURITY_DESCRIPTOR descriptor = cr_private_directory_descriptor();
  if (!descriptor) return "EIO";
  UNICODE_STRING object_name;
  object_name.Buffer = name->text;
  object_name.Length = (USHORT)(name->length * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes;
  memset(&attributes, 0, sizeof attributes);
  attributes.Length = sizeof attributes;
  attributes.RootDirectory = parent;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  attributes.SecurityDescriptor = descriptor;
  IO_STATUS_BLOCK io;
  memset(&io, 0, sizeof io);
  HANDLE handle = NULL;
  NTSTATUS status = create(
      &handle, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
      &attributes, &io, NULL, FILE_ATTRIBUTE_NORMAL, CR_SHARE_ALL, FILE_CREATE,
      FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT |
          FILE_SYNCHRONOUS_IO_NONALERT,
      NULL, 0);
  LocalFree(descriptor);
  if (status >= 0 && handle) {
    CloseHandle(handle);
    return NULL;
  }
  if ((ULONG)status == CR_STATUS_OBJECT_NAME_COLLISION) return "EEXIST";
  return status >= 0 ? "EIO" : cr_nt_unlink_code(status);
}

// "rmdir": removes `name` relative to the checked parent handle only while
// it is still a plain directory (never a junction or link: opened with
// FILE_OPEN_REPARSE_POINT and refused unless CR_DIRECTORY) whose identity is
// `entry_id`; a non-empty directory is refused, never emptied.
static const char *cr_remove_private_directory(
    nt_create_file_fn create, const cr_identity *root_identity, HANDLE parent, const cr_string *name,
    const wchar_t *expected, size_t expected_chars, size_t root_chars,
    const char *entry_id) {
  HANDLE handle = INVALID_HANDLE_VALUE;
  NTSTATUS status = cr_open_child_as(create, parent, name, DELETE,
                                     CR_SHARE_READ_FILE, FILE_DIRECTORY_FILE,
                                     &handle);
  if (handle == INVALID_HANDLE_VALUE)
    return status >= 0 ? "EIO" : cr_nt_unlink_code(status);
  const char *code = CR_FOLDER_CHANGED;
  cr_identity identity;
  if (cr_inspect(handle) == CR_DIRECTORY &&
      cr_handle_named(handle, expected, expected_chars, root_chars) ==
          CR_NAMED &&
      cr_identify(handle, &identity) &&
      cr_same_volume(&identity, root_identity) &&
      cr_identity_matches(&identity, entry_id)) {
    FILE_DISPOSITION_INFO disposition = {TRUE};
    if (SetFileInformationByHandle(handle, FileDispositionInfo, &disposition,
                                   sizeof disposition)) {
      code = NULL;
    } else {
      DWORD error = GetLastError();
      code = error == ERROR_DIR_NOT_EMPTY ? CR_FOLDER_CHANGED
                                          : cr_win32_unlink_code(error);
    }
  }
  CloseHandle(handle);
  return code;
}

// folderEntryCommit("unlink", anchor, fromComponents, fromFolder, fromEntry)
// folderEntryCommit("rename", anchor, fromComponents, fromFolder, fromEntry,
//                   toComponents, toFolder, toEntry):
// opens `anchor` and walks every parent component via NtCreateFile with
// FILE_OPEN_REPARSE_POINT, verifies the parent handle's path and
// `<volumeSerial>:<fileIndex>` identity, opens the source leaf relative to its
// parent handle without FILE_SHARE_DELETE, verifies the leaf is a single-link
// regular file matching `fromEntry` and its expected in-root path, and either
// marks it for deletion (FileDispositionInfo) or atomically renames it into
// the verified destination parent handle via NtSetInformationFile
// (FileRenameInformationEx / FileRenameInformation).
napi_value confined_folder_entry_commit(napi_env env, napi_callback_info info) {
  size_t argc = 8;
  napi_value argv[8];
  char operation[16] = {0};
  char from_folder[64] = {0};
  char from_entry[64] = {0};
  char to_folder[64] = {0};
  char to_entry[64] = {0};
  cr_string root = {NULL, 0};
  cr_string *names = NULL;
  size_t count = 0;
  cr_string *to_names = NULL;
  size_t to_count = 0;
  wchar_t *parent_expected = NULL;
  wchar_t *file_expected = NULL;
  wchar_t *to_parent_expected = NULL;
  wchar_t *to_file_expected = NULL;
  wchar_t *rooted = NULL;
  HANDLE root_handle = INVALID_HANDLE_VALUE;
  HANDLE parent_handle = INVALID_HANDLE_VALUE;
  HANDLE to_parent_handle = INVALID_HANDLE_VALUE;
  HANDLE file_handle = INVALID_HANDLE_VALUE;
  HANDLE dest_handle = INVALID_HANDLE_VALUE;
  const char *code = CR_FOLDER_COMMIT;

  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      (argc != 5 && argc != 8))
    goto done;
  if (!cr_copy_utf8(env, argv[0], operation, sizeof operation)) goto done;
  bool removal = strcmp(operation, "unlink") == 0;
  bool renaming = strcmp(operation, "rename") == 0;
  bool making = strcmp(operation, "mkdir") == 0;
  bool unmaking = strcmp(operation, "rmdir") == 0;
  if (removal || making || unmaking ? argc != 5 : !renaming || argc != 8)
    goto done;

  if (!cr_copy_string(env, argv[1], CR_MAX_ROOT_CHARS, &root) ||
      !cr_valid_root(&root) ||
      !cr_copy_utf8(env, argv[3], from_folder, sizeof from_folder) ||
      !cr_copy_utf8(env, argv[4], from_entry, sizeof from_entry) ||
      (strcmp(from_entry, "absent") == 0) != making ||
      !cr_copy_components(env, argv[2], &root, &names, &count))
    goto done;

  if (renaming) {
    if (!cr_copy_utf8(env, argv[6], to_folder, sizeof to_folder) ||
        !cr_copy_utf8(env, argv[7], to_entry, sizeof to_entry) ||
        !cr_copy_components(env, argv[5], &root, &to_names, &to_count))
      goto done;
  }

  size_t root_chars = 0;
  size_t parent_expected_chars = 0;
  size_t file_root_chars = 0;
  size_t file_expected_chars = 0;
  size_t to_parent_root_chars = 0;
  size_t to_parent_expected_chars = 0;
  size_t to_file_root_chars = 0;
  size_t to_file_expected_chars = 0;
  parent_expected = cr_expected_path(&root, names, count - 1, &root_chars,
                                     &parent_expected_chars);
  file_expected = cr_expected_path(&root, names, count, &file_root_chars,
                                   &file_expected_chars);
  if (parent_expected) rooted = calloc(root_chars + 1, sizeof *rooted);
  if (!parent_expected || !file_expected || !rooted ||
      file_root_chars != root_chars) {
    code = "EIO";
    goto done;
  }
  wmemcpy(rooted, parent_expected, root_chars);

  if (renaming) {
    to_parent_expected = cr_expected_path(&root, to_names, to_count - 1,
                                          &to_parent_root_chars,
                                          &to_parent_expected_chars);
    to_file_expected = cr_expected_path(
        &root, to_names, to_count, &to_file_root_chars, &to_file_expected_chars);
    if (!to_parent_expected || !to_file_expected ||
        to_parent_root_chars != root_chars || to_file_root_chars != root_chars) {
      code = "EIO";
      goto done;
    }
  }

  nt_create_file_fn create = cr_nt_create_file();
  if (!create) {
    code = "EIO";
    goto done;
  }

  cr_identity root_identity;
  cr_state root_state = cr_open_root(rooted, root_chars, FILE_TRAVERSE,
                                     &root_handle, &root_identity);
  if (root_state != CR_PRESENT) {
    DWORD err = GetLastError();
    if (root_state == CR_ROOT_UNAVAILABLE) {
      if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
        code = "ENOENT";
      } else if (err == ERROR_SHARING_VIOLATION ||
                 err == ERROR_LOCK_VIOLATION) {
        code = "EBUSY";
      } else {
        code = CR_FOLDER_CHANGED;
      }
    } else {
      code = CR_FOLDER_CHANGED;
    }
    goto done;
  }

  cr_state walk_state =
      cr_walk(create, root_handle, &root_identity, names, count - 1, false,
              &parent_handle);
  if (walk_state != CR_PRESENT) {
    code = walk_state == CR_ABSENT ? "ENOENT" : CR_FOLDER_CHANGED;
    goto done;
  }

  cr_identity parent_identity;
  if (cr_handle_named(parent_handle, parent_expected, parent_expected_chars,
                      root_chars) != CR_NAMED ||
      !cr_identify(parent_handle, &parent_identity) ||
      !cr_same_volume(&parent_identity, &root_identity) ||
      !cr_identity_matches(&parent_identity, from_folder)) {
    code = CR_FOLDER_CHANGED;
    goto done;
  }

  if (renaming) {
    cr_state to_walk_state =
        cr_walk(create, root_handle, &root_identity, to_names, to_count - 1,
                false, &to_parent_handle);
    if (to_walk_state != CR_PRESENT) {
      code = to_walk_state == CR_ABSENT ? "ENOENT" : CR_FOLDER_CHANGED;
      goto done;
    }
    cr_identity to_parent_identity;
    if (cr_handle_named(to_parent_handle, to_parent_expected,
                        to_parent_expected_chars, root_chars) != CR_NAMED ||
        !cr_identify(to_parent_handle, &to_parent_identity) ||
        !cr_same_volume(&to_parent_identity, &root_identity) ||
        !cr_identity_matches(&to_parent_identity, to_folder)) {
      code = CR_FOLDER_CHANGED;
      goto done;
    }
  }

  if (making || unmaking) {
    code = making ? cr_make_private_directory(create, parent_handle,
                                              &names[count - 1])
                  : cr_remove_private_directory(
                        create, &root_identity, parent_handle,
                        &names[count - 1], file_expected, file_expected_chars,
                        root_chars, from_entry);
    goto done;
  }

  NTSTATUS status = cr_open_child_as(
      create, parent_handle, &names[count - 1], DELETE | FILE_WRITE_ATTRIBUTES,
      CR_SHARE_READ_FILE, 0, &file_handle);
  if (file_handle == INVALID_HANDLE_VALUE) {
    code = status >= 0 ? "EIO" : cr_nt_unlink_code(status);
    goto done;
  }

  cr_identity file_identity;
  if (cr_check_component(file_handle, &root_identity, true, true) !=
          CR_PRESENT ||
      cr_handle_named(file_handle, file_expected, file_expected_chars,
                      root_chars) != CR_NAMED ||
      !cr_identify(file_handle, &file_identity) || file_identity.links != 1 ||
      !cr_identity_matches(&file_identity, from_entry) ||
      cr_handle_named(parent_handle, parent_expected, parent_expected_chars,
                      root_chars) != CR_NAMED ||
      cr_handle_named(root_handle, rooted, root_chars, root_chars) !=
          CR_NAMED) {
    code = CR_FOLDER_CHANGED;
    goto done;
  }

  if (removal) {
    if (!cr_clear_readonly_if_needed(file_handle)) {
      code = cr_win32_unlink_code(GetLastError());
      goto done;
    }
    FILE_DISPOSITION_INFO disposition = {TRUE};
    if (!SetFileInformationByHandle(file_handle, FileDispositionInfo,
                                    &disposition, sizeof disposition)) {
      code = cr_win32_unlink_code(GetLastError());
      goto done;
    }
    code = NULL;
    goto done;
  }

  bool expect_absent = strcmp(to_entry, "absent") == 0;
  NTSTATUS dest_status =
      cr_open_child_as(create, to_parent_handle, &to_names[to_count - 1], 0,
                       CR_SHARE_ALL, 0, &dest_handle);
  if (dest_handle == INVALID_HANDLE_VALUE) {
    if (dest_status < 0 && cr_open_failure(dest_status) == CR_ABSENT) {
      if (!expect_absent) {
        code = CR_FOLDER_CHANGED;
        goto done;
      }
    } else {
      code = dest_status >= 0 ? "EIO" : cr_nt_unlink_code(dest_status);
      goto done;
    }
  } else {
    if (expect_absent) {
      code = "EEXIST";
      goto done;
    }
    cr_identity dest_identity;
    if (cr_check_component(dest_handle, &root_identity, true, true) !=
            CR_PRESENT ||
        cr_handle_named(dest_handle, to_file_expected, to_file_expected_chars,
                        root_chars) != CR_NAMED ||
        !cr_identify(dest_handle, &dest_identity) ||
        dest_identity.links != 1 ||
        !cr_identity_matches(&dest_identity, to_entry)) {
      code = CR_FOLDER_CHANGED;
      goto done;
    }
    CloseHandle(dest_handle);
    dest_handle = INVALID_HANDLE_VALUE;
  }

  if (cr_handle_named(to_parent_handle, to_parent_expected,
                      to_parent_expected_chars, root_chars) != CR_NAMED ||
      cr_handle_named(root_handle, rooted, root_chars, root_chars) !=
          CR_NAMED) {
    code = CR_FOLDER_CHANGED;
    goto done;
  }

  if (!cr_rename_handle_to_parent(file_handle, to_parent_handle,
                                  &to_names[to_count - 1], !expect_absent)) {
    DWORD rename_error = GetLastError();
    code = rename_error == ERROR_ALREADY_EXISTS ||
                   rename_error == ERROR_FILE_EXISTS
               ? "EEXIST"
               : cr_win32_unlink_code(rename_error);
    goto done;
  }
  code = NULL;

done:
  if (dest_handle != INVALID_HANDLE_VALUE) CloseHandle(dest_handle);
  if (file_handle != INVALID_HANDLE_VALUE) CloseHandle(file_handle);
  if (to_parent_handle != INVALID_HANDLE_VALUE &&
      to_parent_handle != root_handle)
    CloseHandle(to_parent_handle);
  if (parent_handle != INVALID_HANDLE_VALUE && parent_handle != root_handle)
    CloseHandle(parent_handle);
  if (root_handle != INVALID_HANDLE_VALUE) CloseHandle(root_handle);
  free(rooted);
  free(to_file_expected);
  free(to_parent_expected);
  free(file_expected);
  free(parent_expected);
  if (to_names) {
    for (size_t at = 0; at < to_count; at++) free(to_names[at].text);
    free(to_names);
  }
  if (names) {
    for (size_t at = 0; at < count; at++) free(names[at].text);
    free(names);
  }
  free(root.text);
  if (code) {
    napi_throw_error(env, code, "Memory folder commit refused.");
    return NULL;
  }
  napi_value ok = NULL;
  return napi_get_boolean(env, true, &ok) == napi_ok ? ok : NULL;
}

#define CR_FILE_DISPOSITION_INFO_EX ((FILE_INFO_BY_HANDLE_CLASS)21)
// FILE_DISPOSITION_FLAG_DELETE | _POSIX_SEMANTICS | _IGNORE_READONLY_ATTRIBUTE
#define CR_DISPOSITION_EX_FLAGS 0x13UL

// folderEntryUnlink(root, components, folder, entry) (CAN-9912): the
// "unlink" walk above, but the leaf may be any name except a plain
// directory: a file with more than one link, a symlink, a junction or a
// directory symlink (opened with FILE_OPEN_REPARSE_POINT, so the link itself
// goes and never its target). A missing folder is a changed one; a missing
// leaf is ENOENT.
napi_value confined_folder_entry_unlink(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  char folder_id[64] = {0};
  char entry_id[64] = {0};
  cr_string root = {NULL, 0};
  cr_string *names = NULL;
  size_t count = 0;
  wchar_t *parent_expected = NULL;
  wchar_t *file_expected = NULL;
  wchar_t *rooted = NULL;
  HANDLE root_handle = INVALID_HANDLE_VALUE;
  HANDLE parent_handle = INVALID_HANDLE_VALUE;
  HANDLE file_handle = INVALID_HANDLE_VALUE;
  const char *code = CR_FOLDER_COMMIT;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      argc != 4 || !cr_copy_string(env, argv[0], CR_MAX_ROOT_CHARS, &root) ||
      !cr_valid_root(&root) ||
      !cr_copy_utf8(env, argv[2], folder_id, sizeof folder_id) ||
      !cr_copy_utf8(env, argv[3], entry_id, sizeof entry_id) ||
      strcmp(entry_id, "absent") == 0 ||
      !cr_copy_components(env, argv[1], &root, &names, &count))
    goto done;
  size_t root_chars = 0, parent_chars = 0, file_root_chars = 0, file_chars = 0;
  parent_expected =
      cr_expected_path(&root, names, count - 1, &root_chars, &parent_chars);
  file_expected =
      cr_expected_path(&root, names, count, &file_root_chars, &file_chars);
  if (parent_expected) rooted = calloc(root_chars + 1, sizeof *rooted);
  nt_create_file_fn create = cr_nt_create_file();
  code = "EIO";
  if (!parent_expected || !file_expected || !rooted || !create ||
      file_root_chars != root_chars)
    goto done;
  wmemcpy(rooted, parent_expected, root_chars);
  code = CR_FOLDER_CHANGED;
  cr_identity root_identity, parent_identity, file_identity;
  if (cr_open_root(rooted, root_chars, FILE_TRAVERSE, &root_handle,
                   &root_identity) != CR_PRESENT ||
      cr_walk(create, root_handle, &root_identity, names, count - 1, false,
              &parent_handle) != CR_PRESENT ||
      cr_handle_named(parent_handle, parent_expected, parent_chars,
                      root_chars) != CR_NAMED ||
      !cr_identify(parent_handle, &parent_identity) ||
      !cr_same_volume(&parent_identity, &root_identity) ||
      !cr_identity_matches(&parent_identity, folder_id))
    goto done;
  NTSTATUS status = cr_open_child_as(
      create, parent_handle, &names[count - 1], DELETE | FILE_WRITE_ATTRIBUTES,
      CR_SHARE_READ_FILE, 0, &file_handle);
  if (file_handle == INVALID_HANDLE_VALUE) {
    code = status >= 0 ? "EIO" : cr_nt_unlink_code(status);
    goto done;
  }
  cr_kind kind = cr_inspect(file_handle);
  if (kind == CR_UNKNOWN || kind == CR_DIRECTORY ||
      cr_handle_named(file_handle, file_expected, file_chars, root_chars) !=
          CR_NAMED ||
      !cr_identify(file_handle, &file_identity) ||
      !cr_same_volume(&file_identity, &root_identity) ||
      !cr_identity_matches(&file_identity, entry_id) ||
      cr_handle_named(parent_handle, parent_expected, parent_chars,
                      root_chars) != CR_NAMED ||
      cr_handle_named(root_handle, rooted, root_chars, root_chars) != CR_NAMED)
    goto done;
  // POSIX semantics drop the name now and ignore read-only; a file system
  // without them takes the read-only clear and plain disposition, as libuv.
  ULONG flags = CR_DISPOSITION_EX_FLAGS;
  if (!SetFileInformationByHandle(file_handle, CR_FILE_DISPOSITION_INFO_EX,
                                  &flags, sizeof flags)) {
    DWORD error = GetLastError();
    FILE_DISPOSITION_INFO disposition = {TRUE};
    if (error == ERROR_INVALID_PARAMETER || error == ERROR_NOT_SUPPORTED ||
        error == ERROR_INVALID_FUNCTION)
      error = cr_clear_readonly_if_needed(file_handle) &&
                      SetFileInformationByHandle(file_handle,
                                                 FileDispositionInfo,
                                                 &disposition,
                                                 sizeof disposition)
                  ? ERROR_SUCCESS
                  : GetLastError();
    if (error != ERROR_SUCCESS) {
      code = cr_win32_unlink_code(error);
      goto done;
    }
  }
  code = NULL;
done:
  if (file_handle != INVALID_HANDLE_VALUE) CloseHandle(file_handle);
  if (parent_handle != INVALID_HANDLE_VALUE && parent_handle != root_handle)
    CloseHandle(parent_handle);
  if (root_handle != INVALID_HANDLE_VALUE) CloseHandle(root_handle);
  free(rooted);
  free(file_expected);
  free(parent_expected);
  if (names) {
    for (size_t at = 0; at < count; at++) free(names[at].text);
    free(names);
  }
  free(root.text);
  if (code) {
    napi_throw_error(env, code, "Memory folder commit refused.");
    return NULL;
  }
  napi_value ok = NULL;
  return napi_get_boolean(env, true, &ok) == napi_ok ? ok : NULL;
}

#define CR_WRITE_MAX_SEGMENTS 64
// 32 MiB: the largest store a caller persists (script-actions, CAN-9910).
#define CR_WRITE_MAX_BYTES (32u * 1024u * 1024u)

static NTSTATUS cr_create_child_as(nt_create_file_fn create, HANDLE parent,
                                   const cr_string *name, ACCESS_MASK access,
                                   ULONG file_attributes, ULONG share,
                                   ULONG options, HANDLE *out) {
  UNICODE_STRING object_name;
  object_name.Buffer = name->text;
  object_name.Length = (USHORT)(name->length * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes;
  memset(&attributes, 0, sizeof attributes);
  attributes.Length = sizeof attributes;
  attributes.RootDirectory = parent;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  IO_STATUS_BLOCK io;
  memset(&io, 0, sizeof io);
  HANDLE handle = NULL;
  NTSTATUS status = create(
      &handle, access | FILE_READ_ATTRIBUTES | SYNCHRONIZE, &attributes, &io,
      NULL, file_attributes, share, FILE_CREATE,
      FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | options, NULL,
      0);
  *out = status >= 0 && handle ? handle : INVALID_HANDLE_VALUE;
  return status;
}

static bool cr_copy_directory_segments(napi_env env, napi_value array_value,
                                       const cr_string *root,
                                       cr_string **out_names,
                                       size_t *out_count) {
  bool is_array = false;
  uint32_t length = 0;
  if (napi_is_array(env, array_value, &is_array) != napi_ok || !is_array ||
      napi_get_array_length(env, array_value, &length) != napi_ok ||
      length > CR_WRITE_MAX_SEGMENTS)
    return false;
  if (length == 0) {
    *out_names = NULL;
    *out_count = 0;
    return true;
  }
  cr_string *names = calloc(length, sizeof *names);
  if (!names) return false;
  size_t chars = root->length + 8;
  size_t copied = 0;
  for (uint32_t at = 0; at < length; at++) {
    napi_value item;
    if (napi_get_element(env, array_value, at, &item) != napi_ok ||
        !cr_copy_string(env, item, CR_MAX_NAME_CHARS, &names[at])) {
      for (size_t i = 0; i < copied; i++) free(names[i].text);
      free(names);
      return false;
    }
    copied = (size_t)at + 1;
    chars += names[at].length + 1;
    if (!cr_valid_name(&names[at]) || chars >= CR_MAX_PATH_CHARS) {
      for (size_t i = 0; i < copied; i++) free(names[i].text);
      free(names);
      return false;
    }
  }
  *out_names = names;
  *out_count = copied;
  return true;
}

static bool cr_write_all_handle(HANDLE handle, const uint8_t *data,
                                size_t length, const char **code) {
  size_t written = 0;
  while (written < length) {
    size_t remaining = length - written;
    DWORD chunk = remaining > (size_t)0x40000000u ? (DWORD)0x40000000u
                                                  : (DWORD)remaining;
    DWORD step = 0;
    if (!WriteFile(handle, data + written, chunk, &step, NULL) || step == 0) {
      *code = cr_win32_unlink_code(GetLastError());
      return false;
    }
    written += (size_t)step;
  }
  return true;
}

typedef void(WINAPI *cr_precise_time_fn)(LPFILETIME);

static void cr_system_time_precise(LPFILETIME out) {
  HMODULE kernel32 = GetModuleHandleW(L"kernel32.dll");
  cr_precise_time_fn precise =
      kernel32 ? (cr_precise_time_fn)GetProcAddress(
                     kernel32, "GetSystemTimePreciseAsFileTime")
               : NULL;
  if (precise) {
    precise(out);
  } else {
    GetSystemTimeAsFileTime(out);
  }
}

static bool cr_deadline_expired(double deadline_ms) {
  if (!(deadline_ms > 0.0)) return false;
  FILETIME ft;
  cr_system_time_precise(&ft);
  ULARGE_INTEGER ticks;
  ticks.LowPart = ft.dwLowDateTime;
  ticks.HighPart = ft.dwHighDateTime;
  const ULONGLONG EPOCH_DIFF = 116444736000000000ULL;
  if (ticks.QuadPart < EPOCH_DIFF) return false;
  double now_ms = (double)(ticks.QuadPart - EPOCH_DIFF) / 10000.0;
  return now_ms >= deadline_ms;
}

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  napi_ref cancel_ref;
  const volatile uint8_t *cancel_ptr;
  cr_string root;
  char expected_root[64];
  cr_string filename;
  cr_string temp_name;
  cr_string *dirs;
  size_t dir_count;
  uint8_t *content;
  size_t content_len;
  double deadline_ms;
  const char *code;
} cr_write_job;

static bool cr_write_cancelled(const cr_write_job *job) {
  if (job->cancel_ptr == NULL) return false;
  MemoryBarrier();
  return *(job->cancel_ptr) != 0;
}

static bool cr_rename_write_temp_to_parent(HANDLE file_handle,
                                           HANDLE to_parent_handle,
                                           const cr_string *leaf,
                                           const cr_write_job *job,
                                           const char **out_code) {
  if (leaf->length == 0 || leaf->length > CR_MAX_NAME_CHARS) {
    *out_code = "EIO";
    return false;
  }
  nt_set_information_file_fn set_info = cr_nt_set_information_file();
  if (!set_info) {
    *out_code = "EIO";
    return false;
  }
  size_t leaf_bytes = leaf->length * sizeof(wchar_t);
  cr_rename_ex_info ex;
  memset(&ex, 0, sizeof ex);
  ex.flags = CR_RENAME_REPLACE_IF_EXISTS | CR_RENAME_POSIX_SEMANTICS |
             CR_RENAME_IGNORE_READONLY_ATTRIBUTE;
  ex.root = to_parent_handle;
  ex.length = (ULONG)leaf_bytes;
  wmemcpy(ex.name, leaf->text, leaf->length);
  IO_STATUS_BLOCK io;
  memset(&io, 0, sizeof io);
  // Final publish boundary before NtSetInformationFile(FileRenameInformationEx):
  // check cancel & deadline with no intervening filesystem checks.
  if (cr_write_cancelled(job)) {
    *out_code = "ERR_OPERATION_CANCELLED";
    return false;
  }
  if (cr_deadline_expired(job->deadline_ms)) {
    *out_code = "ERR_DEADLINE_EXCEEDED";
    return false;
  }
  NTSTATUS status = set_info(
      file_handle, &io, &ex,
      (ULONG)(offsetof(cr_rename_ex_info, name) + leaf_bytes + sizeof(wchar_t)),
      CR_NT_FILE_RENAME_INFORMATION_EX);
  if (status >= 0) return true;
  if (!cr_rename_ex_unsupported_status(status)) {
    *out_code = cr_win32_unlink_code(cr_ntstatus_to_win32(status));
    return false;
  }
  cr_rename_info basic;
  memset(&basic, 0, sizeof basic);
  basic.replace = TRUE;
  basic.root = to_parent_handle;
  basic.length = (ULONG)leaf_bytes;
  wmemcpy(basic.name, leaf->text, leaf->length);
  memset(&io, 0, sizeof io);
  // Recheck cancellation and deadline immediately before falling back to
  // FileRenameInformation so an expired/cancelled request can never publish on
  // retry.
  if (cr_write_cancelled(job)) {
    *out_code = "ERR_OPERATION_CANCELLED";
    return false;
  }
  if (cr_deadline_expired(job->deadline_ms)) {
    *out_code = "ERR_DEADLINE_EXCEEDED";
    return false;
  }
  status = set_info(
      file_handle, &io, &basic,
      (ULONG)(offsetof(cr_rename_info, name) + leaf_bytes + sizeof(wchar_t)),
      CR_NT_FILE_RENAME_INFORMATION);
  if (status < 0) {
    *out_code = cr_win32_unlink_code(cr_ntstatus_to_win32(status));
    return false;
  }
  return true;
}

static void cr_write_job_free(cr_write_job *job) {
  if (!job) return;
  if (job->dirs) {
    for (size_t i = 0; i < job->dir_count; i++) free(job->dirs[i].text);
    free(job->dirs);
  }
  free(job->temp_name.text);
  free(job->filename.text);
  free(job->root.text);
  free(job->content);
  free(job);
}

static void cr_write_execute(napi_env env, void *data) {
  (void)env;
  cr_write_job *job = (cr_write_job *)data;
  cr_string *temp_components = NULL;
  cr_string *dest_components = NULL;
  wchar_t *parent_expected = NULL;
  wchar_t *temp_expected = NULL;
  wchar_t *dest_expected = NULL;
  wchar_t *rooted = NULL;
  HANDLE handles[CR_WRITE_MAX_SEGMENTS + 1];
  cr_identity dir_ids[CR_WRITE_MAX_SEGMENTS + 1];
  bool dir_id_valid[CR_WRITE_MAX_SEGMENTS + 1];
  bool created[CR_WRITE_MAX_SEGMENTS];
  for (size_t i = 0; i <= CR_WRITE_MAX_SEGMENTS; i++)
    handles[i] = INVALID_HANDLE_VALUE;
  memset(dir_ids, 0, sizeof dir_ids);
  memset(dir_id_valid, 0, sizeof dir_id_valid);
  memset(created, 0, sizeof created);
  nt_create_file_fn create = NULL;
  HANDLE temp_handle = INVALID_HANDLE_VALUE;
  HANDLE dest_handle = INVALID_HANDLE_VALUE;
  bool committed = false;
  const char *code = CR_FOLDER_COMMIT;

  if (cr_write_cancelled(job)) {
    code = "ERR_OPERATION_CANCELLED";
    goto done;
  }
  if (cr_deadline_expired(job->deadline_ms)) {
    code = "ERR_DEADLINE_EXCEEDED";
    goto done;
  }

  temp_components = calloc(job->dir_count + 1, sizeof *temp_components);
  dest_components = calloc(job->dir_count + 1, sizeof *dest_components);
  if (!temp_components || !dest_components) {
    code = "EIO";
    goto done;
  }
  for (size_t i = 0; i < job->dir_count; i++) {
    temp_components[i] = job->dirs[i];
    dest_components[i] = job->dirs[i];
  }
  temp_components[job->dir_count] = job->temp_name;
  dest_components[job->dir_count] = job->filename;

  size_t root_chars = 0;
  size_t parent_expected_chars = 0;
  size_t temp_root_chars = 0;
  size_t temp_expected_chars = 0;
  size_t dest_root_chars = 0;
  size_t dest_expected_chars = 0;
  parent_expected = cr_expected_path(&job->root, job->dirs, job->dir_count,
                                     &root_chars, &parent_expected_chars);
  temp_expected = cr_expected_path(&job->root, temp_components,
                                   job->dir_count + 1, &temp_root_chars,
                                   &temp_expected_chars);
  dest_expected = cr_expected_path(&job->root, dest_components,
                                   job->dir_count + 1, &dest_root_chars,
                                   &dest_expected_chars);
  if (parent_expected) rooted = calloc(root_chars + 1, sizeof *rooted);
  if (!parent_expected || !temp_expected || !dest_expected || !rooted ||
      temp_root_chars != root_chars || dest_root_chars != root_chars ||
      temp_expected_chars >= CR_MAX_PATH_CHARS ||
      dest_expected_chars >= CR_MAX_PATH_CHARS) {
    code = "EIO";
    goto done;
  }
  wmemcpy(rooted, parent_expected, root_chars);

  create = cr_nt_create_file();
  if (!create) {
    code = "EIO";
    goto done;
  }

  // Open root and every ancestor directory without FILE_SHARE_DELETE so NTFS
  // pins the opened chain against concurrent renames or deletions until this
  // write completes (closing the check-to-rename ancestor move gap).
  cr_identity root_identity;
  cr_state root_state = cr_open_root_shared(
      rooted, root_chars,
      FILE_TRAVERSE | FILE_ADD_SUBDIRECTORY | FILE_ADD_FILE, CR_SHARE_READ_FILE,
      &handles[0], &root_identity);
  if (root_state != CR_PRESENT) {
    DWORD err = GetLastError();
    if (root_state == CR_ROOT_UNAVAILABLE) {
      if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
        code = "ENOENT";
      } else if (err == ERROR_SHARING_VIOLATION ||
                 err == ERROR_LOCK_VIOLATION) {
        code = "EBUSY";
      } else {
        code = CR_FOLDER_CHANGED;
      }
    } else {
      code = CR_FOLDER_CHANGED;
    }
    goto done;
  }
  if (!cr_identity_matches(&root_identity, job->expected_root)) {
    code = CR_FOLDER_CHANGED;
    goto done;
  }
  dir_ids[0] = root_identity;

  for (size_t i = 0; i < job->dir_count; i++) {
    if (cr_write_cancelled(job)) {
      code = "ERR_OPERATION_CANCELLED";
      goto done;
    }
    if (cr_deadline_expired(job->deadline_ms)) {
      code = "ERR_DEADLINE_EXCEEDED";
      goto done;
    }
    HANDLE child = INVALID_HANDLE_VALUE;
    NTSTATUS status = cr_open_child_as(
        create, handles[i], &job->dirs[i],
        FILE_TRAVERSE | FILE_ADD_SUBDIRECTORY | FILE_ADD_FILE,
        CR_SHARE_READ_FILE, FILE_DIRECTORY_FILE, &child);
    if (child == INVALID_HANDLE_VALUE &&
        cr_open_failure(status) == CR_ABSENT) {
      status = cr_create_child_as(
          create, handles[i], &job->dirs[i],
          FILE_TRAVERSE | FILE_ADD_SUBDIRECTORY | FILE_ADD_FILE,
          FILE_ATTRIBUTE_DIRECTORY, CR_SHARE_READ_FILE, FILE_DIRECTORY_FILE,
          &child);
      if (child != INVALID_HANDLE_VALUE) {
        created[i] = true;
      } else if ((ULONG)status == CR_STATUS_OBJECT_NAME_COLLISION) {
        status = cr_open_child_as(
            create, handles[i], &job->dirs[i],
            FILE_TRAVERSE | FILE_ADD_SUBDIRECTORY | FILE_ADD_FILE,
            CR_SHARE_READ_FILE, FILE_DIRECTORY_FILE, &child);
      }
    }
    if (child == INVALID_HANDLE_VALUE) {
      code = (ULONG)status == CR_STATUS_NOT_A_DIRECTORY
                 ? CR_FOLDER_CHANGED
                 : (status >= 0 ? "EIO" : cr_nt_unlink_code(status));
      goto done;
    }
    size_t step_root_chars = 0;
    size_t step_expected_chars = 0;
    wchar_t *step_expected = cr_expected_path(
        &job->root, job->dirs, i + 1, &step_root_chars, &step_expected_chars);
    cr_identity child_identity;
    bool valid_dir =
        step_expected != NULL && step_root_chars == root_chars &&
        cr_check_component(child, &root_identity, false, false) == CR_PRESENT &&
        cr_handle_named(child, step_expected, step_expected_chars,
                        root_chars) == CR_NAMED &&
        cr_identify(child, &child_identity);
    free(step_expected);
    if (!valid_dir) {
      CloseHandle(child);
      code = CR_FOLDER_CHANGED;
      goto done;
    }
    handles[i + 1] = child;
    dir_ids[i + 1] = child_identity;
    dir_id_valid[i + 1] = true;
  }

  HANDLE parent_handle = handles[job->dir_count];
  if (cr_handle_named(parent_handle, parent_expected, parent_expected_chars,
                      root_chars) != CR_NAMED ||
      cr_handle_named(handles[0], rooted, root_chars, root_chars) != CR_NAMED) {
    code = CR_FOLDER_CHANGED;
    goto done;
  }

  NTSTATUS dest_status = cr_open_child_as(create, parent_handle, &job->filename,
                                          0, CR_SHARE_ALL, 0, &dest_handle);
  if (dest_handle != INVALID_HANDLE_VALUE) {
    bool dest_ok =
        cr_check_component(dest_handle, &root_identity, true, true) ==
            CR_PRESENT &&
        cr_handle_named(dest_handle, dest_expected, dest_expected_chars,
                        root_chars) == CR_NAMED;
    CloseHandle(dest_handle);
    dest_handle = INVALID_HANDLE_VALUE;
    if (!dest_ok) {
      code = CR_FOLDER_CHANGED;
      goto done;
    }
  } else if (dest_status >= 0 || cr_open_failure(dest_status) != CR_ABSENT) {
    code = dest_status >= 0 ? "EIO" : cr_nt_unlink_code(dest_status);
    goto done;
  }

  NTSTATUS temp_status = cr_create_child_as(
      create, parent_handle, &job->temp_name,
      GENERIC_WRITE | DELETE | FILE_WRITE_ATTRIBUTES, FILE_ATTRIBUTE_NORMAL,
      CR_SHARE_READ_FILE, FILE_NON_DIRECTORY_FILE, &temp_handle);
  if (temp_handle == INVALID_HANDLE_VALUE) {
    code = temp_status >= 0 ? "EIO" : cr_nt_unlink_code(temp_status);
    goto done;
  }

  cr_identity temp_identity;
  if (cr_check_component(temp_handle, &root_identity, true, true) !=
          CR_PRESENT ||
      cr_handle_named(temp_handle, temp_expected, temp_expected_chars,
                      root_chars) != CR_NAMED ||
      !cr_identify(temp_handle, &temp_identity) || temp_identity.links != 1) {
    code = CR_FOLDER_CHANGED;
    goto done;
  }

  if (job->content_len > 0 &&
      !cr_write_all_handle(temp_handle, job->content, job->content_len, &code))
    goto done;
  if (!FlushFileBuffers(temp_handle)) {
    code = cr_win32_unlink_code(GetLastError());
    goto done;
  }

  if (cr_handle_named(temp_handle, temp_expected, temp_expected_chars,
                      root_chars) != CR_NAMED ||
      cr_handle_named(parent_handle, parent_expected, parent_expected_chars,
                      root_chars) != CR_NAMED ||
      cr_handle_named(handles[0], rooted, root_chars, root_chars) != CR_NAMED) {
    code = CR_FOLDER_CHANGED;
    goto done;
  }

  // Final publish boundary: check cancellation and deadline immediately before
  // NtSetInformationFile(FileRenameInformationEx) AND again before any
  // FileRenameInformation fallback.
  if (!cr_rename_write_temp_to_parent(temp_handle, parent_handle,
                                      &job->filename, job, &code)) {
    goto done;
  }
  committed = true;
  code = NULL;

done:
  if (dest_handle != INVALID_HANDLE_VALUE) CloseHandle(dest_handle);
  if (temp_handle != INVALID_HANDLE_VALUE) {
    if (!committed) {
      FILE_DISPOSITION_INFO disposition = {TRUE};
      SetFileInformationByHandle(temp_handle, FileDispositionInfo, &disposition,
                                 sizeof disposition);
    }
    CloseHandle(temp_handle);
  }
  if (!committed) {
    for (size_t i = job->dir_count; i > 0; i--) {
      if (handles[i] != INVALID_HANDLE_VALUE) {
        CloseHandle(handles[i]);
        handles[i] = INVALID_HANDLE_VALUE;
      }
      if (created[i - 1] && dir_id_valid[i] && create != NULL &&
          handles[i - 1] != INVALID_HANDLE_VALUE) {
        HANDLE rb_dir = INVALID_HANDLE_VALUE;
        if (cr_open_child_as(create, handles[i - 1], &job->dirs[i - 1],
                             DELETE | FILE_READ_ATTRIBUTES, CR_SHARE_READ_FILE,
                             FILE_DIRECTORY_FILE, &rb_dir) >= 0 &&
            rb_dir != INVALID_HANDLE_VALUE) {
          size_t rb_root_chars = 0;
          size_t rb_expected_chars = 0;
          wchar_t *rb_expected = cr_expected_path(
              &job->root, job->dirs, i, &rb_root_chars, &rb_expected_chars);
          cr_identity rb_id;
          if (rb_expected != NULL && rb_root_chars == root_chars &&
              cr_check_component(rb_dir, &root_identity, false, false) ==
                  CR_PRESENT &&
              cr_handle_named(rb_dir, rb_expected, rb_expected_chars,
                              root_chars) == CR_NAMED &&
              cr_identify(rb_dir, &rb_id) &&
              cr_same_file(&rb_id, &dir_ids[i])) {
            FILE_DISPOSITION_INFO disposition = {TRUE};
            SetFileInformationByHandle(rb_dir, FileDispositionInfo,
                                       &disposition, sizeof disposition);
          }
          free(rb_expected);
          CloseHandle(rb_dir);
        }
      }
    }
  }
  for (size_t i = job->dir_count + 1; i > 0; i--) {
    if (handles[i - 1] != INVALID_HANDLE_VALUE) CloseHandle(handles[i - 1]);
  }
  free(rooted);
  free(dest_expected);
  free(temp_expected);
  free(parent_expected);
  free(dest_components);
  free(temp_components);
  job->code = code;
}

static void cr_write_complete(napi_env env, napi_status status, void *data) {
  cr_write_job *job = (cr_write_job *)data;
  if (job->cancel_ref != NULL) napi_delete_reference(env, job->cancel_ref);
  napi_delete_async_work(env, job->work);
  const char *code = job->code;
  if (status != napi_ok && code == NULL) code = "ERR_OPERATION_CANCELLED";
  if (code != NULL) {
    napi_value err_code = NULL, err_msg = NULL, err = NULL;
    if (napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &err_code) ==
            napi_ok &&
        napi_create_string_utf8(env, "Confined atomic write refused.",
                                NAPI_AUTO_LENGTH, &err_msg) == napi_ok &&
        napi_create_error(env, err_code, err_msg, &err) == napi_ok) {
      napi_reject_deferred(env, job->deferred, err);
    }
  } else {
    napi_value ok = NULL;
    if (napi_get_boolean(env, true, &ok) == napi_ok)
      napi_resolve_deferred(env, job->deferred, ok);
  }
  cr_write_job_free(job);
}

// confinedWriteAtomic(anchor, expectedRootIdentity, directorySegments,
//                     filename, tempName, content, deadlineEpochMs[, cancelFlag]):
// executes the entire atomic file write lifecycle on a libuv worker thread so
// blocking disk I/O and FlushFileBuffers never stall the daemon event loop,
// checking cancellation and deadline immediately before rename.
napi_value confined_write_atomic(napi_env env, napi_callback_info info) {
  size_t argc = 8;
  napi_value argv[8];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      (argc != 7 && argc != 8)) {
    napi_throw_error(env, CR_FOLDER_COMMIT, "Confined atomic write refused.");
    return NULL;
  }

  cr_write_job *job = calloc(1, sizeof *job);
  if (!job) {
    napi_throw_error(env, "EIO", "Confined atomic write refused.");
    return NULL;
  }

  bool is_buffer = false;
  void *content_ptr = NULL;
  size_t content_len = 0;
  if (!cr_copy_string(env, argv[0], CR_MAX_ROOT_CHARS, &job->root) ||
      !cr_valid_root(&job->root) ||
      !cr_copy_utf8(env, argv[1], job->expected_root,
                    sizeof job->expected_root) ||
      !cr_copy_directory_segments(env, argv[2], &job->root, &job->dirs,
                                  &job->dir_count) ||
      !cr_copy_string(env, argv[3], CR_MAX_NAME_CHARS, &job->filename) ||
      !cr_valid_name(&job->filename) ||
      !cr_copy_string(env, argv[4], CR_MAX_NAME_CHARS, &job->temp_name) ||
      !cr_valid_name(&job->temp_name) ||
      (job->filename.length == job->temp_name.length &&
       _wcsicmp(job->filename.text, job->temp_name.text) == 0) ||
      napi_is_buffer(env, argv[5], &is_buffer) != napi_ok || !is_buffer ||
      napi_get_buffer_info(env, argv[5], &content_ptr, &content_len) !=
          napi_ok ||
      content_len > CR_WRITE_MAX_BYTES ||
      napi_get_value_double(env, argv[6], &job->deadline_ms) != napi_ok) {
    cr_write_job_free(job);
    napi_throw_error(env, CR_FOLDER_COMMIT, "Confined atomic write refused.");
    return NULL;
  }

  if (content_len > 0) {
    job->content = malloc(content_len);
    if (!job->content) {
      cr_write_job_free(job);
      napi_throw_error(env, "EIO", "Confined atomic write refused.");
      return NULL;
    }
    memcpy(job->content, content_ptr, content_len);
    job->content_len = content_len;
  }

  if (argc == 8) {
    napi_valuetype cancel_type = napi_undefined;
    if (napi_typeof(env, argv[7], &cancel_type) != napi_ok) {
      cr_write_job_free(job);
      napi_throw_error(env, CR_FOLDER_COMMIT, "Confined atomic write refused.");
      return NULL;
    }
    if (cancel_type != napi_undefined && cancel_type != napi_null) {
      napi_typedarray_type array_type;
      size_t array_len = 0;
      void *array_data = NULL;
      napi_value backing = NULL;
      bool is_arraybuffer = true;
      // Require SharedArrayBuffer-backed Uint8Array (non-detachable) so the
      // libuv worker never dereferences a detached ArrayBuffer pointer.
      if (napi_get_typedarray_info(env, argv[7], &array_type, &array_len,
                                   &array_data, &backing, NULL) != napi_ok ||
          array_type != napi_uint8_array || array_len < 1 ||
          array_data == NULL || backing == NULL ||
          napi_is_arraybuffer(env, backing, &is_arraybuffer) != napi_ok ||
          is_arraybuffer ||
          napi_create_reference(env, argv[7], 1, &job->cancel_ref) != napi_ok) {
        cr_write_job_free(job);
        napi_throw_error(env, CR_FOLDER_COMMIT,
                         "Confined atomic write refused.");
        return NULL;
      }
      job->cancel_ptr = (const volatile uint8_t *)array_data;
    }
  }

  napi_value promise = NULL;
  napi_value work_name = NULL;
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "canopy.confinedWriteAtomic",
                              NAPI_AUTO_LENGTH, &work_name) != napi_ok ||
      napi_create_async_work(env, NULL, work_name, cr_write_execute,
                             cr_write_complete, job, &job->work) != napi_ok) {
    if (job->cancel_ref != NULL) napi_delete_reference(env, job->cancel_ref);
    cr_write_job_free(job);
    napi_throw_error(env, "EIO", "Confined atomic write refused.");
    return NULL;
  }
  if (napi_queue_async_work(env, job->work) != napi_ok) {
    napi_delete_async_work(env, job->work);
    if (job->cancel_ref != NULL) napi_delete_reference(env, job->cancel_ref);
    napi_value err_code = NULL, err_msg = NULL, err = NULL;
    if (napi_create_string_utf8(env, "EIO", NAPI_AUTO_LENGTH, &err_code) ==
            napi_ok &&
        napi_create_string_utf8(env, "Confined atomic write refused.",
                                NAPI_AUTO_LENGTH, &err_msg) == napi_ok &&
        napi_create_error(env, err_code, err_msg, &err) == napi_ok) {
      napi_reject_deferred(env, job->deferred, err);
    }
    cr_write_job_free(job);
    return promise;
  }
  return promise;
}

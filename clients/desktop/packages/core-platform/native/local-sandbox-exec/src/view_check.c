#ifdef __linux__
#define _GNU_SOURCE
#endif

#include "view_check.h"

#ifdef __linux__
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/vfs.h>
#include <time.h>
#include <unistd.h>

#ifndef STATX_ATTR_MOUNT_ROOT
#define STATX_ATTR_MOUNT_ROOT 0x00002000
#endif
#ifndef ST_VALID
#define ST_VALID 0x0020
#endif
#define VIEW_TMPFS_MAGIC 0x01021994UL

enum {
  VIEW_FAILED = 70,
  VIEW_FD = 4,
  VIEW_GO = 'G',
  VIEW_MAX_MANIFEST = 16 * 1024 * 1024,
  VIEW_MAX_ENTRIES = 2000000,
  VIEW_SCAN_MS = 5000,
  VIEW_LOGGED_SOCKETS = 10
};
static const char view_magic[] = "canopy-view-1";
static const char incomplete[] = "socket_scan_incomplete";

static const char *scan_incomplete(void) {
  fputs("canopy-sandbox-exec: socket_scan_incomplete\n", stderr);
  return incomplete;
}
static const char *const fixed_skips[] = {"/proc", "/sys", "/snap"};

typedef enum { MODE_RW, MODE_RO, MODE_PIN_RW, MODE_PIN_RO, MODE_MASK, MODE_TMPFS } mount_mode;
typedef enum { SOURCE_SELF, SOURCE_MASK_FILE, SOURCE_MASK_DIR } mount_source;

typedef struct {
  const char *path;
  const char *kind;
  unsigned long long device, inode, links;
  bool compare_links;
} identity_record;

typedef struct {
  const char *path;
  mount_mode mode;
  mount_source source;
} mount_record;

typedef struct {
  identity_record *identities;
  size_t identity_count;
  mount_record *mounts;
  size_t mount_count;
  const char **sockets;
  size_t socket_count;
  const char **private_paths;
  size_t private_count;
  unsigned long long mask_device[2], mask_inode[2];
  bool mask_known[2];
} view_manifest;

static int64_t view_now_ms(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return -1;
  return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static bool parse_number(const char *text, unsigned long long *value) {
  if (*text < '0' || *text > '9' || strlen(text) > 20) return false;
  char *end;
  errno = 0;
  *value = strtoull(text, &end, 10);
  return errno == 0 && *end == '\0';
}

static bool view_path(const char *path) {
  size_t length = strlen(path);
  if (path[0] != '/' || length >= PATH_MAX) return false;
  if (length == 1) return true;
  if (path[length - 1] == '/') return false;
  for (const char *start = path + 1;;) {
    const char *slash = strchr(start, '/');
    size_t size = slash ? (size_t)(slash - start) : strlen(start);
    if (size == 0 || size > NAME_MAX || (size == 1 && start[0] == '.') ||
        (size == 2 && start[0] == '.' && start[1] == '.'))
      return false;
    if (!slash) return true;
    start = slash + 1;
  }
}

static bool kind_name(const char *kind) {
  return !strcmp(kind, "file") || !strcmp(kind, "directory") ||
         !strcmp(kind, "symlink") || !strcmp(kind, "special");
}

static bool kind_matches(const char *kind, mode_t mode) {
  if (!strcmp(kind, "file")) return S_ISREG(mode);
  if (!strcmp(kind, "directory")) return S_ISDIR(mode);
  if (!strcmp(kind, "symlink")) return S_ISLNK(mode);
  return S_ISSOCK(mode) || S_ISFIFO(mode) || S_ISBLK(mode) || S_ISCHR(mode);
}

static bool parse_mode(const char *text, mount_mode *mode) {
  static const char *const names[] = {"rw", "ro", "pin-rw", "pin-ro", "mask", "tmpfs"};
  for (size_t index = 0; index < sizeof names / sizeof *names; index++)
    if (!strcmp(text, names[index])) {
      *mode = (mount_mode)index;
      return true;
    }
  return false;
}

static bool parse_source(const char *text, mount_source *source) {
  if (!strcmp(text, "self")) *source = SOURCE_SELF;
  else if (!strcmp(text, "mask-file")) *source = SOURCE_MASK_FILE;
  else if (!strcmp(text, "mask-dir")) *source = SOURCE_MASK_DIR;
  else return false;
  return true;
}

static int field_count(const char *tag) {
  if (tag[0] == '\0' || tag[1] != '\0') return -1;
  switch (tag[0]) {
    case 'I': return 5;
    case 'M':
    case 'D': return 3;
    case 'S':
    case 'P':
    case 'W': return 1;
    default: return -1;
  }
}

static char *read_manifest(const char *path, size_t *size) {
  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return NULL;
  struct stat info;
  char *data = NULL;
  if (fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_size > 0 &&
      info.st_size <= VIEW_MAX_MANIFEST)
    data = malloc((size_t)info.st_size);
  size_t total = 0;
  while (data && total < (size_t)info.st_size) {
    ssize_t amount = read(fd, data + total, (size_t)info.st_size - total);
    if (amount < 0 && errno == EINTR) continue;
    if (amount <= 0) break;
    total += (size_t)amount;
  }
  char extra;
  if (data && (total != (size_t)info.st_size || read(fd, &extra, 1) != 0 ||
               data[total - 1] != '\0')) {
    free(data);
    data = NULL;
  }
  close(fd);
  *size = total;
  return data;
}

static bool load_manifest(const char *path, view_manifest *view) {
  size_t size;
  char *data = read_manifest(path, &size);
  if (!data) return false;
  char *end = data + size;
  size_t fields = 0;
  for (char *cursor = data; cursor < end; cursor += strlen(cursor) + 1) fields++;
  view->identities = calloc(fields, sizeof *view->identities);
  view->mounts = calloc(fields, sizeof *view->mounts);
  view->sockets = calloc(fields, sizeof *view->sockets);
  view->private_paths = calloc(fields, sizeof *view->private_paths);
  if (!view->identities || !view->mounts || !view->sockets || !view->private_paths)
    return false;
  char *cursor = data;
  if (strcmp(cursor, view_magic) != 0) return false;
  cursor += sizeof view_magic;
  while (cursor < end) {
    const char *tag = cursor;
    int count = field_count(tag);
    if (count < 0) return false;
    cursor += strlen(cursor) + 1;
    const char *field[5];
    for (int index = 0; index < count; index++) {
      if (cursor >= end) return false;
      field[index] = cursor;
      cursor += strlen(cursor) + 1;
    }
    if (tag[0] != 'D' && !view_path(field[0])) return false;
    switch (tag[0]) {
      case 'I': {
        identity_record *item = &view->identities[view->identity_count++];
        item->path = field[0];
        item->kind = field[3];
        item->compare_links = strcmp(field[4], "-") != 0;
        if (!parse_number(field[1], &item->device) ||
            !parse_number(field[2], &item->inode) || !kind_name(field[3]) ||
            (item->compare_links && !parse_number(field[4], &item->links)))
          return false;
        break;
      }
      case 'M': {
        mount_record *item = &view->mounts[view->mount_count++];
        item->path = field[0];
        if (!parse_mode(field[1], &item->mode) ||
            !parse_source(field[2], &item->source) ||
            (item->mode == MODE_MASK) != (item->source != SOURCE_SELF))
          return false;
        break;
      }
      case 'D': {
        int index = !strcmp(field[0], "mask-dir") ? 1
                    : !strcmp(field[0], "mask-file") ? 0 : -1;
        if (index < 0 || view->mask_known[index] ||
            !parse_number(field[1], &view->mask_device[index]) ||
            !parse_number(field[2], &view->mask_inode[index]))
          return false;
        view->mask_known[index] = true;
        break;
      }
      case 'S': view->sockets[view->socket_count++] = field[0]; break;
      case 'P': view->private_paths[view->private_count++] = field[0]; break;
      default: break;
    }
  }
  return true;
}

static int open_view_path(int root, const char *path) {
  int current = openat(root, ".", O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (current < 0 || path[1] == '\0') return current;
  char name[NAME_MAX + 1];
  for (const char *start = path + 1;;) {
    const char *slash = strchr(start, '/');
    size_t size = slash ? (size_t)(slash - start) : strlen(start);
    memcpy(name, start, size);
    name[size] = '\0';
    int next = openat(current, name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    int error = errno;
    close(current);
    if (next < 0) {
      errno = error;
      return -1;
    }
    if (!slash) return next;
    struct stat info;
    if (fstat(next, &info) != 0 || !S_ISDIR(info.st_mode)) {
      close(next);
      errno = ENOTDIR;
      return -1;
    }
    current = next;
    start = slash + 1;
  }
}

static const char *check_identity(int root, const identity_record *item) {
  int fd = open_view_path(root, item->path);
  if (fd < 0) return errno == ENOENT ? "view_missing_entry" : "view_identity_mismatch";
  struct stat info;
  bool stated = fstat(fd, &info) == 0;
  close(fd);
  if (!stated || (unsigned long long)info.st_dev != item->device ||
      (unsigned long long)info.st_ino != item->inode ||
      !kind_matches(item->kind, info.st_mode))
    return "view_identity_mismatch";
  if (item->compare_links && (unsigned long long)info.st_nlink != item->links)
    return "view_hard_link";
  return NULL;
}

static const char *check_mount(int root, const mount_record *item,
                               const view_manifest *view) {
  int fd = open_view_path(root, item->path);
  if (fd < 0) return "view_not_mounted";
  struct statx extended;
  struct statfs filesystem;
  struct stat info;
  bool observed = statx(fd, "", AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW,
                    STATX_TYPE | STATX_INO, &extended) == 0 &&
              fstatfs(fd, &filesystem) == 0 && fstat(fd, &info) == 0;
  close(fd);
  if (!observed || !(extended.stx_attributes_mask & STATX_ATTR_MOUNT_ROOT) ||
      !(extended.stx_attributes & STATX_ATTR_MOUNT_ROOT))
    return "view_not_mounted";
  bool readonly = (filesystem.f_flags & ST_RDONLY) != 0;
  bool expected = item->mode == MODE_RO || item->mode == MODE_PIN_RO ||
                  item->mode == MODE_MASK;
  if (!(filesystem.f_flags & ST_VALID) || readonly != expected ||
      (item->mode == MODE_TMPFS &&
       (unsigned long)filesystem.f_type != VIEW_TMPFS_MAGIC))
    return "view_mount_mode";
  if (item->source != SOURCE_SELF) {
    int index = item->source == SOURCE_MASK_DIR;
    if (!view->mask_known[index] ||
        (unsigned long long)info.st_dev != view->mask_device[index] ||
        (unsigned long long)info.st_ino != view->mask_inode[index] ||
        !(index ? S_ISDIR(info.st_mode) : S_ISREG(info.st_mode)))
      return "view_not_mounted";
  }
  return NULL;
}

static bool listed(const char *const *items, size_t count, const char *path) {
  for (size_t index = 0; index < count; index++)
    if (!strcmp(items[index], path)) return true;
  return false;
}

static bool under_any(const char *const *roots, size_t count, const char *path) {
  for (size_t index = 0; index < count; index++) {
    size_t length = strlen(roots[index]);
    if (!strncmp(roots[index], path, length) &&
        (length == 1 || !path[length] || path[length] == '/')) return true;
  }
  return false;
}

static char *mount_point(char *line, size_t length) {
  if (line[length - 1] != '\n' || memchr(line, '\0', length)) return NULL;
  int offset = 0;
  sscanf(line, "%*[0-9] %*[0-9] %*[0-9]:%*[0-9] %n", &offset);
  if (!offset) return NULL;
  line = strchr(line + offset, ' ');
  if (!line) return NULL;
  line++;
  char *path = strsep(&line, " ");
  char *separator = line ? strstr(line, " - ") : NULL;
  if (!separator || separator == line) return NULL;
  int end = 0;
  sscanf(separator + 3, "%*s %*s %*s%n", &end);
  if (!end) return NULL;
  char *out = path;
  for (const char *cursor = path; *cursor;) {
    if (*cursor != '\\') {
      *out++ = *cursor++;
      continue;
    }
    cursor++;
    unsigned value = 0;
    for (int digit = 0; digit < 3; digit++) {
      if (*cursor < '0' || *cursor > '7') return NULL;
      value = value * 8 + (*cursor++ - '0');
    }
    if (!value || value > UCHAR_MAX) return NULL;
    *out++ = (char)value;
  }
  *out = '\0';
  return view_path(path) ? path : NULL;
}

static const char *scan_mounts(const view_manifest *view, int64_t started) {
  FILE *mounts = fopen("/proc/self/mountinfo", "re");
  if (!mounts) return scan_incomplete();
  char *line = NULL;
  size_t capacity = 0;
  ssize_t length;
  bool root_seen = false;
  const char *verdict = NULL;
  while ((length = getline(&line, &capacity, mounts)) > 0) {
    char *path = mount_point(line, (size_t)length);
    int64_t now = view_now_ms();
    if (!path || now < started || now - started >= VIEW_SCAN_MS) {
      verdict = scan_incomplete();
      break;
    }
    if (!strcmp(path, "/")) root_seen = true;
    if (under_any(fixed_skips, sizeof fixed_skips / sizeof *fixed_skips, path) ||
        under_any(view->private_paths, view->private_count, path) ||
        listed(view->sockets, view->socket_count, path)) continue;
    struct stat info;
    if (lstat(path, &info) != 0) {
      if (errno == ENOENT || errno == EACCES || errno == ENOTDIR) continue;
      verdict = scan_incomplete();
      break;
    }
    if (S_ISSOCK(info.st_mode)) {
      fputs("canopy-sandbox-exec: socket_visible\n", stderr);
      verdict = "socket_visible";
      break;
    }
  }
  bool complete = root_seen && feof(mounts) && !ferror(mounts);
  free(line);
  if (fclose(mounts) != 0 || (!verdict && !complete)) return scan_incomplete();
  return verdict;
}

typedef struct {
  DIR *directory;
  size_t length;
} scan_frame;

static const char *scan_sockets(const view_manifest *view) {
  size_t capacity = 64, depth = 0, entries = 0, sockets = 0;
  scan_frame *stack = malloc(capacity * sizeof *stack);
  char path[PATH_MAX];
  int64_t started = view_now_ms();
  int fd = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  DIR *top = fd < 0 ? NULL : fdopendir(fd);
  if (!stack || !top || started < 0) {
    if (top) closedir(top);
    else if (fd >= 0) close(fd);
    free(stack);
    return incomplete;
  }
  stack[depth++] = (scan_frame){top, 0};
  const char *verdict = scan_mounts(view, started);
  while (depth && !verdict) {
    scan_frame *frame = &stack[depth - 1];
    errno = 0;
    struct dirent *entry = readdir(frame->directory);
    if (!entry) {
      if (errno) verdict = incomplete;
      closedir(frame->directory);
      depth--;
      continue;
    }
    const char *name = entry->d_name;
    if (!strcmp(name, ".") || !strcmp(name, "..")) continue;
    if (++entries > VIEW_MAX_ENTRIES ||
        ((entries & 4095) == 0 && view_now_ms() - started >= VIEW_SCAN_MS)) {
      path[frame->length] = '\0';
      verdict = scan_incomplete();
      break;
    }
    size_t size = strlen(name);
    if (frame->length + 1 + size >= sizeof path) {
      path[frame->length] = '\0';
      verdict = scan_incomplete();
      break;
    }
    size_t length = frame->length + 1 + size;
    path[frame->length] = '/';
    memcpy(path + frame->length + 1, name, size + 1);
    int parent = dirfd(frame->directory);
    unsigned char type = entry->d_type;
    if (type == DT_UNKNOWN || type == DT_SOCK) {
      struct stat info;
      if (fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) != 0) {
        if (errno == ENOENT) continue;
        verdict = scan_incomplete();
        break;
      }
      type = S_ISSOCK(info.st_mode) ? DT_SOCK : S_ISDIR(info.st_mode) ? DT_DIR : DT_REG;
    }
    if (type == DT_SOCK) {
      if (listed(view->sockets, view->socket_count, path)) continue;
      if (!sockets) fputs("canopy-sandbox-exec: socket_visible\n", stderr);
      if (++sockets == VIEW_LOGGED_SOCKETS) verdict = "socket_visible";
      continue;
    }
    if (type != DT_DIR ||
        listed(fixed_skips, sizeof fixed_skips / sizeof *fixed_skips, path) ||
        listed(view->private_paths, view->private_count, path))
      continue;
    if (faccessat(parent, name, X_OK, AT_EACCESS) != 0) {
      if (errno == ENOENT) continue;
      if (errno != EACCES) {
        verdict = scan_incomplete();
        break;
      }
      int fd = openat(parent, name, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (fd < 0) {
        if (errno == ENOENT) continue;
        verdict = scan_incomplete();
        break;
      }
      struct stat info;
      struct statvfs mount;
      int error = fstat(fd, &info) || fstatvfs(fd, &mount) ? errno : 0;
      if (close(fd) != 0 || (error && error != ENOENT && error != EACCES) ||
          (!error && info.st_uid == geteuid() &&
           (!(mount.f_flag & ST_RDONLY) || !view->mask_known[1] ||
            info.st_dev != view->mask_device[1] || info.st_ino != view->mask_inode[1])))
        verdict = scan_incomplete();
      continue;
    }
    int child = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    DIR *directory = child < 0 ? NULL : fdopendir(child);
    if (!directory) {
      int error = errno;
      if (child >= 0) close(child);
      if (error != ENOENT) verdict = scan_incomplete();
      continue;
    }
    if (depth == capacity) {
      scan_frame *grown = realloc(stack, 2 * capacity * sizeof *stack);
      if (!grown) {
        closedir(directory);
        verdict = incomplete;
        break;
      }
      stack = grown;
      capacity *= 2;
    }
    stack[depth++] = (scan_frame){directory, length};
  }
  while (depth) closedir(stack[--depth].directory);
  free(stack);
  return verdict ? verdict : sockets ? "socket_visible" : NULL;
}

static const char *check_view(const view_manifest *view) {
  int root = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (root < 0) return "view_unverified";
  const char *verdict = NULL;
  for (size_t index = 0; !verdict && index < view->identity_count; index++)
    verdict = check_identity(root, &view->identities[index]);
  for (size_t index = 0; !verdict && index < view->mount_count; index++)
    verdict = check_mount(root, &view->mounts[index], view);
  close(root);
  return verdict ? verdict : scan_sockets(view);
}

static bool send_verdict(const char *verdict) {
  char line[64];
  int size = snprintf(line, sizeof line, "%s\n", verdict);
  if (size <= 0 || (size_t)size >= sizeof line) return false;
  ssize_t sent;
  do {
    sent = send(VIEW_FD, line, (size_t)size, MSG_NOSIGNAL);
  } while (sent < 0 && errno == EINTR);
  if (sent < 0 && errno == ENOTSOCK) do {
      sent = write(VIEW_FD, line, (size_t)size);
    } while (sent < 0 && errno == EINTR);
  return sent == size;
}

static bool await_go(void) {
  unsigned char byte;
  ssize_t amount;
  do {
    amount = read(VIEW_FD, &byte, 1);
  } while (amount < 0 && errno == EINTR);
  return amount == 1 && byte == VIEW_GO;
}

static bool close_from_three(void) {
  DIR *directory = opendir("/proc/self/fd");
  if (!directory) return false;
  int own = dirfd(directory);
  int read_error;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(directory);
    if (!entry) {
      read_error = errno;
      break;
    }
    char *end;
    long number = strtol(entry->d_name, &end, 10);
    if (*end || number < 3 || number > INT_MAX || number == own) continue;
    close((int)number);
  }
  return closedir(directory) == 0 && read_error == 0;
}

int verify_view(int argc, char **argv) {
  if (argc < 3 || strcmp(argv[1], "--") != 0 || argv[2][0] != '/' ||
      fcntl(VIEW_FD, F_GETFD) < 0)
    return VIEW_FAILED;
  view_manifest view = {0};
  const char *verdict = load_manifest(argv[0], &view) ? check_view(&view)
                                                      : "view_unverified";
  if (!send_verdict(verdict ? verdict : "ok") || verdict || !await_go() ||
      !close_from_three())
    return VIEW_FAILED;
  execv(argv[2], argv + 2);
  return VIEW_FAILED;
}
#else
int verify_view(int argc, char **argv) {
  (void)argc;
  (void)argv;
  return 70;
}
#endif

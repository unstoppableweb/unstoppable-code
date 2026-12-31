// Handle-relative file-system ports for the daemon Claude worker's pinned
// transcript reader (CAN-9909, Darwin and Linux). Included once, by
// owned_child.c.
//
// Node's fs has no openat(2), fstatat(2) or statx(2): the reader in
// packages/core-runtime/src/node/agent/claude-worker-runner/transcript-read.ts
// needs each directory entry opened and re-checked relative to a held
// directory descriptor, and on Linux a stat that reports whether the kernel
// returned a birth time (STATX_BTIME in stx_mask). Every call runs on a libuv
// pool thread and resolves with plain values; no path is ever reopened by
// name here except the one lstat the root pin performs.
//
//   transcriptOpenAt(dirFd, name, flags) -> Promise<fd>
//   transcriptStatAt(dirFd, name)        -> Promise<stat>  (no final follow)
//   transcriptFstat(fd)                  -> Promise<stat>
//   transcriptLstat(path)                -> Promise<stat>
//
// `stat` is { dev, ino, nlink, size, birthtimeNs (bigint), mode (number),
// statxMask (number, Linux only) }. A Linux kernel or file system without
// statx or birth time reports a mask without STATX_BTIME (or rejects with
// ENOSYS), and the reader then fails closed: it never substitutes ctime.
// Rejections carry `code` set to the errno name (ENOENT, ELOOP, ...), or EIO.
#ifndef CANOPY_TRANSCRIPT_FS_POSIX_H
#define CANOPY_TRANSCRIPT_FS_POSIX_H

#if defined(__linux__)
#include <sys/sysmacros.h>
#endif

#define TFS_MAX_NAME 255
#define TFS_MAX_PATH 4096

typedef enum { TFS_OPENAT, TFS_STATAT, TFS_FSTAT, TFS_LSTAT } tfs_op;

typedef struct {
  uint64_t dev;
  uint64_t ino;
  uint64_t nlink;
  int64_t size;
  int64_t birth_sec;
  int64_t birth_nsec;
  uint32_t mode;
  uint32_t mask;
} tfs_stat;

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  tfs_op op;
  int fd;
  int flags;
  char *name;
  int result_fd;
  int error;
  tfs_stat stat;
} tfs_job;

static void tfs_job_free(tfs_job *job) {
  if (!job) return;
  free(job->name);
  free(job);
}

static const char *tfs_errno_name(int error) {
  switch (error) {
    case ENOENT: return "ENOENT";
    case ENOTDIR: return "ENOTDIR";
    case ELOOP: return "ELOOP";
    case EACCES: return "EACCES";
    case EPERM: return "EPERM";
    case EISDIR: return "EISDIR";
    case EBADF: return "EBADF";
    case EINVAL: return "EINVAL";
    case EMFILE: return "EMFILE";
    case ENFILE: return "ENFILE";
    case ENAMETOOLONG: return "ENAMETOOLONG";
    case ENOSYS: return "ENOSYS";
    case EAGAIN: return "EAGAIN";
    case ENXIO: return "ENXIO";
    default: return "EIO";
  }
}

// One directory entry name: never empty, `.`, `..`, or holding a separator
// or NUL (the JS string's length is checked against strlen).
static bool tfs_valid_name(const char *name, size_t length) {
  if (length == 0 || length > TFS_MAX_NAME || strlen(name) != length)
    return false;
  if (!strcmp(name, ".") || !strcmp(name, "..")) return false;
  return strchr(name, '/') == NULL;
}

#if defined(__linux__)
static int tfs_statx(int dirfd, const char *name, int flags, tfs_stat *out) {
  struct statx sx;
  memset(&sx, 0, sizeof sx);
  if (statx(dirfd, name, flags | AT_STATX_SYNC_AS_STAT,
            STATX_BASIC_STATS | STATX_BTIME, &sx) != 0)
    return errno ? errno : EIO;
  out->dev = (uint64_t)makedev(sx.stx_dev_major, sx.stx_dev_minor);
  out->ino = sx.stx_ino;
  out->nlink = sx.stx_nlink;
  out->size = (int64_t)sx.stx_size;
  out->mode = sx.stx_mode;
  out->mask = sx.stx_mask;
  // No birth time from the kernel is reported as such, never as ctime.
  if (sx.stx_mask & STATX_BTIME) {
    out->birth_sec = sx.stx_btime.tv_sec;
    out->birth_nsec = sx.stx_btime.tv_nsec;
  }
  return 0;
}
#else
static void tfs_from_stat(const struct stat *st, tfs_stat *out) {
  out->dev = (uint64_t)(uint32_t)st->st_dev;
  out->ino = (uint64_t)st->st_ino;
  out->nlink = (uint64_t)st->st_nlink;
  out->size = (int64_t)st->st_size;
  out->mode = (uint32_t)st->st_mode;
  out->birth_sec = st->st_birthtimespec.tv_sec;
  out->birth_nsec = st->st_birthtimespec.tv_nsec;
}
#endif

static void tfs_execute(napi_env env, void *data) {
  (void)env;
  tfs_job *job = data;
  errno = 0;
  switch (job->op) {
    case TFS_OPENAT: {
      int fd;
      do {
        fd = openat(job->fd, job->name, job->flags | O_CLOEXEC);
      } while (fd < 0 && errno == EINTR);
      if (fd < 0)
        job->error = errno ? errno : EIO;
      else
        job->result_fd = fd;
      return;
    }
#if defined(__linux__)
    case TFS_STATAT:
      job->error = tfs_statx(job->fd, job->name, AT_SYMLINK_NOFOLLOW,
                             &job->stat);
      return;
    case TFS_FSTAT:
      job->error = tfs_statx(job->fd, "", AT_EMPTY_PATH, &job->stat);
      return;
    case TFS_LSTAT:
      job->error = tfs_statx(AT_FDCWD, job->name, AT_SYMLINK_NOFOLLOW,
                             &job->stat);
      return;
#else
    case TFS_STATAT:
    case TFS_FSTAT:
    case TFS_LSTAT: {
      struct stat st;
      int rc = job->op == TFS_STATAT
                   ? fstatat(job->fd, job->name, &st, AT_SYMLINK_NOFOLLOW)
               : job->op == TFS_FSTAT ? fstat(job->fd, &st)
                                      : lstat(job->name, &st);
      if (rc != 0)
        job->error = errno ? errno : EIO;
      else
        tfs_from_stat(&st, &job->stat);
      return;
    }
#endif
  }
  job->error = EINVAL;
}

static bool tfs_set_bigint_u(napi_env env, napi_value out, const char *key,
                             uint64_t value) {
  napi_value v;
  return napi_create_bigint_uint64(env, value, &v) == napi_ok &&
         napi_set_named_property(env, out, key, v) == napi_ok;
}

static bool tfs_set_bigint_s(napi_env env, napi_value out, const char *key,
                             int64_t value) {
  napi_value v;
  return napi_create_bigint_int64(env, value, &v) == napi_ok &&
         napi_set_named_property(env, out, key, v) == napi_ok;
}

static bool tfs_set_u32(napi_env env, napi_value out, const char *key,
                        uint32_t value) {
  napi_value v;
  return napi_create_uint32(env, value, &v) == napi_ok &&
         napi_set_named_property(env, out, key, v) == napi_ok;
}

static napi_value tfs_stat_value(napi_env env, const tfs_stat *st) {
  napi_value out;
  // Saturates instead of wrapping: a birth time before the epoch is refused
  // by the reader (it needs a positive one).
  int64_t birth = st->birth_sec > 0 && st->birth_sec < INT64_MAX / 1000000000
                      ? st->birth_sec * 1000000000 + st->birth_nsec
                      : 0;
  if (napi_create_object(env, &out) != napi_ok ||
      !tfs_set_bigint_u(env, out, "dev", st->dev) ||
      !tfs_set_bigint_u(env, out, "ino", st->ino) ||
      !tfs_set_bigint_u(env, out, "nlink", st->nlink) ||
      !tfs_set_bigint_s(env, out, "size", st->size) ||
      !tfs_set_bigint_s(env, out, "birthtimeNs", birth) ||
      !tfs_set_u32(env, out, "mode", st->mode))
    return NULL;
#if defined(__linux__)
  if (!tfs_set_u32(env, out, "statxMask", st->mask)) return NULL;
#endif
  return out;
}

static void tfs_reject(napi_env env, napi_deferred deferred, int error) {
  napi_value code = NULL, message = NULL, err = NULL;
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
    napi_value ignored;
    napi_get_and_clear_last_exception(env, &ignored);
  }
  if (napi_create_string_utf8(env, tfs_errno_name(error), NAPI_AUTO_LENGTH,
                              &code) == napi_ok &&
      napi_create_string_utf8(env, "Transcript file-system call failed.",
                              NAPI_AUTO_LENGTH, &message) == napi_ok &&
      napi_create_error(env, code, message, &err) == napi_ok)
    napi_reject_deferred(env, deferred, err);
}

static void tfs_complete(napi_env env, napi_status status, void *data) {
  tfs_job *job = data;
  napi_value value = NULL;
  if (status == napi_ok && job->error == 0) {
    if (job->op == TFS_OPENAT) {
      if (napi_create_int32(env, job->result_fd, &value) != napi_ok) {
        close(job->result_fd);
        value = NULL;
      }
    } else {
      value = tfs_stat_value(env, &job->stat);
    }
  } else if (status != napi_ok && job->op == TFS_OPENAT && job->error == 0 &&
             job->result_fd >= 0) {
    // The work ran but the promise cannot carry the descriptor: close it.
    close(job->result_fd);
  }
  if (value)
    napi_resolve_deferred(env, job->deferred, value);
  else
    tfs_reject(env, job->deferred, job->error ? job->error : EIO);
  napi_delete_async_work(env, job->work);
  tfs_job_free(job);
}

static bool tfs_get_fd(napi_env env, napi_value value, int *out) {
  int32_t fd = -1;
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number ||
      napi_get_value_int32(env, value, &fd) != napi_ok || fd < 0)
    return false;
  double check = 0;
  if (napi_get_value_double(env, value, &check) != napi_ok ||
      check != (double)fd)
    return false;
  *out = fd;
  return true;
}

static char *tfs_copy_string(napi_env env, napi_value value, size_t maximum,
                             size_t *length) {
  napi_valuetype type;
  size_t size = 0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string ||
      napi_get_value_string_utf8(env, value, NULL, 0, &size) != napi_ok ||
      size == 0 || size > maximum)
    return NULL;
  char *text = calloc(size + 1, 1);
  size_t copied = 0;
  if (!text ||
      napi_get_value_string_utf8(env, value, text, size + 1, &copied) !=
          napi_ok ||
      copied != size || strlen(text) != size) {
    free(text);
    return NULL;
  }
  *length = size;
  return text;
}

static napi_value tfs_start(napi_env env, napi_callback_info info, tfs_op op) {
  size_t argc = 3;
  napi_value argv[3];
  size_t expected = op == TFS_OPENAT ? 3 : op == TFS_STATAT ? 2 : 1;
  tfs_job *job = calloc(1, sizeof *job);
  if (!job) {
    throw_code(env, "EIO", "Transcript file-system call refused.");
    return NULL;
  }
  job->op = op;
  job->fd = -1;
  job->result_fd = -1;
  bool ok = napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok &&
            argc == expected;
  size_t length = 0;
  if (ok && op != TFS_LSTAT) ok = tfs_get_fd(env, argv[0], &job->fd);
  if (ok && (op == TFS_OPENAT || op == TFS_STATAT)) {
    job->name = tfs_copy_string(env, argv[1], TFS_MAX_NAME, &length);
    ok = job->name && tfs_valid_name(job->name, length);
  }
  if (ok && op == TFS_LSTAT) {
    job->name = tfs_copy_string(env, argv[0], TFS_MAX_PATH, &length);
    ok = job->name && job->name[0] == '/';
  }
  if (ok && op == TFS_OPENAT) {
    int32_t flags = 0;
    ok = napi_get_value_int32(env, argv[2], &flags) == napi_ok &&
         // Read-only opens only: never create, truncate or write.
         (flags & O_ACCMODE) == O_RDONLY &&
         (flags & (O_CREAT | O_TRUNC | O_APPEND)) == 0;
    job->flags = flags;
  }
  if (!ok) {
    tfs_job_free(job);
    throw_code(env, "ERR_TRANSCRIPT_FS_ARGUMENT",
               "Transcript file-system call is invalid.");
    return NULL;
  }
  napi_value promise = NULL, name = NULL;
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok) {
    tfs_job_free(job);
    throw_code(env, "EIO", "Transcript file-system call refused.");
    return NULL;
  }
  if (napi_create_string_utf8(env, "canopy.transcriptFs", NAPI_AUTO_LENGTH,
                              &name) == napi_ok &&
      napi_create_async_work(env, NULL, name, tfs_execute, tfs_complete, job,
                             &job->work) == napi_ok) {
    if (napi_queue_async_work(env, job->work) == napi_ok) return promise;
    napi_delete_async_work(env, job->work);
  }
  tfs_reject(env, job->deferred, EIO);
  tfs_job_free(job);
  return promise;
}

static napi_value transcript_open_at(napi_env env, napi_callback_info info) {
  return tfs_start(env, info, TFS_OPENAT);
}

static napi_value transcript_stat_at(napi_env env, napi_callback_info info) {
  return tfs_start(env, info, TFS_STATAT);
}

static napi_value transcript_fstat(napi_env env, napi_callback_info info) {
  return tfs_start(env, info, TFS_FSTAT);
}

static napi_value transcript_lstat(napi_env env, napi_callback_info info) {
  return tfs_start(env, info, TFS_LSTAT);
}

#endif

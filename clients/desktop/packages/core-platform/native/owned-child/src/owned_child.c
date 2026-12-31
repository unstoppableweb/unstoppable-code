// Owned daemon root for startup rollback (Darwin and Linux).
//
// The root is spawned with posix_spawn as a new session and process-group
// leader. Its exit is observed with waitid(WNOWAIT), which leaves it
// unreaped, so its PID, and with it the group ID, cannot be reused until this
// addon reaps it. Group signals are sent only through a validated, owned,
// unreaped handle. Errors carry fixed text: no paths, arguments, or input.
//
// A launcher-channel spawn (Darwin and Linux) also hands the child one end of a
// socketpair as fd 3. The parent end stays in the record and never reaches JS
// as a descriptor.
#if defined(__linux__)
// POSIX_SPAWN_SETSID and posix_spawn_file_actions_addclosefrom_np.
#define _GNU_SOURCE
#elif !defined(__APPLE__)
#error "core-owned-child supports Darwin and Linux only"
#endif

#include <node_api.h>

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifdef __APPLE__
#include <bsm/libbsm.h>
#include <libproc.h>
#include <mach/mach.h>
#include <sys/socket.h>
#include <sys/ucred.h>
#include <sys/un.h>
#else
#include <dirent.h>
#include <pthread.h>
#include <sys/syscall.h>
#include <sys/stat.h>
#include <sys/vfs.h>
// UAPI constants may be newer than the build host headers. The kernel must
// implement these options and pidfs; channel setup refuses otherwise.
#ifndef SO_PASSPIDFD
#define SO_PASSPIDFD 76
#endif
#ifndef SCM_PIDFD
#define SCM_PIDFD 4
#endif
#ifndef PID_FS_MAGIC
#define PID_FS_MAGIC 0x50494446
#endif
#include <stdio.h>
#endif

#define MAX_STDIN_BYTES 4096
#define MAX_STRING_BYTES (64 * 1024)
#define MAX_VECTOR 4096
#define GROUP_CAPACITY 4096
#define DEADLINE_MS 2000
#define CHANNEL_FD 3
#define MAX_CHANNEL_BYTES (64 * 1024)

typedef enum { OWNED, COMMITTED } handle_state;

typedef struct record {
  uint64_t serial;
  pid_t pid;
  handle_state state;
  bool delivered;
  // Parent end of the launcher channel, or -1.
  int channel;
  // Darwin only: the root's spawn-time pidversion; an exec changes it.
  int pidversion;
#ifdef __linux__
  int pidfd;
  struct linux_image *image;
  bool image_taken;
  uid_t uid;
  gid_t gid;
  bool launcher_end;
  bool channel_eof;
#endif
  // Bytes read from the channel: peer evidence waits for the peer's frame.
  uint64_t received;
  struct record *next;
} record;

// One list per load: a handle from another load or env is unrelated.
typedef struct {
  record *head;
#ifdef __linux__
  bool linux_channel_ready;
#endif
} instance;

// Process-wide, so a serial never resolves in a load that did not issue it.
static uint64_t next_serial = 0;

// The wrapped JS object names its issuing load and serial; records live in
// that load's instance.
typedef struct {
  const instance *owner;
  uint64_t serial;
} token;

static const napi_type_tag HANDLE_TAG = {0x6f776e6564636869ULL,
                                         0x6c642d68616e646cULL};

typedef enum { ROOT_LOST, ROOT_RUNNING, ROOT_EXITED } root_state;
#ifdef __linux__
static bool linux_pidfs(int fd, struct stat *identity);
static void linux_image_close(record *item);
#endif

static void throw_code(napi_env env, const char *code, const char *message) {
  napi_throw_error(env, code, message);
}

static int64_t now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static void sleep_ms(long ms) {
  struct timespec t = {0, ms * 1000000L};
  while (nanosleep(&t, &t) == -1 && errno == EINTR) {
  }
}

// Leaves the root waitable. ROOT_LOST means it is no longer this process's
// unreaped child (reaped elsewhere), so its PID must never be signaled.
static root_state inspect_root(pid_t pid, siginfo_t *info) {
  siginfo_t local;
  siginfo_t *out = info ? info : &local;
  for (;;) {
    memset(out, 0, sizeof *out);
    if (waitid(P_PID, (id_t)pid, out, WEXITED | WNOWAIT | WNOHANG) == 0)
      return out->si_pid == pid ? ROOT_EXITED : ROOT_RUNNING;
    if (errno != EINTR) return ROOT_LOST;
  }
}

// Members of the root's group other than the root. -1 when the bounded
// enumeration fails or may be truncated. Callers hold the root unreaped, so a
// valid listing always contains the root: one without it (including an empty
// one) is a failure, never an empty group.
#ifdef __APPLE__
// Zombies included. proc_listpids returns bytes; proc_listpgrppids returns a
// PID count, so it is not used.
static int group_members(pid_t pid) {
  pid_t pids[GROUP_CAPACITY];
  errno = 0;
  int bytes =
      proc_listpids(PROC_PGRP_ONLY, (uint32_t)pid, pids, (int)sizeof pids);
  if (bytes <= 0 || bytes >= (int)sizeof pids || bytes % (int)sizeof(pid_t))
    return -1;
  int count = 0;
  bool root = false;
  for (int n = 0; n < bytes / (int)sizeof(pid_t); n++) {
    if (pids[n] == pid)
      root = true;
    else if (pids[n] > 0)
      count++;
  }
  return root ? count : -1;
}
#else
typedef enum { PROC_FAILED = -1, PROC_OTHER, PROC_EXITED, PROC_LIVE } proc_kind;

// Classifies /proc/<entry>/stat against `group`. PROC_OTHER covers another
// group and a process already gone; PROC_EXITED a zombie whose last thread is
// gone (a zombie leader still counts its live threads).
static proc_kind classify(const char *entry, pid_t group) {
  char file[64], text[512];
  if (snprintf(file, sizeof file, "/proc/%s/stat", entry) >= (int)sizeof file)
    return PROC_FAILED;
  int fd;
  do {
    fd = open(file, O_RDONLY | O_CLOEXEC);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) return errno == ENOENT || errno == ESRCH ? PROC_OTHER : PROC_FAILED;
  ssize_t size;
  do {
    size = read(fd, text, sizeof text - 1);
  } while (size < 0 && errno == EINTR);
  int failure = errno;
  close(fd);
  if (size < 0) return failure == ESRCH ? PROC_OTHER : PROC_FAILED;
  if (size == 0) return PROC_OTHER;
  text[size] = '\0';
  // The command name may contain ')' and spaces. After the last ')' come
  // state, ppid and pgrp; num_threads is the 18th field, after 14 skipped.
  const char *rest = strrchr(text, ')');
  char state;
  int parent, pgrp;
  long threads;
  if (!rest || sscanf(rest + 1,
                      " %c %d %d %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s %*s "
                      "%*s %*s %*s %ld",
                      &state, &parent, &pgrp, &threads) != 4)
    return PROC_FAILED;
  if (pgrp != group) return PROC_OTHER;
  return (state == 'Z' || state == 'X') && threads <= 1 ? PROC_EXITED
                                                        : PROC_LIVE;
}

static bool numeric(const char *name) {
  if (!*name) return false;
  for (const char *at = name; *at; at++)
    if (*at < '0' || *at > '9') return false;
  return true;
}

// A bounded scan of /proc. Exited members are not counted: they hold nothing
// and cannot fork, and they may never be reaped (a container's PID 1, or a
// CLI running as PID 1, need not reap orphans). The scan is not a snapshot,
// so callers trust an empty result only after a group signal.
static int group_members(pid_t pid) {
  DIR *proc = opendir("/proc");
  if (!proc) return -1;
  int count = 0;
  bool root = false;
  bool failed = false;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(proc);
    if (!entry) {
      failed = errno != 0;
      break;
    }
    if (!numeric(entry->d_name)) continue;
    proc_kind kind = classify(entry->d_name, pid);
    if (kind == PROC_FAILED) {
      failed = true;
      break;
    }
    if (kind == PROC_OTHER) continue;
    if (strtol(entry->d_name, NULL, 10) == (long)pid)
      root = true;
    else if (kind == PROC_LIVE && ++count >= GROUP_CAPACITY - 1) {
      failed = true;
      break;
    }
  }
  closedir(proc);
  return failed || !root ? -1 : count;
}
#endif

// SIGKILL to the root's group. Darwin answers EPERM, not ESRCH, while a member
// is exiting or once only the exited root remains; Linux signals the zombie
// root and answers 0. Callers confirm the stop by enumeration and reaping, so
// a lasting EPERM runs into their deadline.
static bool signal_group(pid_t pid) {
  return kill(-pid, SIGKILL) == 0 || errno == ESRCH || errno == EPERM;
}

// Members left before an uncommitted exited root is reaped. Linux signals the
// group first: once it is signaled no member can fork, so the scan that
// follows misses none.
static int settled_members(pid_t pid) {
#ifdef __linux__
  if (!signal_group(pid)) return -1;
#endif
  return group_members(pid);
}

static bool reap(pid_t pid) {
  int status = 0;
  pid_t reaped;
  do {
    reaped = waitpid(pid, &status, WNOHANG);
  } while (reaped == -1 && errno == EINTR);
  return reaped == pid;
}

static void close_channel(record *item) {
#ifdef __linux__
  linux_image_close(item);
  if (item->pidfd >= 0) close(item->pidfd);
  item->pidfd = -1;
#endif
  if (item->channel < 0) return;
  close(item->channel);
  item->channel = -1;
}

static void free_record(record *item) {
  close_channel(item);
  free(item);
}

static void unlink_record(instance *inst, record *target) {
  for (record **at = &inst->head; *at; at = &(*at)->next)
    if (*at == target) {
      *at = target->next;
      free_record(target);
      return;
    }
}

// Synchronous rollback for paths that cannot wait on the event loop: host
// exit, env teardown, and a failed handle construction. Returns true once root and group are gone
// and the root is reaped.
static bool rollback_blocking(pid_t pid) {
  int64_t deadline = now_ms() + DEADLINE_MS;
  for (;;) {
    // The unreaped root reserves the group ID; never signal without it.
    root_state root = inspect_root(pid, NULL);
    if (root == ROOT_LOST) return false;
    if (root == ROOT_EXITED && settled_members(pid) == 0) return reap(pid);
    // Repeated: a member forked after the previous signal is caught next.
    if (!signal_group(pid)) return false;
    if (now_ms() >= deadline) return false;
    sleep_ms(10);
  }
}

static void report_teardown_failure(void) {
  static const char line[] = "Uncommitted child cleanup failed.\n";
  ssize_t ignored = write(STDERR_FILENO, line, sizeof line - 1);
  (void)ignored;
}

// Env teardown: an uncommitted handle is a startup that never committed, so
// its group is rolled back; committed daemons are left running.
static void env_cleanup(void *data) {
  instance *inst = data;
  record *item = inst->head;
  while (item) {
    record *next = item->next;
    if (item->state == OWNED && !rollback_blocking(item->pid))
      report_teardown_failure();
    free_record(item);
    item = next;
  }
  free(inst);
}

static void finalize_token(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  free(data);
}

// Resolves a handle issued by this load's spawn and not yet released. The
// instance arrives as callback data: env instance data is shared by every
// addon in the env, so it cannot identify this load.
static record *resolve_handle(napi_env env, instance *inst, napi_value value) {
  napi_valuetype type;
  bool tagged = false;
  void *data = NULL;
  if (inst && napi_typeof(env, value, &type) == napi_ok &&
      type == napi_object &&
      napi_check_object_type_tag(env, value, &HANDLE_TAG, &tagged) ==
          napi_ok &&
      tagged && napi_unwrap(env, value, &data) == napi_ok && data &&
      ((token *)data)->owner == inst) {
    uint64_t serial = ((token *)data)->serial;
    for (record *item = inst->head; item; item = item->next)
      if (item->serial == serial) return item;
  }
  throw_code(env, "ERR_OWNED_CHILD_HANDLE", "Owned child handle is invalid.");
  return NULL;
}

static record *handle_arg(napi_env env, napi_callback_info info,
                          instance **inst) {
  size_t argc = 1;
  napi_value argv[1];
  void *data = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, &data) != napi_ok ||
      argc != 1 || !data) {
    throw_code(env, "ERR_OWNED_CHILD_ARGUMENT", "Owned child call is invalid.");
    return NULL;
  }
  *inst = data;
  return resolve_handle(env, *inst, argv[0]);
}

static napi_value make_int(napi_env env, int64_t value) {
  napi_value out;
  napi_create_int64(env, value, &out);
  return out;
}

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

static napi_value make_state(napi_env env, const char *state) {
  napi_value out, text;
  napi_create_object(env, &out);
  napi_create_string_utf8(env, state, NAPI_AUTO_LENGTH, &text);
  napi_set_named_property(env, out, "state", text);
  return out;
}

// Copies a JS string without embedded NULs. Returns NULL with no exception
// pending; the caller throws one fixed error.
static char *copy_string(napi_env env, napi_value value) {
  napi_valuetype type;
  size_t size = 0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string ||
      napi_get_value_string_utf8(env, value, NULL, 0, &size) != napi_ok ||
      size > MAX_STRING_BYTES)
    return NULL;
  char *text = calloc(size + 1, 1);
  if (!text) return NULL;
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, value, text, size + 1, &copied) !=
          napi_ok ||
      copied != size || strlen(text) != size) {
    free(text);
    return NULL;
  }
  return text;
}

static void free_vector(char **items) {
  if (!items) return;
  for (char **at = items; *at; at++) free(*at);
  free(items);
}

static char **copy_vector(napi_env env, napi_value value, size_t minimum) {
  bool array = false;
  uint32_t length = 0;
  if (napi_is_array(env, value, &array) != napi_ok || !array ||
      napi_get_array_length(env, value, &length) != napi_ok ||
      length < minimum || length > MAX_VECTOR)
    return NULL;
  char **items = calloc((size_t)length + 1, sizeof *items);
  if (!items) return NULL;
  for (uint32_t n = 0; n < length; n++) {
    napi_value item;
    if (napi_get_element(env, value, n, &item) != napi_ok ||
        !(items[n] = copy_string(env, item))) {
      free_vector(items);
      return NULL;
    }
  }
  return items;
}

// channel_fd, when >= 0, is above fd 3 (raise_fd), so no stdio action
// replaces it before its dup2; stdin's dup2 runs first in case it is fd 3.
// A channel root starts suspended until its pidversion is read. Only fds 0-2
// (and the channel's fd 3) reach the child: Darwin closes the rest with
// CLOEXEC_DEFAULT, Linux with a closefrom action after the dup2 actions.
static int prepare_spawn(posix_spawnattr_t *attrs,
                         posix_spawn_file_actions_t *actions, int stdin_fd,
                         int channel_fd, int stderr_fd) {
  sigset_t defaults, mask;
  sigfillset(&defaults);
  sigemptyset(&mask);
#ifdef __APPLE__
  short flags = POSIX_SPAWN_CLOEXEC_DEFAULT |
                (channel_fd >= 0 ? POSIX_SPAWN_START_SUSPENDED : 0);
#else
  short flags = 0;
#endif
  int failed = posix_spawnattr_setflags(
      attrs, POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGDEF |
                 POSIX_SPAWN_SETSIGMASK | flags);
  failed = failed || posix_spawnattr_setsigdefault(attrs, &defaults);
  failed = failed || posix_spawnattr_setsigmask(attrs, &mask);
  failed = failed ||
           (stdin_fd >= 0
                ? posix_spawn_file_actions_adddup2(actions, stdin_fd, 0)
                : posix_spawn_file_actions_addopen(actions, 0, "/dev/null",
                                                   O_RDONLY, 0));
  // dup2 clears CLOEXEC on fd 3 only; the daemon sets it again at startup.
  failed = failed ||
           (channel_fd >= 0 &&
            posix_spawn_file_actions_adddup2(actions, channel_fd, CHANNEL_FD));
  failed = failed || posix_spawn_file_actions_addopen(actions, 1, "/dev/null",
                                                      O_WRONLY, 0);
  failed = failed ||
           (stderr_fd >= 0
                ? posix_spawn_file_actions_adddup2(actions, stderr_fd, 2)
                : posix_spawn_file_actions_addopen(actions, 2, "/dev/null",
                                                   O_WRONLY, 0));
#ifndef __APPLE__
  failed = failed || posix_spawn_file_actions_addclosefrom_np(
                         actions, channel_fd >= 0 ? CHANNEL_FD + 1 : 3);
#endif
  return failed;
}

// Bounded private handoff. A failure leaves the child to fail its own
// bounded read; the handle is still returned because the child exists.
static void write_all(int fd, const char *data, size_t size) {
  int64_t deadline = now_ms() + DEADLINE_MS;
  size_t written = 0;
  while (written < size) {
    ssize_t n = write(fd, data + written, size - written);
    if (n > 0) {
      written += (size_t)n;
      continue;
    }
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno != EAGAIN) return;
    int64_t left = deadline - now_ms();
    if (left <= 0) return;
    struct pollfd ready = {fd, POLLOUT, 0};
    if (poll(&ready, 1, (int)left) < 0 && errno != EINTR) return;
  }
}

#ifdef __APPLE__
static void write_stdin(int fd, const char *data, size_t size) {
  write_all(fd, data, size);
}
#else
// Linux has no per-descriptor SIGPIPE opt-out: a write to a pipe the child
// closed raises SIGPIPE on this thread, whose disposition the host owns. It
// stays blocked for the write, and one raised by the write is consumed.
static void write_stdin(int fd, const char *data, size_t size) {
  sigset_t pipe_signal, pending, previous;
  sigemptyset(&pipe_signal);
  sigaddset(&pipe_signal, SIGPIPE);
  sigemptyset(&pending);
  sigpending(&pending);
  bool was_pending = sigismember(&pending, SIGPIPE) == 1;
  if (pthread_sigmask(SIG_BLOCK, &pipe_signal, &previous) != 0) return;
  write_all(fd, data, size);
  if (!was_pending) {
    sigemptyset(&pending);
    sigpending(&pending);
    if (sigismember(&pending, SIGPIPE) == 1) {
      struct timespec none = {0, 0};
      while (sigtimedwait(&pipe_signal, NULL, &none) == -1 && errno == EINTR) {
      }
    }
  }
  pthread_sigmask(SIG_SETMASK, &previous, NULL);
}
#endif

static bool open_pipe(int fds[2]) {
  if (pipe(fds) != 0) return false;
  bool ok = fcntl(fds[0], F_SETFD, FD_CLOEXEC) == 0 &&
            fcntl(fds[1], F_SETFD, FD_CLOEXEC) == 0 &&
#ifdef __APPLE__
            fcntl(fds[1], F_SETNOSIGPIPE, 1) == 0 &&
#endif
            fcntl(fds[1], F_SETFL, O_NONBLOCK) == 0;
  if (!ok) {
    close(fds[0]);
    close(fds[1]);
    fds[0] = fds[1] = -1;
  }
  return ok;
}

// Moves a CLOEXEC descriptor above CHANNEL_FD.
static bool raise_fd(int *fd) {
  if (*fd > CHANNEL_FD) return true;
  int moved = fcntl(*fd, F_DUPFD_CLOEXEC, CHANNEL_FD + 1);
  if (moved < 0) return false;
  close(*fd);
  *fd = moved;
  return true;
}

// A capture failure is optional: the caller falls back to /dev/null.
static bool open_stderr_capture(int fds[2]) {
#ifdef __linux__
  if (pipe2(fds, O_CLOEXEC) != 0) return false;
  bool ok = true;
#else
  // Darwin has no pipe2; open_pipe marks its ends the same way. A spawn on
  // another thread between pipe() and fcntl() can inherit the write end and
  // delay EOF; the host's 500 ms post-exit drain deadline bounds that.
  if (pipe(fds) != 0) return false;
  bool ok = fcntl(fds[0], F_SETFD, FD_CLOEXEC) == 0 &&
            fcntl(fds[1], F_SETFD, FD_CLOEXEC) == 0;
#endif
  if (!ok || !raise_fd(&fds[0]) || !raise_fd(&fds[1])) {
    close(fds[0]);
    close(fds[1]);
    fds[0] = fds[1] = -1;
    return false;
  }
  return true;
}

// fds[0] stays with the parent, nonblocking; fds[1] becomes the child's fd 3.
// Both ends are CLOEXEC, so no other spawn in this process inherits either.
static bool open_channel(int fds[2]) {
#ifdef __linux__
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fds) != 0) return false;
#else
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, fds) != 0) return false;
#endif
  int on = 1;
  bool ok = fcntl(fds[0], F_SETFD, FD_CLOEXEC) == 0 &&
            fcntl(fds[1], F_SETFD, FD_CLOEXEC) == 0 &&
#ifdef __APPLE__
            setsockopt(fds[0], SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on) == 0 &&
#else
            setsockopt(fds[0], SOL_SOCKET, SO_PASSCRED, &on, sizeof on) == 0 &&
            setsockopt(fds[1], SOL_SOCKET, SO_PASSCRED, &on, sizeof on) == 0 &&
            setsockopt(fds[0], SOL_SOCKET, SO_PASSPIDFD, &on, sizeof on) == 0 &&
            setsockopt(fds[1], SOL_SOCKET, SO_PASSPIDFD, &on, sizeof on) == 0 &&
#endif
            fcntl(fds[0], F_SETFL, O_NONBLOCK) == 0 && raise_fd(&fds[1]);
  if (!ok) {
    close(fds[0]);
    close(fds[1]);
    fds[0] = fds[1] = -1;
  }
  return ok;
}

#ifdef __linux__
static bool linux_probe_channel(void);

// Cache success per load: the fork/reap probe is not part of each channel poll.
// Ordinary spawn needs none of these facilities.
static bool require_linux_channel(napi_env env, instance *inst) {
  if (!inst->linux_channel_ready) inst->linux_channel_ready = linux_probe_channel();
  if (!inst->linux_channel_ready)
    throw_code(env, "ERR_OWNED_CHILD_CHANNEL_UNSUPPORTED",
               "Linux launcher channels require stale-sender pidfds and pidfs.");
  return inst->linux_channel_ready;
}
#endif

#ifdef __APPLE__
// The audit token of a live task names its pid and pidversion.
static bool task_pidversion(pid_t pid, int *version) {
  mach_port_t name = MACH_PORT_NULL;
  if (task_name_for_pid(mach_task_self(), pid, &name) != KERN_SUCCESS)
    return false;
  audit_token_t token;
  mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
  kern_return_t status =
      task_info(name, TASK_AUDIT_TOKEN, (task_info_t)&token, &count);
  mach_port_deallocate(mach_task_self(), name);
  if (status != KERN_SUCCESS || audit_token_to_pid(token) != pid) return false;
  *version = audit_token_to_pidversion(token);
  return true;
}
#endif

// A record whose handle cannot be delivered: roll the child back here.
static napi_value fail_undelivered(napi_env env, instance *inst,
                                   record *item) {
#ifdef __linux__
  if (item->launcher_end) {
    unlink_record(inst, item);
    throw_code(env, "ERR_OWNED_CHILD_CHANNEL", "Owned child channel is unavailable.");
    return NULL;
  }
#endif
  bool cleaned = rollback_blocking(item->pid);
  if (cleaned) unlink_record(inst, item);
  else close_channel(item);
  throw_code(env, cleaned ? "ERR_OWNED_CHILD_SPAWN" : "ERR_OWNED_CHILD_CLEANUP",
             cleaned ? "Owned child could not be started."
                     : "Owned child cleanup did not complete.");
  return NULL;
}

// Wraps a fresh record; on failure the child is rolled back here, since no
// handle can be returned for it.
static napi_value make_handle(napi_env env, instance *inst, record *item,
                              int stderr_fd) {
  napi_value handle, result;
  token *tok = malloc(sizeof *tok);
  bool ok = tok && napi_create_object(env, &handle) == napi_ok &&
            napi_type_tag_object(env, handle, &HANDLE_TAG) == napi_ok;
  if (ok) {
    tok->owner = inst;
    tok->serial = item->serial;
    ok = napi_wrap(env, handle, tok, finalize_token, NULL, NULL) == napi_ok;
    if (ok) tok = NULL;
  }
  ok = ok && napi_create_object(env, &result) == napi_ok &&
       napi_set_named_property(env, result, "handle", handle) == napi_ok &&
       napi_set_named_property(env, result, "pid", make_int(env, item->pid)) ==
           napi_ok;
  if (ok && stderr_fd >= 0)
    ok = napi_set_named_property(env, result, "stderr",
                                 make_int(env, stderr_fd)) == napi_ok;
  free(tok);
  if (ok) {
    item->delivered = true;
    return result;
  }
  if (stderr_fd >= 0) close(stderr_fd);
  return fail_undelivered(env, inst, item);
}

static napi_value spawn_record(napi_env env, napi_callback_info info,
                               bool channel) {
  size_t argc = 5;
  napi_value argv[5];
  void *data = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, &data) != napi_ok ||
      (argc != 4 && argc != 5) || !data) {
    throw_code(env, "ERR_OWNED_CHILD_ARGUMENT", "Owned child call is invalid.");
    return NULL;
  }
  napi_valuetype stdin_type = napi_undefined;
  napi_typeof(env, argv[3], &stdin_type);
  bool capture_stderr = false;
  if (argc == 5 &&
      napi_get_value_bool(env, argv[4], &capture_stderr) != napi_ok) {
    throw_code(env, "ERR_OWNED_CHILD_ARGUMENT", "Owned child call is invalid.");
    return NULL;
  }
  char *executable = copy_string(env, argv[0]);
  char **args = copy_vector(env, argv[1], 1);
  char **environment = copy_vector(env, argv[2], 0);
  char *input = stdin_type == napi_null ? NULL : copy_string(env, argv[3]);
  bool valid = executable && executable[0] == '/' && args && environment &&
               (stdin_type == napi_null || (input && strlen(input) <= MAX_STDIN_BYTES));
  for (char **at = environment; valid && *at; at++)
    valid = strchr(*at, '=') != NULL && **at != '=';
#ifdef __linux__
  if (valid && channel && !require_linux_channel(env, data)) {
    free(executable);
    free_vector(args);
    free_vector(environment);
    free(input);
    return NULL;
  }
#endif
  record *item = valid ? calloc(1, sizeof *item) : NULL;
  int fds[2] = {-1, -1};
  int pair[2] = {-1, -1};
  int stderr_pipe[2] = {-1, -1};
  pid_t pid = 0;
  int spawn_error = -1;
  int version = 0;
#ifdef __linux__
  int pidfd = -1;
  if (item) item->pidfd = -1;
#endif
  bool started = false;
  if (item && (!input || open_pipe(fds)) && (!channel || open_channel(pair))) {
    // Diagnostics must not consume descriptors needed for the handoff. A
    // capture failure leaves both ends absent and fd 2 mapped to /dev/null.
    if (capture_stderr) open_stderr_capture(stderr_pipe);
    posix_spawnattr_t attrs;
    posix_spawn_file_actions_t actions;
    if (posix_spawnattr_init(&attrs) == 0) {
      if (posix_spawn_file_actions_init(&actions) == 0) {
        if (!prepare_spawn(&attrs, &actions, fds[0], pair[1], stderr_pipe[1]))
          spawn_error =
              posix_spawn(&pid, executable, &actions, &attrs, args, environment);
        posix_spawn_file_actions_destroy(&actions);
      }
      posix_spawnattr_destroy(&attrs);
    }
    // The child end lives only in the child.
    if (pair[1] >= 0) close(pair[1]);
    if (stderr_pipe[1] >= 0) {
      close(stderr_pipe[1]);
      stderr_pipe[1] = -1;
    }
    if (fds[0] >= 0) close(fds[0]);
    // A channel root is read while still suspended, so even an immediate
    // exec changes its pidversion; peer evidence must match this one. It is
    // resumed before stdin is written and before any rollback, because
    // waitid(WEXITED) reports a stopped root as if it had exited.
    started = spawn_error == 0;
    if (started && channel) {
#ifdef __APPLE__
      bool captured = task_pidversion(pid, &version);
      started = kill(pid, SIGCONT) == 0 && captured;
#else
      // The unreaped child reserves the numeric PID while pidfd_open runs.
      pidfd = syscall(SYS_pidfd_open, pid, 0);
      struct stat identity;
      started = linux_pidfs(pidfd, &identity);
#endif
      if (!started) kill(pid, SIGKILL);
    }
    if (started && input) write_stdin(fds[1], input, strlen(input));
    if (fds[1] >= 0) close(fds[1]);
  } else if (fds[0] >= 0) {
    close(fds[0]);
    close(fds[1]);
  }
  if (stderr_pipe[1] >= 0) close(stderr_pipe[1]);
  free(executable);
  free_vector(args);
  free_vector(environment);
  free(input);
  if (spawn_error != 0 || pid <= 1) {
    if (pair[0] >= 0) close(pair[0]);
    if (stderr_pipe[0] >= 0) close(stderr_pipe[0]);
    free(item);
    // macOS too: an Endpoint Security exec denial surfaces only as EPERM.
    if (valid && spawn_error > 0) {
      napi_value message, error, number;
      napi_create_string_utf8(env, "Owned child could not be started.",
                              NAPI_AUTO_LENGTH, &message);
      napi_create_error(env, NULL, message, &error);
      napi_create_string_utf8(env, "ERR_OWNED_CHILD_SPAWN", NAPI_AUTO_LENGTH,
                              &message);
      napi_set_named_property(env, error, "code", message);
      napi_create_int32(env, spawn_error, &number);
      napi_set_named_property(env, error, "errno", number);
      napi_throw(env, error);
    } else
      throw_code(env, valid ? "ERR_OWNED_CHILD_SPAWN" : "ERR_OWNED_CHILD_ARGUMENT",
                 valid ? "Owned child could not be started."
                       : "Owned child call is invalid.");
    return NULL;
  }
  instance *inst = data;
  item->serial = __atomic_add_fetch(&next_serial, 1, __ATOMIC_RELAXED);
  item->pid = pid;
  item->state = OWNED;
  item->channel = pair[0];
  item->pidversion = version;
#ifdef __linux__
  item->pidfd = pidfd;
  item->uid = getuid();
  item->gid = getgid();
#endif
  item->next = inst->head;
  inst->head = item;
  if (!started) {
    if (stderr_pipe[0] >= 0) close(stderr_pipe[0]);
    return fail_undelivered(env, inst, item);
  }
  return make_handle(env, inst, item, stderr_pipe[0]);
}

// spawn(executable, argv, envPairs, stdin | null) -> { handle, pid }
static napi_value spawn_child(napi_env env, napi_callback_info info) {
  return spawn_record(env, info, false);
}

// spawnChannel(executable, argv, envPairs, stdin | null) -> { handle, pid }
// As spawn, plus the launcher channel on the child's fd 3.
static napi_value spawn_channel(napi_env env, napi_callback_info info) {
  return spawn_record(env, info, true);
}

// observe(handle) -> { state: 'running' | 'lost' } | { state: 'exited', code, signal }
static napi_value observe(napi_env env, napi_callback_info info) {
  instance *inst;
  record *item = handle_arg(env, info, &inst);
  if (!item) return NULL;
  siginfo_t status;
  switch (inspect_root(item->pid, &status)) {
    case ROOT_RUNNING:
      return make_state(env, "running");
    case ROOT_LOST:
      return make_state(env, "lost");
    case ROOT_EXITED:
      break;
  }
  napi_value out = make_state(env, "exited");
  bool exited = status.si_code == CLD_EXITED;
  bool killed = status.si_code == CLD_KILLED || status.si_code == CLD_DUMPED;
  napi_set_named_property(env, out, "code",
                          exited ? make_int(env, status.si_status)
                                 : make_null(env));
  napi_set_named_property(env, out, "signal",
                          killed ? make_int(env, status.si_status)
                                 : make_null(env));
  return out;
}

static bool require_owned(napi_env env, record *item) {
  if (item->state == OWNED) return true;
  throw_code(env, "ERR_OWNED_CHILD_COMMITTED",
             "Owned child is committed and cannot be stopped.");
  return false;
}

static bool require_waitable(napi_env env, record *item, root_state *state) {
  *state = inspect_root(item->pid, NULL);
  if (*state != ROOT_LOST) return true;
  throw_code(env, "ERR_OWNED_CHILD_LOST", "Owned child ownership was lost.");
  return false;
}

// stopGroup(handle): SIGKILL to the owned group of an unreaped root.
static napi_value stop_group(napi_env env, napi_callback_info info) {
  instance *inst;
  record *item = handle_arg(env, info, &inst);
  root_state root;
  if (!item || !require_owned(env, item) || !require_waitable(env, item, &root))
    return NULL;
  if (!signal_group(item->pid)) {
    throw_code(env, "ERR_OWNED_CHILD_SIGNAL", "Owned child could not be signaled.");
    return NULL;
  }
  return make_bool(env, true);
}

// members(handle) -> live group members other than the root.
static napi_value members(napi_env env, napi_callback_info info) {
  instance *inst;
  record *item = handle_arg(env, info, &inst);
  root_state root;
  if (!item || !require_waitable(env, item, &root)) return NULL;
  int count = group_members(item->pid);
  if (count < 0) {
    throw_code(env, "ERR_OWNED_CHILD_ENUMERATION",
               "Owned child group could not be enumerated.");
    return NULL;
  }
  return make_int(env, count);
}

// release(handle) -> true once reaped; false while the root runs or, for an
// uncommitted handle, while its group has members. Only a stop releases an
// uncommitted handle, so Linux may signal its group here.
static napi_value release(napi_env env, napi_callback_info info) {
  instance *inst;
  record *item = handle_arg(env, info, &inst);
  root_state root;
  if (!item || !require_waitable(env, item, &root)) return NULL;
  if (root != ROOT_EXITED) return make_bool(env, false);
  if (item->state == OWNED) {
    int count = settled_members(item->pid);
    if (count < 0) {
      throw_code(env, "ERR_OWNED_CHILD_ENUMERATION",
                 "Owned child group could not be enumerated.");
      return NULL;
    }
    if (count > 0) return make_bool(env, false);
  }
  if (!reap(item->pid)) {
    throw_code(env, "ERR_OWNED_CHILD_LOST", "Owned child ownership was lost.");
    return NULL;
  }
  unlink_record(inst, item);
  return make_bool(env, true);
}

// commit(handle): drops kill authority; the root stays reapable. An exited
// root is refused: its surviving group must be rolled back, not disowned.
static napi_value commit(napi_env env, napi_callback_info info) {
  instance *inst;
  record *item = handle_arg(env, info, &inst);
  root_state root;
  if (!item || !require_owned(env, item) || !require_waitable(env, item, &root))
    return NULL;
  if (root == ROOT_EXITED) {
    throw_code(env, "ERR_OWNED_CHILD_EXITED", "Owned child exited before commit.");
    return NULL;
  }
  item->state = COMMITTED;
  return make_bool(env, true);
}

// rollbackSync(handle) -> true once the group is gone and the root reaped.
// Blocks up to the deadline; for host exit, where no timer can run.
static napi_value rollback_sync(napi_env env, napi_callback_info info) {
  instance *inst;
  record *item = handle_arg(env, info, &inst);
  if (!item || !require_owned(env, item)) return NULL;
  if (!rollback_blocking(item->pid)) return make_bool(env, false);
  unlink_record(inst, item);
  return make_bool(env, true);
}

// Only failed handle constructions: never touches another caller's delivered child.
static napi_value rollback_undelivered(napi_env env, napi_callback_info info) {
  size_t argc = 0;
  void *data = NULL;
  if (napi_get_cb_info(env, info, &argc, NULL, NULL, &data) != napi_ok || !data)
    return NULL;
  instance *inst = data;
  bool complete = true;
  for (record *item = inst->head; item;) {
    record *next = item->next;
    if (!item->delivered && item->state == OWNED) {
      if (rollback_blocking(item->pid)) unlink_record(inst, item);
      else complete = false;
    }
    item = next;
  }
  return make_bool(env, complete);
}

// Resolves (handle, ...) for a channel call; `extra` arguments follow.
static record *channel_args(napi_env env, napi_callback_info info,
                            napi_value *extra, size_t count) {
  size_t argc = 3;
  napi_value argv[3];
  void *data = NULL;
  if (count > 2 ||
      napi_get_cb_info(env, info, &argc, argv, NULL, &data) != napi_ok ||
      argc != count + 1 || !data) {
    throw_code(env, "ERR_OWNED_CHILD_ARGUMENT", "Owned child call is invalid.");
    return NULL;
  }
  record *item = resolve_handle(env, data, argv[0]);
  if (!item) return NULL;
  if (item->channel < 0) {
    throw_code(env, "ERR_OWNED_CHILD_CHANNEL",
               "Owned child channel is unavailable.");
    return NULL;
  }
  for (size_t n = 0; n < count; n++) extra[n] = argv[n + 1];
  return item;
}

static void channel_failed(napi_env env, record *item) {
  close_channel(item);
  throw_code(env, "ERR_OWNED_CHILD_CHANNEL",
             "Owned child channel is unavailable.");
}

#ifdef __linux__
// pidfs (Linux 6.9+) gives every process instance a stable inode shared by
// independently opened pidfds, including SCM_PIDFD. Anonymous pidfd inodes on
// older kernels cannot prove equality, so the channel has no fallback there.
static bool linux_pidfs(int fd, struct stat *identity) {
  struct statfs fs;
  return fd >= 0 && fstatfs(fd, &fs) == 0 && fs.f_type == PID_FS_MAGIC &&
         fstat(fd, identity) == 0;
}

static bool linux_sender(record *item, int sender) {
  struct stat expected, actual;
  return linux_pidfs(item->pidfd, &expected) && linux_pidfs(sender, &actual) &&
         expected.st_dev == actual.st_dev && expected.st_ino == actual.st_ino;
}

// pidfd is instance/liveness custody, not an exec generation or code identity.
static bool linux_live(record *item) {
  struct pollfd fd = {item->pidfd, POLLIN, 0};
  int result;
  do { result = poll(&fd, 1, 0); } while (result < 0 && errno == EINTR);
  return item->pidfd >= 0 && result == 0;
}

// SO_PEERCRED on a socketpair identifies its creator, not its writers. Every
// returned byte instead passes recvmsg's SCM_CREDENTIALS check. Linux splits
// stream receives at credential boundaries, even when payloads coalesce.
static ssize_t linux_receive(record *item, void *bytes, size_t size) {
  union {
    struct cmsghdr align;
    char bytes[CMSG_SPACE(sizeof(struct ucred)) + CMSG_SPACE(sizeof(int)) +
               CMSG_SPACE(sizeof(int) * 16)];
  } control;
  struct iovec vector = {bytes, size};
  struct msghdr msg = {0};
  msg.msg_iov = &vector;
  msg.msg_iovlen = 1;
  msg.msg_control = control.bytes;
  msg.msg_controllen = sizeof control.bytes;
  ssize_t n = recvmsg(item->channel, &msg, MSG_DONTWAIT | MSG_CMSG_CLOEXEC);
  if (n < 0) return n;
  bool valid = !(msg.msg_flags & (MSG_CTRUNC | MSG_TRUNC));
  unsigned credentials = 0, pidfds = 0;
  for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c; c = CMSG_NXTHDR(&msg, c)) {
    size_t remaining = msg.msg_controllen - ((char *)c - (char *)msg.msg_control);
    if (c->cmsg_len < CMSG_LEN(0) || c->cmsg_len > remaining) {
      valid = false;
      break;
    }
    if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) {
      // Even refused ancillary messages transfer descriptors: close all of them.
      size_t count = (c->cmsg_len - CMSG_LEN(0)) / sizeof(int);
      int *fds = (int *)CMSG_DATA(c);
      for (size_t i = 0; i < count; i++) close(fds[i]);
      valid = false;
    } else if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_PIDFD &&
               c->cmsg_len == CMSG_LEN(sizeof(int))) {
      int sender;
      memcpy(&sender, CMSG_DATA(c), sizeof sender);
      pidfds++;
      bool matches = linux_sender(item, sender);
      close(sender);
      valid = valid && matches;
    } else if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_CREDENTIALS &&
               c->cmsg_len == CMSG_LEN(sizeof(struct ucred))) {
      struct ucred cred;
      memcpy(&cred, CMSG_DATA(c), sizeof cred);
      credentials++;
      // Linux translates values into the receiver's PID/user namespaces.
      // Defaults are sender tgid and real uid/gid; explicit creds may use its
      // own pid and real/effective/saved ids. CAP_SYS_ADMIN in the active PID
      // namespace's owning user ns / CAP_SETUID or CAP_SETGID in the sender's
      // user ns permit overrides; SCM_PIDFD follows that credential pid.
      // Such capable impersonation is outside L1, not prevented by pidfd.
      valid = valid && cred.pid == item->pid && cred.uid == item->uid &&
              cred.gid == item->gid;
    } else {
      valid = false;
    }
  }
  if (n > 0 && (!valid || credentials != 1 || pidfds != 1)) {
    errno = EACCES;
    return -1;
  }
  return n;
}

// SCM_PIDFD must survive reaping, not just exit (upstream Linux 6.17+).
// Hold the expected pidfd before waitpid releases the numeric PID reservation.
static bool linux_probe_channel(void) {
  int pair[2] = {-1, -1};
  if (!open_channel(pair)) return false;
  pid_t child = fork();
  if (child == 0) {
    // Only async-signal-safe calls after fork in the multithreaded Node host.
    close(pair[0]);
    ssize_t n;
    do { n = write(pair[1], "!", 1); } while (n < 0 && errno == EINTR);
    _exit(n == 1 ? 0 : 1);
  }
  close(pair[1]);
  bool available = false;
  if (child > 0) {
    record peer = {0};
    peer.channel = pair[0];
    peer.pid = child;
    peer.uid = getuid();
    peer.gid = getgid();
    peer.pidfd = syscall(SYS_pidfd_open, child, 0);
    int status = 0;
    pid_t reaped;
    do { reaped = waitpid(child, &status, 0); } while (reaped < 0 && errno == EINTR);
    if (reaped == child && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
      char byte = 0;
      ssize_t n;
      do { n = linux_receive(&peer, &byte, 1); } while (n < 0 && errno == EINTR);
      available = n == 1 && byte == '!';
    }
    if (peer.pidfd >= 0) close(peer.pidfd);
  }
  close(pair[0]);
  return available;
}

static napi_value channel_peer(napi_env env, napi_callback_info info) {
  record *item = channel_args(env, info, NULL, 0);
  if (!item) return NULL;
  if (!linux_live(item)) return make_state(env, "refused");
  if (!item->received) return make_state(env, "refused");
  napi_value out = make_state(env, "connected");
  napi_set_named_property(env, out, "pid", make_int(env, item->pid));
  napi_set_named_property(env, out, "uid", make_int(env, item->uid));
  napi_set_named_property(env, out, "gid", make_int(env, item->gid));
  return out;
}


// L2 pins the observed ELF inode, not a pathname later reopened for hashing.
// procfs and pidfd are bracketed to bind /proc observations to L1's instance.
typedef struct linux_image {
  int proc;
  int executable;
  struct stat file;
  pid_t parent;
  pid_t local_parent;
  char start[32];
  char boot[64];
  char command[MAX_STRING_BYTES];
  size_t command_size;
} linux_image;

static void linux_image_close(record *item) {
  linux_image *image = item->image;
  item->image = NULL;
  if (!image) return;
  if (image->proc >= 0) close(image->proc);
  if (image->executable >= 0) close(image->executable);
  free(image);
}

static ssize_t linux_read_at(int directory, const char *name, char *out, size_t capacity) {
  int fd = openat(directory, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (fd < 0) return -1;
  size_t total = 0;
  while (total < capacity) {
    ssize_t n = read(fd, out + total, capacity - total);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) { close(fd); return -1; }
    if (!n) break;
    total += (size_t)n;
  }
  close(fd);
  if (total == capacity) return -1;
  out[total] = 0;
  return (ssize_t)total;
}

static bool linux_process_stat(int proc, pid_t *parent, char start[32]) {
  char bytes[8192];
  if (linux_read_at(proc, "stat", bytes, sizeof bytes) <= 0) return false;
  // comm may contain spaces and ')'; fields start after its final ')'.
  char *end = strrchr(bytes, ')');
  if (!end || end[1] != ' ') return false;
  char *save = NULL, *part = strtok_r(end + 2, " ", &save);
  for (int field = 3; part; field++, part = strtok_r(NULL, " ", &save)) {
    if (field == 3 && (!strcmp(part, "Z") || !strcmp(part, "X"))) return false;
    if (field == 4) {
      char *tail = NULL;
      long value = strtol(part, &tail, 10);
      if (!tail || *tail || value <= 1 || value > INT32_MAX) return false;
      *parent = (pid_t)value;
    }
    if (field == 22) {
      size_t n = strlen(part);
      if (!n || n >= 32 || strspn(part, "0123456789") != n || !strcmp(part, "0")) return false;
      memcpy(start, part, n + 1);
      return true;
    }
  }
  return false;
}

static bool linux_file_same(const struct stat *a, const struct stat *b) {
  return S_ISREG(a->st_mode) && S_ISREG(b->st_mode) && a->st_nlink && b->st_nlink &&
    a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_size == b->st_size &&
    a->st_mode == b->st_mode && a->st_uid == b->st_uid && a->st_gid == b->st_gid &&
    a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec &&
    a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
}

// Detect disconnects even when no reader has observed EOF yet. Do not consume
// queued bytes here: L1 still owns sender attribution and final-byte draining.
static bool linux_image_channel_live(record *item) {
  if (item->channel < 0 || item->channel_eof) return false;
  struct pollfd fd = {item->channel, POLLRDHUP, 0};
  int result;
  do { result = poll(&fd, 1, 0); } while (result < 0 && errno == EINTR);
  return result == 0;
}

static bool linux_image_current(record *item) {
  linux_image *image = item->image;
  if (!image || !linux_image_channel_live(item) || !item->received || !linux_live(item) ||
      getppid() != image->local_parent) return false;
  struct stat held, observed;
  pid_t parent = 0;
  char start[32], command[MAX_STRING_BYTES];
  ssize_t n = linux_read_at(image->proc, "cmdline", command, sizeof command);
  bool valid = n > 0 && (size_t)n == image->command_size &&
    !memcmp(command, image->command, (size_t)n) &&
    linux_process_stat(image->proc, &parent, start) && parent == image->parent &&
    !strcmp(start, image->start) &&
    fstat(image->executable, &held) == 0 &&
    fstatat(image->proc, "exe", &observed, 0) == 0 &&
    linux_file_same(&image->file, &held) && linux_file_same(&held, &observed);
  // starttime/pidfd survives exec: an away-and-back exec is NOT detected.
  return valid && linux_live(item) && linux_image_channel_live(item);
}

static napi_value linux_migration_image(napi_env env, napi_callback_info info) {
  record *item = channel_args(env, info, NULL, 0);
  if (!item) return NULL;
  if (item->image_taken || item->channel_eof || !item->received || !linux_live(item)) return make_state(env, "refused");
  item->image_taken = true;
  linux_image *image = calloc(1, sizeof *image);
  if (!image) return make_state(env, "refused");
  image->proc = image->executable = -1;
  item->image = image;
  image->local_parent = getppid();
  char name[64];
  snprintf(name, sizeof name, "/proc/%d", item->pid);
  image->proc = open(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  struct statfs fs;
  int peer = syscall(SYS_pidfd_open, item->pid, 0);
  bool valid = image->proc >= 0 && fstatfs(image->proc, &fs) == 0 &&
    fs.f_type == 0x9fa0 && linux_sender(item, peer) && linux_live(item);
  if (peer >= 0) close(peer);
  if (valid) image->executable = openat(image->proc, "exe", O_RDONLY | O_CLOEXEC);
  unsigned char magic[4];
  valid = valid && image->executable >= 0 &&
    pread(image->executable, magic, sizeof magic, 0) == sizeof magic &&
    !memcmp(magic, "\177ELF", sizeof magic) &&
    fstat(image->executable, &image->file) == 0 &&
    linux_process_stat(image->proc, &image->parent, image->start);
  ssize_t n = valid ? linux_read_at(image->proc, "cmdline", image->command, sizeof image->command) : -1;
  valid = valid && n > 1 && image->command[n - 1] == 0;
  if (valid) image->command_size = (size_t)n;
  ssize_t boot = valid ? linux_read_at(AT_FDCWD, "/proc/sys/kernel/random/boot_id", image->boot, sizeof image->boot) : -1;
  if (boot == 37 && image->boot[36] == '\n') image->boot[36] = 0;
  else valid = false;
  if (!valid || !linux_image_current(item)) {
    linux_image_close(item);
    return make_state(env, "refused");
  }
  napi_value out = make_state(env, "captured"), text, command;
  napi_set_named_property(env, out, "pid", make_int(env, item->pid));
  napi_set_named_property(env, out, "parentPid", make_int(env, image->parent));
  napi_set_named_property(env, out, "localPid", make_int(env, getpid()));
  napi_set_named_property(env, out, "localParentPid", make_int(env, image->local_parent));
  napi_set_named_property(env, out, "fd", make_int(env, image->executable));
  napi_create_string_utf8(env, image->start, NAPI_AUTO_LENGTH, &text);
  napi_set_named_property(env, out, "startTime", text);
  napi_create_string_utf8(env, image->boot, NAPI_AUTO_LENGTH, &text);
  napi_set_named_property(env, out, "bootId", text);
  snprintf(name, sizeof name, "%llu:%llu", (unsigned long long)image->file.st_dev, (unsigned long long)image->file.st_ino);
  napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &text);
  napi_set_named_property(env, out, "fileId", text);
  napi_create_string_utf8(env, item->launcher_end ? "launcher" : "daemon", NAPI_AUTO_LENGTH, &text);
  napi_set_named_property(env, out, "role", text);
  napi_create_buffer_copy(env, image->command_size, image->command, NULL, &command);
  napi_set_named_property(env, out, "command", command);
  return out;
}

static napi_value linux_migration_current(napi_env env, napi_callback_info info) {
  record *item = channel_args(env, info, NULL, 0);
  return item ? make_bool(env, linux_image_current(item)) : NULL;
}

static napi_value linux_migration_close(napi_env env, napi_callback_info info) {
  instance *inst;
  record *item = handle_arg(env, info, &inst);
  if (!item) return NULL;
  linux_image_close(item);
  return make_bool(env, true);
}

// Only a directly spawned child may adopt fd 3. The endpoint remains native,
// nonblocking and CLOEXEC; descendants writing an explicitly passed copy fail
// the receiver's per-receive credential comparison, including after bootstrap.
static napi_value connect_linux_launcher(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  void *data = NULL;
  int64_t expected = 0;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, &data) != napi_ok ||
      argc != 1 || !data ||
      napi_get_value_int64(env, argv[0], &expected) != napi_ok ||
      expected <= 1 || expected > INT32_MAX) {
    throw_code(env, "ERR_OWNED_CHILD_ARGUMENT", "Owned child call is invalid.");
    return NULL;
  }
  if (!require_linux_channel(env, data)) return NULL;
  struct ucred creator;
  socklen_t length = sizeof creator;
  int type = 0;
  socklen_t type_length = sizeof type;
  int on = 1;
  int pidfd = -1, channel = -1;
  bool valid = getppid() == expected &&
      getsockopt(CHANNEL_FD, SOL_SOCKET, SO_TYPE, &type, &type_length) == 0 &&
      type == SOCK_STREAM &&
      getsockopt(CHANNEL_FD, SOL_SOCKET, SO_PEERCRED, &creator, &length) == 0 &&
      length == sizeof creator && creator.pid == expected &&
      creator.uid == getuid() && creator.gid == getgid();
  if (valid) pidfd = syscall(SYS_pidfd_open, (pid_t)expected, 0);
  struct stat identity;
  valid = valid && linux_pidfs(pidfd, &identity) && getppid() == expected;
  if (valid) channel = fcntl(CHANNEL_FD, F_DUPFD_CLOEXEC, CHANNEL_FD + 1);
  valid = valid && channel >= 0 &&
      fcntl(CHANNEL_FD, F_SETFD, FD_CLOEXEC) == 0 &&
      setsockopt(channel, SOL_SOCKET, SO_PASSCRED, &on, sizeof on) == 0 &&
      setsockopt(channel, SOL_SOCKET, SO_PASSPIDFD, &on, sizeof on) == 0 &&
      fcntl(channel, F_SETFL, O_NONBLOCK) == 0;
  record *item = valid ? calloc(1, sizeof *item) : NULL;
  if (!item) {
    if (channel >= 0) close(channel);
    if (pidfd >= 0) close(pidfd);
    throw_code(env, "ERR_OWNED_CHILD_CHANNEL", "Owned child channel is unavailable.");
    return NULL;
  }
  close(CHANNEL_FD);
  item->serial = __atomic_add_fetch(&next_serial, 1, __ATOMIC_RELAXED);
  item->pid = (pid_t)expected;
  item->pidfd = pidfd;
  item->uid = creator.uid;
  item->gid = creator.gid;
  item->channel = channel;
  item->launcher_end = true;
  item->state = COMMITTED;
  instance *inst = data;
  item->next = inst->head;
  inst->head = item;
  return make_handle(env, inst, item, -1);
}
#endif

// channelRead(handle, max) -> Buffer (empty while nothing is ready) | null at
// end of stream. A read error closes the channel.
static napi_value channel_read(napi_env env, napi_callback_info info) {
  napi_value extra[1];
  record *item = channel_args(env, info, extra, 1);
  if (!item) return NULL;
  int64_t max = 0;
  if (napi_get_value_int64(env, extra[0], &max) != napi_ok || max < 1 ||
      max > MAX_CHANNEL_BYTES) {
    throw_code(env, "ERR_OWNED_CHILD_ARGUMENT", "Owned child call is invalid.");
    return NULL;
  }
#ifdef __linux__
  if (item->channel_eof) return make_null(env);
#endif
  char bytes[MAX_CHANNEL_BYTES];
  ssize_t n;
  do {
#ifdef __APPLE__
    n = read(item->channel, bytes, (size_t)max);
#else
    n = linux_receive(item, bytes, (size_t)max);
#endif
  } while (n < 0 && errno == EINTR);
#ifdef __linux__
  // A co-holder cannot keep a dead peer's channel pending forever. Queued
  // attributed bytes are drained first, even after a custody query refuses.
  if (n < 0 && errno == EAGAIN && !linux_live(item)) {
    // The peer may have sent its last bytes between recvmsg and the death check.
    // Once dead it cannot send again: only a second empty receive proves EOF.
    do { n = linux_receive(item, bytes, (size_t)max); } while (n < 0 && errno == EINTR);
    if (n < 0 && errno == EAGAIN) n = 0;
  }
  if (n == 0) {
    item->channel_eof = true;
    if (item->pidfd >= 0) close(item->pidfd);
    item->pidfd = -1;
  }
#endif
  if (n == 0) return make_null(env);
  if (n < 0 && errno != EAGAIN) {
    channel_failed(env, item);
    return NULL;
  }
  size_t size = n > 0 ? (size_t)n : 0;
  item->received += size;
  napi_value out;
  if (napi_create_buffer_copy(env, size, bytes, NULL, &out) != napi_ok)
    return NULL;
  return out;
}

// channelWrite(handle, Uint8Array) -> bytes written; 0 while the peer is not
// reading. A write error, such as a closed peer, closes the channel.
static napi_value channel_write(napi_env env, napi_callback_info info) {
  napi_value extra[1];
  record *item = channel_args(env, info, extra, 1);
  if (!item) return NULL;
  bool typed = false;
  napi_typedarray_type type;
  size_t length = 0;
  void *bytes = NULL;
  if (napi_is_typedarray(env, extra[0], &typed) != napi_ok || !typed ||
      napi_get_typedarray_info(env, extra[0], &type, &length, &bytes, NULL,
                               NULL) != napi_ok ||
      type != napi_uint8_array || length < 1 || length > MAX_CHANNEL_BYTES) {
    throw_code(env, "ERR_OWNED_CHILD_ARGUMENT", "Owned child call is invalid.");
    return NULL;
  }
#ifdef __linux__
  if (!linux_live(item)) {
    channel_failed(env, item);
    return NULL;
  }
#endif
  ssize_t n;
  do {
#ifdef __APPLE__
    n = write(item->channel, bytes, length);
#else
    n = send(item->channel, bytes, length, MSG_NOSIGNAL);
#endif
  } while (n < 0 && errno == EINTR);
  if (n < 0 && errno != EAGAIN) {
    channel_failed(env, item);
    return NULL;
  }
  return make_int(env, n > 0 ? n : 0);
}

#ifdef __APPLE__
static napi_value refused(napi_env env, const char *reason) {
  napi_value out = make_state(env, "refused"), text;
  napi_create_string_utf8(env, reason, NAPI_AUTO_LENGTH, &text);
  napi_set_named_property(env, out, "reason", text);
  return out;
}

// channelPeer(handle) -> { state: 'peer', pid, pidversion, token } |
// { state: 'refused', reason }. The kernel reports the last process to use
// the peer end, so this is meaningful only after the peer's first frame. The
// unreaped root reserves its pid; the spawn-time pidversion refuses an exec.
static napi_value channel_peer(napi_env env, napi_callback_info info) {
  record *item = channel_args(env, info, NULL, 0);
  if (!item) return NULL;
  if (inspect_root(item->pid, NULL) != ROOT_RUNNING)
    return refused(env, "not_running");
  if (item->received == 0) return refused(env, "no_frame");
  audit_token_t token;
  socklen_t size = sizeof token;
  if (getsockopt(item->channel, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) !=
          0 ||
      size != sizeof token)
    return refused(env, "not_connected");
  if (audit_token_to_pid(token) != item->pid)
    return refused(env, "pid_mismatch");
  if (audit_token_to_pidversion(token) != item->pidversion)
    return refused(env, "pidversion_changed");
  napi_value out = make_state(env, "peer"), bytes;
  if (napi_create_buffer_copy(env, sizeof token, &token, NULL, &bytes) !=
      napi_ok)
    return NULL;
  napi_set_named_property(env, out, "pid", make_int(env, item->pid));
  napi_set_named_property(env, out, "pidversion",
                          make_int(env, item->pidversion));
  napi_set_named_property(env, out, "token", bytes);
  return out;
}

#endif

// channelClose(handle) -> true; idempotent. Reaping the root also closes it.
static napi_value channel_close(napi_env env, napi_callback_info info) {
  instance *inst;
  record *item = handle_arg(env, info, &inst);
  if (!item) return NULL;
  close_channel(item);
  return make_bool(env, true);
}

#ifdef __linux__
// Node's rename() can replace an independent empty directory. Linux publication
// needs renameat2(RENAME_NOREPLACE); never emulate it with a stat/rename pair.
static int migration_parent(char *path, char **leaf) {
  if (!path || path[0] != '/' || !path[1]) return -1;
  int parent = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (parent < 0) return -1;
  char *component = path + 1;
  for (;;) {
    char *slash = strchr(component, '/');
    if (slash) *slash = 0;
    if (!*component || !strcmp(component, ".") || !strcmp(component, "..")) break;
    if (!slash) { *leaf = component; return parent; }
    int child = openat(parent, component,
      O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    close(parent);
    if (child < 0) return -1;
    parent = child;
    component = slash + 1;
  }
  close(parent);
  return -1;
}

static napi_value migration_rename(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  char *from = NULL, *to = NULL, *identity = NULL, *from_name = NULL, *to_name = NULL;
  int from_parent = -1, to_parent = -1;
  bool ok = false;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 3) goto done;
  from = copy_string(env, args[0]);
  to = copy_string(env, args[1]);
  identity = copy_string(env, args[2]);
  if (!from || !to || !identity) goto done;
  from_parent = migration_parent(from, &from_name);
  to_parent = migration_parent(to, &to_name);
  struct stat source;
  char observed[96];
  if (from_parent < 0 || to_parent < 0 ||
      fstatat(from_parent, from_name, &source, AT_SYMLINK_NOFOLLOW) ||
      !S_ISDIR(source.st_mode) || source.st_uid != geteuid()) goto done;
  snprintf(observed, sizeof observed, "%llu:%llu",
    (unsigned long long)source.st_dev, (unsigned long long)source.st_ino);
  if (strcmp(observed, identity)) goto done;
  // RENAME_NOREPLACE = 1. ENOSYS/EINVAL/unsupported filesystem fail closed.
  ok = syscall(SYS_renameat2, from_parent, from_name, to_parent, to_name, 1) == 0;
done:
  if (from_parent >= 0) close(from_parent);
  if (to_parent >= 0) close(to_parent);
  free(from); free(to); free(identity);
  if (!ok) {
    throw_code(env, "ERR_MIGRATION_RENAME", "No-replace directory rename refused; preserve both trees and the journal.");
    return NULL;
  }
  return make_bool(env, true);
}
#endif

// Bot memory folder commit (Darwin and Linux, CAN-7392). Node has no
// renameat, linkat or unlinkat, so a rename, hard link or removal by absolute
// path resolves the parent folder again after the caller checked it. Here
// each parent folder is reached from the anchor (the real `<data>/bots`)
// through O_NOFOLLOW directory handles, the handle must be the folder the
// caller checked (device and inode), each entry must still be the regular
// file the caller checked (or absent where it expected none), and the
// operation runs relative to that handle. A folder swapped or relinked after
// the check is refused; one moved after the open keeps the handle, so the
// operation never lands in another folder. What stays between the entry
// check and the call is an entry swapped inside that same checked folder: a
// rename or link never follows the names it is given, and the result stays
// in the checked folder. Errors carry fixed text, no paths: an errno code
// for a failed call, ERR_MEMORY_FOLDER_CHANGED for a folder or entry that is
// not the one checked, ERR_MEMORY_FOLDER_COMMIT for malformed arguments.
#define MEMORY_FOLDER_CHANGED "ERR_MEMORY_FOLDER_CHANGED"
#define MEMORY_FOLDER_ABSENT "absent"

static const char *memory_errno_code(int error) {
  if (error == ENOENT) return "ENOENT";
  if (error == EEXIST) return "EEXIST";
  if (error == EXDEV) return "EXDEV";
  if (error == EPERM) return "EPERM";
  if (error == EACCES) return "EACCES";
  if (error == ENOTSUP || error == EOPNOTSUPP) return "ENOTSUP";
  if (error == EMLINK) return "EMLINK";
  if (error == ENOSYS) return "ENOSYS";
  if (error == ENOSPC) return "ENOSPC";
  if (error == EROFS) return "EROFS";
  if (error == EBUSY) return "EBUSY";
  if (error == EISDIR || error == ENOTDIR || error == ELOOP ||
      error == ENOTEMPTY)
    return MEMORY_FOLDER_CHANGED;
  return "EIO";
}

static bool memory_component(const char *name) {
  return name[0] && strcmp(name, ".") && strcmp(name, "..") &&
         !strchr(name, '/');
}

static bool memory_identity(const struct stat *info, const char *expected) {
  char observed[64];
  snprintf(observed, sizeof observed, "%llu:%llu",
           (unsigned long long)info->st_dev, (unsigned long long)info->st_ino);
  return !strcmp(observed, expected);
}

// Opens the folder that all but the last of `components` name below
// `anchor`, never following a link, and checks it is the folder `identity`
// names. Returns its handle and the last component in *leaf, or -1 with
// *code set.
static int memory_folder(const char *anchor, char **components,
                         const char *identity, const char **leaf,
                         const char **code) {
  size_t count = 0;
  while (components[count]) count++;
  *code = MEMORY_FOLDER_CHANGED;
  if (anchor[0] != '/' || count == 0) return -1;
  for (size_t n = 0; n < count; n++)
    if (!memory_component(components[n])) return -1;
  int folder = open(anchor, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (folder < 0) {
    *code = errno == ENOENT ? "ENOENT" : MEMORY_FOLDER_CHANGED;
    return -1;
  }
  for (size_t n = 0; n + 1 < count; n++) {
    int child = openat(folder, components[n],
                       O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    int error = errno;
    close(folder);
    if (child < 0) {
      *code = error == ENOENT ? "ENOENT" : MEMORY_FOLDER_CHANGED;
      return -1;
    }
    folder = child;
  }
  struct stat info;
  if (fstat(folder, &info) || !S_ISDIR(info.st_mode) ||
      !memory_identity(&info, identity)) {
    close(folder);
    return -1;
  }
  *leaf = components[count - 1];
  *code = NULL;
  return folder;
}

// NULL when `name` in `folder` is the regular file `identity` names, or is
// absent where `identity` is "absent"; otherwise the error code. A missing
// source is ENOENT, as for rename; a missing target that was checked
// present is a changed entry.
static const char *memory_entry(int folder, const char *name,
                                const char *identity, bool source) {
  struct stat info;
  bool absent = !strcmp(identity, MEMORY_FOLDER_ABSENT);
  if (fstatat(folder, name, &info, AT_SYMLINK_NOFOLLOW)) {
    if (errno != ENOENT) return memory_errno_code(errno);
    if (source) return "ENOENT";
    return absent ? NULL : MEMORY_FOLDER_CHANGED;
  }
  if (absent) return source ? MEMORY_FOLDER_CHANGED : "EEXIST";
  return S_ISREG(info.st_mode) && memory_identity(&info, identity)
             ? NULL
             : MEMORY_FOLDER_CHANGED;
}

// A rename that never replaces an entry at the target (CAN-9912): the
// "absent" target the caller checked stays free until the rename lands, so a
// file created there after the check is refused with EEXIST, not
// overwritten. Linux renameat2(RENAME_NOREPLACE), Darwin
// renameatx_np(RENAME_EXCL); where the file system has neither, linkat (which
// never replaces a name) and then unlinkat of the source. If that unlinkat
// fails the file keeps both names and the call fails: no name is removed
// that the call did not create.
static int memory_rename_noreplace(int from_fd, const char *from_name,
                                   int to_fd, const char *to_name) {
#if defined(__APPLE__)
  if (renameatx_np(from_fd, from_name, to_fd, to_name, RENAME_EXCL) == 0)
    return 0;
  if (errno != ENOTSUP && errno != EINVAL) return -1;
#elif defined(__linux__) && defined(SYS_renameat2)
  if (syscall(SYS_renameat2, from_fd, from_name, to_fd, to_name,
              (unsigned int)(1U << 0)) == 0)
    return 0;
  if (errno != EINVAL && errno != ENOSYS && errno != ENOTSUP &&
      errno != EOPNOTSUPP)
    return -1;
#endif
  if (linkat(from_fd, from_name, to_fd, to_name, 0)) return -1;
  return unlinkat(from_fd, from_name, 0);
}

// folderEntryCommit("mkdir" | "rmdir", anchor, dir, parentFolder, dirEntry)
// (CAN-9912): creates a private (0700) directory, or removes an empty one,
// relative to the parent folder handle memory_folder reaches and checks.
// "mkdir" takes dirEntry "absent" and never replaces a name (EEXIST);
// "rmdir" takes the directory's "<dev>:<ino>" and removes it only while the
// name is still that directory (never a link), and only when empty.
static const char *memory_directory(const char *anchor, char **components,
                                    const char *folder_id,
                                    const char *entry_id, bool making) {
  const char *name = NULL;
  const char *code = MEMORY_FOLDER_CHANGED;
  if (making != !strcmp(entry_id, MEMORY_FOLDER_ABSENT))
    return "ERR_MEMORY_FOLDER_COMMIT";
  int folder = memory_folder(anchor, components, folder_id, &name, &code);
  if (folder < 0) return code;
  struct stat entry;
  if (making)
    code = mkdirat(folder, name, 0700) ? memory_errno_code(errno) : NULL;
  else if (fstatat(folder, name, &entry, AT_SYMLINK_NOFOLLOW))
    code = memory_errno_code(errno);
  else if (!S_ISDIR(entry.st_mode) || !memory_identity(&entry, entry_id))
    code = MEMORY_FOLDER_CHANGED;
  else
    code = unlinkat(folder, name, AT_REMOVEDIR) ? memory_errno_code(errno)
                                                : NULL;
  close(folder);
  return code;
}

// folderEntryCommit("unlink", anchor, from, fromFolder, fromEntry)
// folderEntryCommit("rename" | "link", anchor, from, fromFolder, fromEntry,
//                   to, toFolder, toEntry)
// `from` and `to` are the components below `anchor`, the entry name last;
// the folder and entry identities are "<dev>:<ino>", or "absent" for a
// target the caller found free. A rename to an "absent" target never
// replaces a name created after the check (memory_rename_noreplace).
static napi_value folder_entry_commit(napi_env env, napi_callback_info info) {
  size_t argc = 8;
  napi_value args[8];
  char *operation = NULL, *anchor = NULL, *from_folder = NULL,
       *from_entry = NULL, *to_folder = NULL, *to_entry = NULL;
  char **from = NULL, **to = NULL;
  const char *from_name = NULL, *to_name = NULL;
  int from_fd = -1, to_fd = -1;
  const char *code = "ERR_MEMORY_FOLDER_COMMIT";
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
      (argc != 5 && argc != 8))
    goto done;
  operation = copy_string(env, args[0]);
  anchor = copy_string(env, args[1]);
  from = copy_vector(env, args[2], 1);
  from_folder = copy_string(env, args[3]);
  from_entry = copy_string(env, args[4]);
  if (!operation || !anchor || !from || !from_folder || !from_entry) goto done;
  bool making = !strcmp(operation, "mkdir");
  if (making || !strcmp(operation, "rmdir")) {
    if (argc == 5)
      code = memory_directory(anchor, from, from_folder, from_entry, making);
    goto done;
  }
  bool removal = !strcmp(operation, "unlink");
  bool renaming = !strcmp(operation, "rename");
  bool linking = !strcmp(operation, "link");
  if (removal ? argc != 5 : !(renaming || linking) || argc != 8) goto done;
  if (!strcmp(from_entry, MEMORY_FOLDER_ABSENT)) goto done;
  if (!removal) {
    to = copy_vector(env, args[5], 1);
    to_folder = copy_string(env, args[6]);
    to_entry = copy_string(env, args[7]);
    if (!to || !to_folder || !to_entry) goto done;
  }
  from_fd = memory_folder(anchor, from, from_folder, &from_name, &code);
  if (from_fd < 0) goto done;
  if (!removal) {
    to_fd = memory_folder(anchor, to, to_folder, &to_name, &code);
    if (to_fd < 0) goto done;
  }
  code = memory_entry(from_fd, from_name, from_entry, true);
  if (!code && !removal) code = memory_entry(to_fd, to_name, to_entry, false);
  if (code) goto done;
  bool exclusive = renaming && !strcmp(to_entry, MEMORY_FOLDER_ABSENT);
  int result =
      removal     ? unlinkat(from_fd, from_name, 0)
      : exclusive ? memory_rename_noreplace(from_fd, from_name, to_fd, to_name)
      : renaming  ? renameat(from_fd, from_name, to_fd, to_name)
                  : linkat(from_fd, from_name, to_fd, to_name, 0);
  code = result ? memory_errno_code(errno) : NULL;
done:
  if (from_fd >= 0) close(from_fd);
  if (to_fd >= 0) close(to_fd);
  free(operation); free(anchor); free(from_folder); free(from_entry);
  free(to_folder); free(to_entry);
  free_vector(from); free_vector(to);
  if (code) {
    throw_code(env, code, "Memory folder commit refused.");
    return NULL;
  }
  return make_bool(env, true);
}

// folderEntryUnlink(anchor, components, folder, entry) (CAN-9912): removes
// one name of any kind but a directory (a file, link, FIFO or socket) from
// the folder memory_folder reaches, after checking the entry is still the
// one `entry` names. unlinkat never follows the name, so a link removes the
// link itself. Errors are folderEntryCommit's.
static napi_value folder_entry_unlink(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  char *anchor = NULL, *folder_id = NULL, *entry_id = NULL;
  char **components = NULL;
  const char *name = NULL;
  int folder = -1;
  const char *code = "ERR_MEMORY_FOLDER_COMMIT";
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
      argc != 4)
    goto done;
  anchor = copy_string(env, args[0]);
  components = copy_vector(env, args[1], 1);
  folder_id = copy_string(env, args[2]);
  entry_id = copy_string(env, args[3]);
  if (!anchor || !components || !folder_id || !entry_id ||
      !strcmp(entry_id, MEMORY_FOLDER_ABSENT))
    goto done;
  folder = memory_folder(anchor, components, folder_id, &name, &code);
  if (folder < 0) {
    // Only the leaf may be gone; a missing folder is a changed one.
    if (!strcmp(code, "ENOENT")) code = MEMORY_FOLDER_CHANGED;
    goto done;
  }
  struct stat entry;
  if (fstatat(folder, name, &entry, AT_SYMLINK_NOFOLLOW))
    code = memory_errno_code(errno);
  else if (S_ISDIR(entry.st_mode) || !memory_identity(&entry, entry_id))
    code = MEMORY_FOLDER_CHANGED;
  else
    code = unlinkat(folder, name, 0) ? memory_errno_code(errno) : NULL;
done:
  if (folder >= 0) close(folder);
  free(anchor); free(folder_id); free(entry_id);
  free_vector(components);
  if (code) {
    throw_code(env, code, "Memory folder commit refused.");
    return NULL;
  }
  return make_bool(env, true);
}

#define CONFINED_WRITE_MAX_SEGMENTS 64
// 32 MiB: the largest store a caller persists (script-actions, CAN-9910).
#define CONFINED_WRITE_MAX_BYTES (32u * 1024u * 1024u)

static bool write_all_fd(int fd, const uint8_t *data, size_t length,
                         const char **code) {
  size_t written = 0;
  while (written < length) {
    ssize_t step = write(fd, data + written, length - written);
    if (step < 0) {
      if (errno == EINTR) continue;
      *code = memory_errno_code(errno);
      return false;
    }
    if (step == 0) {
      *code = "EIO";
      return false;
    }
    written += (size_t)step;
  }
  return true;
}

static bool deadline_expired(double deadline_ms) {
  if (!(deadline_ms > 0.0)) return false;
  struct timespec now;
  if (clock_gettime(CLOCK_REALTIME, &now) != 0) return false;
  double now_ms = (double)now.tv_sec * 1000.0 + (double)now.tv_nsec / 1e6;
  return now_ms >= deadline_ms;
}

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  napi_ref cancel_ref;
  const uint8_t *cancel_ptr;
  char *anchor;
  char *expected_root;
  char **dirs;
  size_t dir_count;
  char *filename;
  char *temp_name;
  uint8_t *content;
  size_t content_len;
  double deadline_ms;
  const char *code;
} confined_write_job;

static bool confined_write_cancelled(const confined_write_job *job) {
  return job->cancel_ptr != NULL &&
         __atomic_load_n(job->cancel_ptr, __ATOMIC_ACQUIRE) != 0;
}

static void confined_write_free(confined_write_job *job) {
  if (!job) return;
  free(job->anchor);
  free(job->expected_root);
  free_vector(job->dirs);
  free(job->filename);
  free(job->temp_name);
  free(job->content);
  free(job);
}

static bool revalidate_confined_chain(const char *anchor,
                                      const char *expected_root, char **dirs,
                                      size_t dir_count, const int *opened_fds,
                                      const dev_t *dir_dev,
                                      const ino_t *dir_ino) {
  int check_fd = open(anchor, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (check_fd < 0) return false;
  struct stat st;
  if (fstat(check_fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_nlink == 0 ||
      (st.st_mode & S_IWOTH) != 0 || st.st_dev != dir_dev[0] ||
      st.st_ino != dir_ino[0] || !memory_identity(&st, expected_root)) {
    close(check_fd);
    return false;
  }
  for (size_t i = 0; i < dir_count; i++) {
    int next_fd = openat(check_fd, dirs[i],
                         O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    close(check_fd);
    if (next_fd < 0) return false;
    if (fstat(next_fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_nlink == 0 ||
        (st.st_mode & S_IWOTH) != 0 || st.st_dev != dir_dev[i + 1] ||
        st.st_ino != dir_ino[i + 1]) {
      close(next_fd);
      return false;
    }
    check_fd = next_fd;
  }
  close(check_fd);
  for (size_t i = 0; i <= dir_count; i++) {
    if (fstat(opened_fds[i], &st) != 0 || !S_ISDIR(st.st_mode) ||
        st.st_nlink == 0 || (st.st_mode & S_IWOTH) != 0 ||
        st.st_dev != dir_dev[i] || st.st_ino != dir_ino[i]) {
      return false;
    }
  }
  return true;
}

static int renameat_noreplace(int dirfd, const char *from, const char *to) {
#if defined(__APPLE__)
  return renameatx_np(dirfd, from, dirfd, to, RENAME_EXCL);
#elif defined(__linux__) && defined(SYS_renameat2)
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1U << 0)
#endif
  return (int)syscall(SYS_renameat2, dirfd, from, dirfd, to,
                      (unsigned int)RENAME_NOREPLACE);
#else
  (void)dirfd;
  (void)from;
  (void)to;
  errno = ENOSYS;
  return -1;
#endif
}

// Creates a new directory with atomically proven creator identity by staging
// a private 0700 directory, capturing its fd + (st_dev, st_ino) while private,
// and installing it with no-replace semantics (renameatx_np RENAME_EXCL on
// Darwin, renameat2 RENAME_NOREPLACE on Linux). Only directories installed via
// this no-replace path set `*out_created = true` for rollback reclamation.
static int create_or_open_dir_confined(const char *anchor,
                                       const char *expected_root, char **dirs,
                                       size_t seg_idx, const int *opened_fds,
                                       const dev_t *dir_dev,
                                       const ino_t *dir_ino,
                                       const char *temp_name, int *out_fd,
                                       struct stat *out_st, bool *out_created) {
  int parent_fd = opened_fds[seg_idx];
  const char *name = dirs[seg_idx];
  *out_fd = -1;
  *out_created = false;
  if (!revalidate_confined_chain(anchor, expected_root, dirs, seg_idx,
                                 opened_fds, dir_dev, dir_ino)) {
    return -2;
  }
  char stage_name[256];
  int formatted =
      snprintf(stage_name, sizeof stage_name, ".d.%zu.%s", seg_idx, temp_name);
  if (formatted > 0 && (size_t)formatted < sizeof stage_name &&
      strcmp(stage_name, name) != 0 && mkdirat(parent_fd, stage_name, 0700) == 0) {
    int stage_fd = openat(parent_fd, stage_name,
                          O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat stage_st;
    // Empty directories report st_nlink == 1 on Btrfs/APFS/FUSE and 2 on
    // ext4/XFS; require st_nlink > 0 so unlinked directories are refused while
    // every POSIX filesystem is supported.
    bool stage_ok = stage_fd >= 0 && fstat(stage_fd, &stage_st) == 0 &&
                    S_ISDIR(stage_st.st_mode) &&
                    (stage_st.st_mode & S_IWOTH) == 0 &&
                    stage_st.st_uid == geteuid() && stage_st.st_nlink > 0;
    if (stage_ok) {
      if (renameat_noreplace(parent_fd, stage_name, name) == 0) {
        *out_fd = stage_fd;
        *out_st = stage_st;
        *out_created = true;
        return 0;
      }
      int saved_errno = errno;
      struct stat rb_st;
      if (revalidate_confined_chain(anchor, expected_root, dirs, seg_idx,
                                    opened_fds, dir_dev, dir_ino) &&
          fstatat(parent_fd, stage_name, &rb_st, AT_SYMLINK_NOFOLLOW) == 0 &&
          S_ISDIR(rb_st.st_mode) && rb_st.st_dev == stage_st.st_dev &&
          rb_st.st_ino == stage_st.st_ino) {
        unlinkat(parent_fd, stage_name, AT_REMOVEDIR);
      }
      close(stage_fd);
      if (saved_errno == EEXIST) {
        int existing = openat(parent_fd, name,
                              O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (existing < 0) return -1;
        if (fstat(existing, out_st) != 0 || !S_ISDIR(out_st->st_mode) ||
            (out_st->st_mode & S_IWOTH) != 0) {
          close(existing);
          errno = EACCES;
          return -2;
        }
        *out_fd = existing;
        return 0;
      }
      if (saved_errno != ENOSYS && saved_errno != ENOTSUP &&
          saved_errno != EOPNOTSUPP && saved_errno != EINVAL) {
        errno = saved_errno;
        return -1;
      }
    } else {
      if (stage_fd >= 0) close(stage_fd);
      errno = EACCES;
      return -2;
    }
  }
  // Fallback when staging name could not be formed or filesystem lacks
  // no-replace directory rename: create/open without claiming rollback ownership.
  if (!revalidate_confined_chain(anchor, expected_root, dirs, seg_idx,
                                 opened_fds, dir_dev, dir_ino)) {
    return -2;
  }
  if (mkdirat(parent_fd, name, 0700) != 0 && errno != EEXIST) return -1;
  int child = openat(parent_fd, name,
                     O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (child < 0) return -1;
  if (fstat(child, out_st) != 0 || !S_ISDIR(out_st->st_mode) ||
      (out_st->st_mode & S_IWOTH) != 0) {
    close(child);
    return -2;
  }
  *out_fd = child;
  return 0;
}

static void confined_write_execute(napi_env env, void *data) {
  (void)env;
  confined_write_job *job = (confined_write_job *)data;
  int fds[CONFINED_WRITE_MAX_SEGMENTS + 1];
  dev_t dir_dev[CONFINED_WRITE_MAX_SEGMENTS + 1];
  ino_t dir_ino[CONFINED_WRITE_MAX_SEGMENTS + 1];
  bool created[CONFINED_WRITE_MAX_SEGMENTS];
  for (size_t i = 0; i <= CONFINED_WRITE_MAX_SEGMENTS; i++) fds[i] = -1;
  memset(dir_dev, 0, sizeof dir_dev);
  memset(dir_ino, 0, sizeof dir_ino);
  memset(created, 0, sizeof created);
  int temp_fd = -1;
  bool temp_created = false;
  bool temp_identity_valid = false;
  struct stat temp_info;
  memset(&temp_info, 0, sizeof temp_info);
  bool committed = false;
  const char *code = "ERR_MEMORY_FOLDER_COMMIT";

  if (confined_write_cancelled(job)) {
    code = "ERR_OPERATION_CANCELLED";
    goto done;
  }
  if (deadline_expired(job->deadline_ms)) {
    code = "ERR_DEADLINE_EXCEEDED";
    goto done;
  }

  fds[0] = open(job->anchor, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fds[0] < 0) {
    code = errno == ENOENT ? "ENOENT" : MEMORY_FOLDER_CHANGED;
    goto done;
  }
  struct stat anchor_info;
  if (fstat(fds[0], &anchor_info) != 0 || !S_ISDIR(anchor_info.st_mode) ||
      (anchor_info.st_mode & S_IWOTH) != 0 ||
      !memory_identity(&anchor_info, job->expected_root)) {
    code = MEMORY_FOLDER_CHANGED;
    goto done;
  }
  dir_dev[0] = anchor_info.st_dev;
  dir_ino[0] = anchor_info.st_ino;

  for (size_t i = 0; i < job->dir_count; i++) {
    if (confined_write_cancelled(job)) {
      code = "ERR_OPERATION_CANCELLED";
      goto done;
    }
    if (deadline_expired(job->deadline_ms)) {
      code = "ERR_DEADLINE_EXCEEDED";
      goto done;
    }
    int child = openat(fds[i], job->dirs[i],
                       O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat dir_info;
    if (child < 0 && errno == ENOENT) {
      int rc = create_or_open_dir_confined(
          job->anchor, job->expected_root, job->dirs, i, fds, dir_dev, dir_ino,
          job->temp_name, &child, &dir_info, &created[i]);
      if (rc == -2) {
        code = MEMORY_FOLDER_CHANGED;
        goto done;
      }
      if (rc != 0) {
        code = errno == ENOENT ? "ENOENT" : memory_errno_code(errno);
        goto done;
      }
    } else if (child < 0) {
      code = errno == ENOENT ? "ENOENT" : memory_errno_code(errno);
      goto done;
    } else if (fstat(child, &dir_info) != 0 || !S_ISDIR(dir_info.st_mode) ||
               (dir_info.st_mode & S_IWOTH) != 0) {
      close(child);
      code = MEMORY_FOLDER_CHANGED;
      goto done;
    }
    fds[i + 1] = child;
    dir_dev[i + 1] = dir_info.st_dev;
    dir_ino[i + 1] = dir_info.st_ino;
  }

  int parent_fd = fds[job->dir_count];
  struct stat dest_info;
  if (fstatat(parent_fd, job->filename, &dest_info, AT_SYMLINK_NOFOLLOW) == 0) {
    if (!S_ISREG(dest_info.st_mode)) {
      code = MEMORY_FOLDER_CHANGED;
      goto done;
    }
  } else if (errno != ENOENT) {
    code = memory_errno_code(errno);
    goto done;
  }

  // Revalidate anchor and every ancestor directory identity BEFORE creating the
  // temp file so a parent directory already moved outside dataRoot never even
  // receives a staged payload.
  if (!revalidate_confined_chain(job->anchor, job->expected_root, job->dirs,
                                 job->dir_count, fds, dir_dev, dir_ino)) {
    code = MEMORY_FOLDER_CHANGED;
    goto done;
  }

  temp_fd = openat(parent_fd, job->temp_name,
                   O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (temp_fd < 0) {
    code = memory_errno_code(errno);
    goto done;
  }
  temp_created = true;

  if (fstat(temp_fd, &temp_info) != 0 || !S_ISREG(temp_info.st_mode) ||
      temp_info.st_nlink != 1) {
    code = MEMORY_FOLDER_CHANGED;
    goto done;
  }
  temp_identity_valid = true;

  if (job->content_len > 0 &&
      !write_all_fd(temp_fd, job->content, job->content_len, &code))
    goto done;

  while (fsync(temp_fd) != 0) {
    if (errno == EINTR) continue;
    code = memory_errno_code(errno);
    goto done;
  }
  if (close(temp_fd) != 0) {
    temp_fd = -1;
    code = memory_errno_code(errno);
    goto done;
  }
  temp_fd = -1;

  struct stat temp_after;
  if (fstatat(parent_fd, job->temp_name, &temp_after, AT_SYMLINK_NOFOLLOW) !=
          0 ||
      !S_ISREG(temp_after.st_mode) || temp_after.st_nlink != 1 ||
      temp_after.st_dev != temp_info.st_dev ||
      temp_after.st_ino != temp_info.st_ino) {
    code = MEMORY_FOLDER_CHANGED;
    goto done;
  }

  struct stat dest_after;
  if (fstatat(parent_fd, job->filename, &dest_after, AT_SYMLINK_NOFOLLOW) ==
      0) {
    if (!S_ISREG(dest_after.st_mode)) {
      code = MEMORY_FOLDER_CHANGED;
      goto done;
    }
  } else if (errno != ENOENT) {
    code = memory_errno_code(errno);
    goto done;
  }

  // Revalidate anchor and every ancestor directory identity after fsync() so
  // a concurrent move of the opened directory out of dataRoot is refused
  // before publication. Newly created directories are 0700 (owner-only) and
  // world-writable directories are refused; POSIX has no atomic kernel lock
  // against a same-UID process renaming an already-opened directory after this
  // check, so revalidating immediately before the cancel/deadline boundary and
  // renameat() is the tightest confinement boundary POSIX permits.
  if (!revalidate_confined_chain(job->anchor, job->expected_root, job->dirs,
                                 job->dir_count, fds, dir_dev, dir_ino)) {
    code = MEMORY_FOLDER_CHANGED;
    goto done;
  }

  // Final publish boundary: check cancellation and deadline immediately before
  // renameat() with no intervening filesystem syscalls.
  if (confined_write_cancelled(job)) {
    code = "ERR_OPERATION_CANCELLED";
    goto done;
  }
  if (deadline_expired(job->deadline_ms)) {
    code = "ERR_DEADLINE_EXCEEDED";
    goto done;
  }

  if (renameat(parent_fd, job->temp_name, parent_fd, job->filename) != 0) {
    code = memory_errno_code(errno);
    goto done;
  }
  committed = true;
  temp_created = false;
  code = NULL;

done:
  if (temp_fd >= 0) close(temp_fd);
  if (!committed) {
    // Only unlink the atomically created temp file and any directory installed
    // via no-replace staging when the parent chain is still confined under the
    // pinned dataRoot AND the named entry still matches the exact (st_dev,
    // st_ino) captured from the descriptor this job created.
    if (temp_created && temp_identity_valid && fds[job->dir_count] >= 0 &&
        revalidate_confined_chain(job->anchor, job->expected_root, job->dirs,
                                  job->dir_count, fds, dir_dev, dir_ino)) {
      struct stat rb_st;
      if (fstatat(fds[job->dir_count], job->temp_name, &rb_st,
                  AT_SYMLINK_NOFOLLOW) == 0 &&
          S_ISREG(rb_st.st_mode) && rb_st.st_dev == temp_info.st_dev &&
          rb_st.st_ino == temp_info.st_ino) {
        unlinkat(fds[job->dir_count], job->temp_name, 0);
      }
    }
    for (size_t i = job->dir_count; i > 0; i--) {
      if (created[i - 1] && fds[i - 1] >= 0 && fds[i] >= 0 &&
          revalidate_confined_chain(job->anchor, job->expected_root, job->dirs,
                                    i - 1, fds, dir_dev, dir_ino)) {
        struct stat rb_st;
        if (fstatat(fds[i - 1], job->dirs[i - 1], &rb_st,
                    AT_SYMLINK_NOFOLLOW) == 0 &&
            S_ISDIR(rb_st.st_mode) && rb_st.st_dev == dir_dev[i] &&
            rb_st.st_ino == dir_ino[i]) {
          unlinkat(fds[i - 1], job->dirs[i - 1], AT_REMOVEDIR);
        }
      }
    }
  }
  for (size_t i = 0; i <= CONFINED_WRITE_MAX_SEGMENTS; i++) {
    if (fds[i] >= 0) close(fds[i]);
  }
  job->code = code;
}

static void confined_write_complete(napi_env env, napi_status status,
                                    void *data) {
  confined_write_job *job = (confined_write_job *)data;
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
    napi_resolve_deferred(env, job->deferred, make_bool(env, true));
  }
  confined_write_free(job);
}

// confinedWriteAtomic(anchor, expectedRootIdentity, directorySegments,
//                     filename, tempName, content, deadlineEpochMs[, cancelFlag]):
// executes the entire atomic file write lifecycle on the libuv worker pool so
// blocking disk I/O and fsync never stall the daemon event loop, checking
// cancellation and deadline immediately before renameat().
static napi_value confined_write_atomic(napi_env env, napi_callback_info info) {
  size_t argc = 8;
  napi_value args[8];
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
      (argc != 7 && argc != 8)) {
    throw_code(env, "ERR_MEMORY_FOLDER_COMMIT", "Confined atomic write refused.");
    return NULL;
  }

  confined_write_job *job = calloc(1, sizeof *job);
  if (!job) {
    throw_code(env, "EIO", "Confined atomic write refused.");
    return NULL;
  }

  job->anchor = copy_string(env, args[0]);
  job->expected_root = copy_string(env, args[1]);
  job->dirs = copy_vector(env, args[2], 0);
  job->filename = copy_string(env, args[3]);
  job->temp_name = copy_string(env, args[4]);
  bool is_buffer = false;
  void *content_ptr = NULL;
  size_t content_len = 0;
  if (!job->anchor || job->anchor[0] != '/' || !job->expected_root ||
      !job->expected_root[0] || !job->dirs || !job->filename ||
      !job->temp_name || !memory_component(job->filename) ||
      !memory_component(job->temp_name) ||
      !strcmp(job->filename, job->temp_name) ||
      napi_is_buffer(env, args[5], &is_buffer) != napi_ok || !is_buffer ||
      napi_get_buffer_info(env, args[5], &content_ptr, &content_len) !=
          napi_ok ||
      content_len > CONFINED_WRITE_MAX_BYTES ||
      napi_get_value_double(env, args[6], &job->deadline_ms) != napi_ok) {
    confined_write_free(job);
    throw_code(env, "ERR_MEMORY_FOLDER_COMMIT", "Confined atomic write refused.");
    return NULL;
  }

  while (job->dirs[job->dir_count]) {
    if (job->dir_count >= CONFINED_WRITE_MAX_SEGMENTS ||
        !memory_component(job->dirs[job->dir_count])) {
      confined_write_free(job);
      throw_code(env, "ERR_MEMORY_FOLDER_COMMIT",
                 "Confined atomic write refused.");
      return NULL;
    }
    job->dir_count++;
  }

  if (content_len > 0) {
    job->content = malloc(content_len);
    if (!job->content) {
      confined_write_free(job);
      throw_code(env, "EIO", "Confined atomic write refused.");
      return NULL;
    }
    memcpy(job->content, content_ptr, content_len);
    job->content_len = content_len;
  }

  if (argc == 8) {
    napi_valuetype cancel_type = napi_undefined;
    if (napi_typeof(env, args[7], &cancel_type) != napi_ok) {
      confined_write_free(job);
      throw_code(env, "ERR_MEMORY_FOLDER_COMMIT",
                 "Confined atomic write refused.");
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
      if (napi_get_typedarray_info(env, args[7], &array_type, &array_len,
                                   &array_data, &backing, NULL) != napi_ok ||
          array_type != napi_uint8_array || array_len < 1 ||
          array_data == NULL || backing == NULL ||
          napi_is_arraybuffer(env, backing, &is_arraybuffer) != napi_ok ||
          is_arraybuffer ||
          napi_create_reference(env, args[7], 1, &job->cancel_ref) != napi_ok) {
        confined_write_free(job);
        throw_code(env, "ERR_MEMORY_FOLDER_COMMIT",
                   "Confined atomic write refused.");
        return NULL;
      }
      job->cancel_ptr = (const uint8_t *)array_data;
    }
  }

  napi_value promise = NULL;
  napi_value work_name = NULL;
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "canopy.confinedWriteAtomic",
                              NAPI_AUTO_LENGTH, &work_name) != napi_ok ||
      napi_create_async_work(env, NULL, work_name, confined_write_execute,
                             confined_write_complete, job,
                             &job->work) != napi_ok) {
    if (job->cancel_ref != NULL) napi_delete_reference(env, job->cancel_ref);
    confined_write_free(job);
    throw_code(env, "EIO", "Confined atomic write refused.");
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
    confined_write_free(job);
    return promise;
  }
  return promise;
}

// socketPeer(fd) -> { uid, pid } | null: the credentials the kernel recorded
// when the peer connected an accepted local stream socket (CAN-6986). Null when
// the kernel reports none, so callers refuse.
static napi_value socket_peer(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t fd;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      argc != 1 || napi_get_value_int32(env, argv[0], &fd) != napi_ok ||
      fd < 0) {
    throw_code(env, "ERR_OWNED_CHILD_ARGUMENT", "Socket peer refused.");
    return NULL;
  }
#ifdef __APPLE__
  struct xucred cred;
  socklen_t size = sizeof cred;
  pid_t pid = 0;
  socklen_t pid_size = sizeof pid;
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERCRED, &cred, &size) != 0 ||
      size != sizeof cred || cred.cr_version != XUCRED_VERSION ||
      getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &pid_size) != 0 ||
      pid_size != sizeof pid || pid <= 0)
    return make_null(env);
  uid_t uid = cred.cr_uid;
#else
  struct ucred cred;
  socklen_t size = sizeof cred;
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &size) != 0 ||
      size != sizeof cred || cred.pid <= 0)
    return make_null(env);
  uid_t uid = cred.uid;
  pid_t pid = cred.pid;
#endif
  napi_value out;
  if (napi_create_object(env, &out) != napi_ok) return NULL;
  napi_set_named_property(env, out, "uid", make_int(env, uid));
  napi_set_named_property(env, out, "pid", make_int(env, pid));
  return out;
}

#include "transcript_fs_posix.h"

NAPI_MODULE_INIT() {
  instance *inst = calloc(1, sizeof *inst);
  if (!inst || napi_add_env_cleanup_hook(env, env_cleanup, inst) != napi_ok) {
    free(inst);
    throw_code(env, "ERR_OWNED_CHILD_LOAD", "Owned child support is unavailable.");
    return NULL;
  }
  napi_property_descriptor methods[] = {
      {"spawn", NULL, spawn_child, NULL, NULL, NULL, napi_enumerable, inst},
      {"observe", NULL, observe, NULL, NULL, NULL, napi_enumerable, inst},
      {"stopGroup", NULL, stop_group, NULL, NULL, NULL, napi_enumerable, inst},
      {"members", NULL, members, NULL, NULL, NULL, napi_enumerable, inst},
      {"release", NULL, release, NULL, NULL, NULL, napi_enumerable, inst},
      {"commit", NULL, commit, NULL, NULL, NULL, napi_enumerable, inst},
      {"rollbackSync", NULL, rollback_sync, NULL, NULL, NULL, napi_enumerable,
       inst},
      {"rollbackUndelivered", NULL, rollback_undelivered, NULL, NULL, NULL,
       napi_enumerable, inst},
      {"spawnChannel", NULL, spawn_channel, NULL, NULL, NULL, napi_enumerable,
       inst},
      {"channelRead", NULL, channel_read, NULL, NULL, NULL, napi_enumerable,
       inst},
      {"channelWrite", NULL, channel_write, NULL, NULL, NULL, napi_enumerable,
       inst},
      {"channelPeer", NULL, channel_peer, NULL, NULL, NULL, napi_enumerable,
       inst},
      {"channelClose", NULL, channel_close, NULL, NULL, NULL, napi_enumerable,
       inst},
      {"folderEntryCommit", NULL, folder_entry_commit, NULL, NULL, NULL,
       napi_enumerable, inst},
      {"folderEntryUnlink", NULL, folder_entry_unlink, NULL, NULL, NULL,
       napi_enumerable, inst},
      {"confinedWriteAtomic", NULL, confined_write_atomic, NULL, NULL, NULL,
       napi_enumerable, inst},
      {"socketPeer", NULL, socket_peer, NULL, NULL, NULL, napi_enumerable,
       inst},
      {"transcriptOpenAt", NULL, transcript_open_at, NULL, NULL, NULL,
       napi_enumerable, inst},
      {"transcriptStatAt", NULL, transcript_stat_at, NULL, NULL, NULL,
       napi_enumerable, inst},
      {"transcriptFstat", NULL, transcript_fstat, NULL, NULL, NULL,
       napi_enumerable, inst},
      {"transcriptLstat", NULL, transcript_lstat, NULL, NULL, NULL,
       napi_enumerable, inst},
#ifdef __linux__
      {"linuxMigrationImage", NULL, linux_migration_image, NULL, NULL, NULL, napi_enumerable, inst},
      {"linuxMigrationCurrent", NULL, linux_migration_current, NULL, NULL, NULL, napi_enumerable, inst},
      {"linuxMigrationClose", NULL, linux_migration_close, NULL, NULL, NULL, napi_enumerable, inst},
      {"migrationRenameNoReplace", NULL, migration_rename, NULL, NULL, NULL,
       napi_enumerable, inst},
      {"connectLinuxLauncher", NULL, connect_linux_launcher, NULL, NULL, NULL,
       napi_enumerable, inst},
#endif
  };
  // On failure the hook stays: it frees the empty instance at teardown.
  if (napi_define_properties(env, exports, sizeof methods / sizeof *methods,
                             methods) != napi_ok)
    return NULL;
  napi_set_named_property(env, exports, "stderrCapture", make_bool(env, true));
  return exports;
}

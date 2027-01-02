#ifdef __linux__
#define _GNU_SOURCE
#else
#define _DARWIN_C_SOURCE
#endif

#include <dirent.h>
#include <limits.h>
#include <stdbool.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/stat.h>

#include "sandbox_protocol.h"
#include "exec_env.h"
#include "view_check.h"

enum { LAUNCH_FAILED = 70, MAX_KEPT = 2, BWRAP_ARGS_FD = 5 };

typedef struct {
  int target;
  int read_end;
  bool installed;
} credential_pipe;

static int wait_socket(int fd, short events, int64_t deadline) {
  struct pollfd item = {.fd = fd, .events = events};
  int remaining;
  while ((remaining = sandbox_remaining_ms(deadline)) > 0) {
    int result = poll(&item, 1, remaining);
    if (result >= 0 || errno != EINTR) return result;
  }
  return 0;
}

static int connect_server(const char *path, int64_t deadline) {
  struct sockaddr_un address;
  if (sandbox_address(&address, path) != 0) return -1;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (sandbox_socket_flags(fd) != 0) goto failed;
  if (connect(fd, (struct sockaddr *)&address, sizeof address) == 0) return fd;
  if (errno == EINPROGRESS && wait_socket(fd, POLLOUT, deadline) > 0) {
    int error;
    socklen_t size = sizeof error;
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) == 0 && error == 0)
      return fd;
  }
failed:
  close(fd);
  return -1;
}

static int receive_wire(int socket_fd, unsigned char *wire, int64_t deadline) {
  size_t received = 0;
  while (received <= SANDBOX_MAX_WIRE) {
    if (wait_socket(socket_fd, POLLIN, deadline) <= 0) return -1;
    ssize_t amount = recv(socket_fd, wire + received,
                          SANDBOX_MAX_WIRE + 1 - received, 0);
    if (amount == 0) return (int)received;
    if (amount > 0) received += (size_t)amount;
    else if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) return -1;
  }
  return -1;
}

static int pipe_payload(const unsigned char *bytes, size_t size, int floor) {
  int ends[2];
  if (pipe(ends) != 0) return -1;
  int reader = -1;
  if (fcntl(ends[1], F_SETFL, O_NONBLOCK) == 0) {
    ssize_t written;
    do {
      written = write(ends[1], bytes, size);
    } while (written < 0 && errno == EINTR);
    if (written == (ssize_t)size)
      reader = fcntl(ends[0], F_DUPFD_CLOEXEC, floor);
  }
  close(ends[0]);
  close(ends[1]);
  return reader;
}

static int declared_fd(const char *text) {
  char *end;
  errno = 0;
  if (*text < '0' || *text > '9') return -1;
  long value = strtol(text, &end, 10);
  return errno || *end != '\0' || value < SANDBOX_FIRST_FD || value >= INT_MAX
           ? -1 : (int)value;
}

static int kept_fd(const char *text) {
  return text[0] >= '3' && text[0] <= '9' && text[0] != '0' + BWRAP_ARGS_FD &&
                 text[1] == '\0'
             ? text[0] - '0' : -1;
}

static bool is_kept(const int *keep, size_t count, long number) {
  for (size_t index = 0; index < count; index++)
    if (keep[index] == number) return true;
  return false;
}

static credential_pipe *find_pipe(credential_pipe *pipes, size_t count,
                                  uint32_t target) {
  for (size_t index = 0; index < count; index++)
    if ((uint32_t)pipes[index].target == target) return &pipes[index];
  return NULL;
}

static bool unpack(const unsigned char *wire, int size, credential_pipe *pipes,
                   size_t count, int floor) {
  if (size < 12 || sandbox_get_u32(wire) != SANDBOX_WIRE_START ||
      sandbox_get_u32(wire + 4) != count) return false;
  size_t offset = 8;
  size_t end = (size_t)size - 4;
  if (sandbox_get_u32(wire + end) != SANDBOX_WIRE_END) return false;
  for (size_t index = 0; index < count; index++) {
    if (end - offset < 8) return false;
    credential_pipe *item = find_pipe(pipes, count, sandbox_get_u32(wire + offset));
    uint32_t length = sandbox_get_u32(wire + offset + 4);
    offset += 8;
    if (!item || item->read_end >= 0 || !length || length > SANDBOX_MAX_PAYLOAD ||
        length > end - offset) return false;
    item->read_end = pipe_payload(wire + offset, length, floor);
    if (item->read_end < 0) return false;
    offset += length;
  }
  return offset == end;
}

static bool close_other_descriptors(credential_pipe *pipes, size_t count,
                                    const int *keep, size_t keep_count) {
#ifdef __linux__
  DIR *directory = opendir("/proc/self/fd");
#else
  DIR *directory = opendir("/dev/fd");
#endif
  if (!directory) return false;
  int directory_fd = dirfd(directory);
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
    if (*end || number < 3 || number > INT_MAX || number == directory_fd)
      continue;
    if (!find_pipe(pipes, count, (uint32_t)number) &&
        !is_kept(keep, keep_count, number))
      close((int)number);
  }
  return closedir(directory) == 0 && read_error == 0;
}

static bool install_bwrap_args(const char *path) {
  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return false;
  struct stat info;
  bool valid = fstat(fd, &info) == 0 && S_ISREG(info.st_mode) &&
               info.st_uid == geteuid() && (info.st_mode & 077) == 0;
  if (valid && fd == BWRAP_ARGS_FD) return fcntl(fd, F_SETFD, 0) == 0;
  valid = valid && dup2(fd, BWRAP_ARGS_FD) == BWRAP_ARGS_FD;
  close(fd);
  return valid;
}

static int prelaunch(int argc, char **argv) {
  if (argc < 4 || strcmp(argv[0], "--rendezvous") != 0) return LAUNCH_FAILED;
  credential_pipe pipes[SANDBOX_MAX_FRAMES];
  size_t count = 0;
  int floor = SANDBOX_FIRST_FD;
  int keep[MAX_KEPT + 1];
  size_t keep_count = 0;
  const char *bwrap_args = NULL;
  int cursor = 2;
  while (cursor + 1 < argc) {
    if (strcmp(argv[cursor], "--fd") == 0) {
      int target = declared_fd(argv[cursor + 1]);
      if (target < 0 || count == SANDBOX_MAX_FRAMES ||
          find_pipe(pipes, count, (uint32_t)target)) return LAUNCH_FAILED;
      pipes[count++] = (credential_pipe){.target = target, .read_end = -1};
      if (target >= floor) floor = target + 1;
    } else if (strcmp(argv[cursor], "--keep-fd") == 0) {
      int fd = kept_fd(argv[cursor + 1]);
      if (fd < 0 || keep_count == MAX_KEPT || is_kept(keep, keep_count, fd) ||
          fcntl(fd, F_SETFD, 0) != 0) return LAUNCH_FAILED;
      keep[keep_count++] = fd;
    } else if (strcmp(argv[cursor], "--bwrap-args") == 0) {
      if (bwrap_args || argv[cursor + 1][0] != '/') return LAUNCH_FAILED;
      bwrap_args = argv[cursor + 1];
    } else break;
    cursor += 2;
  }
  if (cursor + 1 >= argc || strcmp(argv[cursor], "--") != 0 ||
      argv[cursor + 1][0] != '/') return LAUNCH_FAILED;
  char **backend = argv + cursor + 1;
  char **bwrap_argv = NULL;
  if (bwrap_args) {
    int command = argc - cursor - 2;
    if (command < 1 || !(bwrap_argv = calloc((size_t)command + 5, sizeof *bwrap_argv)))
      return LAUNCH_FAILED;
    bwrap_argv[0] = backend[0];
    bwrap_argv[1] = "--args";
    bwrap_argv[2] = "5";
    bwrap_argv[3] = "--";
    memcpy(bwrap_argv + 4, backend + 1, (size_t)command * sizeof *bwrap_argv);
  }
  int64_t now = sandbox_now_ms();
  if (now < 0) return LAUNCH_FAILED;
  int64_t deadline = now + SANDBOX_TIMEOUT_MS;
  int socket_fd = connect_server(argv[1], deadline);
  if (socket_fd < 0) return LAUNCH_FAILED;
  unsigned char wire[SANDBOX_MAX_WIRE + 1];
  int size = receive_wire(socket_fd, wire, deadline);
  close(socket_fd);
  bool valid = unpack(wire, size, pipes, count, floor);
  sandbox_clear(wire, sizeof wire);
  if (!valid) goto failed;
  for (size_t index = 0; index < count; index++) {
    credential_pipe *item = &pipes[index];
    if (dup2(item->read_end, item->target) < 0) goto failed;
    item->installed = true;
    close(item->read_end);
    item->read_end = -1;
  }
  if (bwrap_args) {
    if (!install_bwrap_args(bwrap_args)) goto failed;
    keep[keep_count++] = BWRAP_ARGS_FD;
    backend = bwrap_argv;
  }
  if (close_other_descriptors(pipes, count, keep, keep_count))
    execv(backend[0], backend);
failed:
  for (size_t index = 0; index < count; index++) {
    if (pipes[index].read_end >= 0) close(pipes[index].read_end);
    if (pipes[index].installed) close(pipes[index].target);
  }
  return LAUNCH_FAILED;
}

static int self_test(void) {
  const unsigned char input[] = {0x41, 0x00, 0x42};
  unsigned char output[sizeof input];
  int fd = pipe_payload(input, sizeof input, SANDBOX_FIRST_FD);
  if (fd < 0) return LAUNCH_FAILED;
  struct stat info;
  bool success = fstat(fd, &info) == 0 && S_ISFIFO(info.st_mode) &&
    read(fd, output, sizeof output) == (ssize_t)sizeof output &&
    memcmp(input, output, sizeof input) == 0 && read(fd, output, 1) == 0;
  close(fd);
  return success ? 0 : LAUNCH_FAILED;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--self-test") == 0) return self_test();
  if (argc > 1 && strcmp(argv[1], "prelaunch") == 0)
    return prelaunch(argc - 2, argv + 2);
  if (argc > 1 && strcmp(argv[1], "verify-view") == 0)
    return verify_view(argc - 2, argv + 2);
  if (argc > 1 && strcmp(argv[1], "exec-env") == 0)
    return exec_env(argc - 2, argv + 2);
  return LAUNCH_FAILED;
}

#ifndef CANOPY_SANDBOX_PROTOCOL_H
#define CANOPY_SANDBOX_PROTOCOL_H

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <string.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

enum {
  SANDBOX_TIMEOUT_MS = 5000,
  SANDBOX_FIRST_FD = 10,
  SANDBOX_MAX_FRAMES = 32,
  SANDBOX_MAX_PAYLOAD = 4096,
  SANDBOX_MAX_WIRE = 12 + SANDBOX_MAX_FRAMES * (8 + SANDBOX_MAX_PAYLOAD),
  SANDBOX_WIRE_START = 0x43534531,
  SANDBOX_WIRE_END = 0x454e4431
};

static inline void sandbox_clear(void *buffer, size_t size) {
  volatile unsigned char *cursor = buffer;
  while (size--) *cursor++ = 0;
}

static inline int64_t sandbox_now_ms(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return -1;
  return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static inline int sandbox_remaining_ms(int64_t deadline) {
  int64_t now = sandbox_now_ms();
  return now < 0 || now >= deadline ? 0 : (int)(deadline - now);
}

static inline int sandbox_address(struct sockaddr_un *address,
                                  const char *path) {
  size_t length = strlen(path);
  if (path[0] != '/' || length >= sizeof address->sun_path) return -1;
  memset(address, 0, sizeof *address);
  address->sun_family = AF_UNIX;
  memcpy(address->sun_path, path, length + 1);
  return 0;
}

static inline int sandbox_socket_flags(int fd) {
  return fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 &&
                 fcntl(fd, F_SETFL, O_NONBLOCK) == 0
             ? 0 : -1;
}

static inline void sandbox_put_u32(unsigned char *output, uint32_t value) {
  uint32_t network = htonl(value);
  memcpy(output, &network, sizeof network);
}

static inline uint32_t sandbox_get_u32(const unsigned char *input) {
  uint32_t network;
  memcpy(&network, input, sizeof network);
  return ntohl(network);
}

#endif

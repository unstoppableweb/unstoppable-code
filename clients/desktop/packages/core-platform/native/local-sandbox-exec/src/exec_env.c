#include "exec_env.h"
#include "seccomp_filter.h"

#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

#define EXEC_ENV_FAILED 127

typedef struct {
  char **items;
  size_t count;
  size_t capacity;
} env_list;

static int fail(const char *detail) {
  fprintf(stderr, "sandbox-exec exec-env: %s\n", detail);
  return EXEC_ENV_FAILED;
}

static int base64_value(unsigned char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

static unsigned char *base64_decode(const char *text, size_t *size) {
  size_t length = strlen(text);
  if (length % 4 != 0) return NULL;
  unsigned char *out = malloc(length / 4 * 3 + 1);
  if (!out) return NULL;
  size_t used = 0;
  for (size_t at = 0; at < length; at += 4) {
    int v[4];
    for (int i = 0; i < 4; i++) {
      unsigned char c = (unsigned char)text[at + i];
      bool pad = c == '=' && at + 4 == length && i >= 2 &&
        (i == 3 || text[at + 3] == '=');
      v[i] = pad ? 0 : base64_value(c);
      if (v[i] < 0) {
        free(out);
        return NULL;
      }
    }
    unsigned long group = ((unsigned long)v[0] << 18) |
      ((unsigned long)v[1] << 12) | ((unsigned long)v[2] << 6) |
      (unsigned long)v[3];
    out[used++] = (unsigned char)(group >> 16);
    if (text[at + 2] != '=') out[used++] = (unsigned char)(group >> 8);
    if (text[at + 3] != '=') out[used++] = (unsigned char)group;
  }
  *size = used;
  return out;
}

static size_t name_length(const char *entry) {
  const char *equals = strchr(entry, '=');
  return equals ? (size_t)(equals - entry) : 0;
}

static bool same_name(const char *a, const char *b) {
  size_t length = name_length(a);
  return length > 0 && length == name_length(b) &&
    memcmp(a, b, length) == 0;
}

static bool is_name(const char *entry, const char *name) {
  size_t length = strlen(name);
  return name_length(entry) == length && memcmp(entry, name, length) == 0;
}

static bool put(env_list *list, char *entry) {
  for (size_t i = 0; i < list->count; i++)
    if (same_name(list->items[i], entry)) {
      list->items[i] = entry;
      return true;
    }
  if (list->count + 1 >= list->capacity) {
    size_t capacity = list->capacity ? list->capacity * 2 : 64;
    char **items = realloc(list->items, capacity * sizeof *items);
    if (!items) return false;
    list->items = items;
    list->capacity = capacity;
  }
  list->items[list->count++] = entry;
  list->items[list->count] = NULL;
  return true;
}

static const char *find(const env_list *list, const char *name) {
  for (size_t i = 0; i < list->count; i++)
    if (is_name(list->items[i], name))
      return list->items[i] + strlen(name) + 1;
  return NULL;
}

static bool decode_entries(const char *variable, env_list *list) {
  const char *encoded = getenv(variable);
  if (!encoded) return false;
  size_t size = 0;
  unsigned char *data = base64_decode(encoded, &size);
  if (!data) return false;
  if (size > 0 && data[size - 1] != '\0') return false;
  for (size_t at = 0; at < size;) {
    char *entry = (char *)data + at;
    if (name_length(entry) == 0 || !put(list, entry)) return false;
    at += strlen(entry) + 1;
  }
  return true;
}

int exec_env(int argc, char **argv) {
  if (argc == 1 && strcmp(argv[0], "--check-seccomp") == 0) {
#ifdef __linux__
    int error = install_seccomp_filter();
    if (error) return fail(strerror(error));
    return 0;
#else
    return fail("seccomp unsupported");
#endif
  }
  if (argc < 2 || strcmp(argv[0], "--") != 0) return fail("usage");
  env_list base = {0}, job = {0};
  if (!decode_entries(EXEC_ENV_BASE, &base) ||
      !decode_entries(EXEC_ENV_JOB, &job))
    return fail("invalid environment");
  const char *base_path = find(&base, "PATH");
  char *path_prefix = NULL;
  for (char **entry = environ; *entry; entry++) {
    if (name_length(*entry) == 0 || is_name(*entry, EXEC_ENV_JOB) ||
        is_name(*entry, EXEC_ENV_BASE))
      continue;
    bool unchanged = false;
    for (size_t i = 0; i < base.count; i++)
      if (strcmp(base.items[i], *entry) == 0) unchanged = true;
    if (unchanged) continue;
    if (base_path && is_name(*entry, "PATH")) {
      const char *value = *entry + 5;
      size_t length = strlen(value), tail = strlen(base_path);
      if (length > tail + 1 && value[length - tail - 1] == ':' &&
          strcmp(value + length - tail, base_path) == 0) {
        path_prefix = malloc(length - tail);
        if (!path_prefix) return fail("out of memory");
        memcpy(path_prefix, value, length - tail - 1);
        path_prefix[length - tail - 1] = '\0';
        continue;
      }
    }
    if (!put(&job, *entry)) return fail("out of memory");
  }
  if (path_prefix) {
    const char *rest = find(&job, "PATH");
    if (!rest) rest = base_path;
    size_t size = strlen(path_prefix) + strlen(rest) + 7;
    char *path = malloc(size);
    if (!path) return fail("out of memory");
    snprintf(path, size, "PATH=%s:%s", path_prefix, rest);
    if (!put(&job, path)) return fail("out of memory");
  }
  static char *empty[] = {NULL};
  environ = job.items ? job.items : empty;
#ifdef __linux__
  int error = install_seccomp_filter();
  if (error) {
    fprintf(stderr, "sandbox-exec exec-env: seccomp: %s\n", strerror(error));
    return EXEC_ENV_FAILED;
  }
#endif
  execvp(argv[1], argv + 1);
  perror("sandbox-exec exec-env");
  return EXEC_ENV_FAILED;
}

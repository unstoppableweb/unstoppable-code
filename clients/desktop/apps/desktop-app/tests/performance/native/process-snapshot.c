#define _DARWIN_C_SOURCE
#include <errno.h>
#include <inttypes.h>
#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/sysctl.h>

static int read_snapshot(struct kinfo_proc **rows, size_t *size) {
  int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
  for (int attempt = 0; attempt < 4; ++attempt) {
    if (sysctl(mib, 3, NULL, size, NULL, 0) < 0) return errno;
    if (*size == 0) return EIO;
    *rows = malloc(*size);
    if (*rows == NULL) return ENOMEM;
    if (sysctl(mib, 3, *rows, size, NULL, 0) == 0) return 0;
    int error = errno;
    free(*rows);
    *rows = NULL;
    if (error != ENOMEM) return error;
  }
  return ENOMEM;
}

static napi_status set_integer(napi_env env, napi_value row, const char *key,
                               int32_t number) {
  napi_value value;
  napi_status status = napi_create_int32(env, number, &value);
  if (status != napi_ok) return status;
  return napi_set_named_property(env, row, key, value);
}

static napi_status append_row(napi_env env, napi_value result, uint32_t index,
                              const struct kinfo_proc *entry) {
  napi_value row, start_time, state;
  char identity[32];
  struct timeval start = entry->kp_proc.p_starttime;
  // Crash coordination only distinguishes stopped and exited processes.
  const char *state_code = entry->kp_proc.p_stat == SSTOP ? "T" :
                           entry->kp_proc.p_stat == SZOMB ? "Z" : "?";
  int written = snprintf(identity, sizeof(identity), "%" PRIdMAX ".%06d",
                         (intmax_t)start.tv_sec, start.tv_usec);
  if (start.tv_sec <= 0 || start.tv_usec < 0 || start.tv_usec >= 1000000 ||
      written < 0 || (size_t)written >= sizeof(identity)) return napi_generic_failure;
  if (napi_create_object(env, &row) != napi_ok ||
      set_integer(env, row, "pid", entry->kp_proc.p_pid) != napi_ok ||
      set_integer(env, row, "parentPid", entry->kp_eproc.e_ppid) != napi_ok ||
      set_integer(env, row, "pgid", entry->kp_eproc.e_pgid) != napi_ok ||
      napi_create_string_utf8(env, identity, (size_t)written, &start_time) != napi_ok ||
      napi_set_named_property(env, row, "startTime", start_time) != napi_ok ||
      napi_create_string_utf8(env, state_code, 1, &state) != napi_ok ||
      napi_set_named_property(env, row, "state", state) != napi_ok)
    return napi_generic_failure;
  return napi_set_element(env, result, index, row);
}

static napi_value list_processes(napi_env env, napi_callback_info info) {
  (void)info;
  struct kinfo_proc *rows = NULL;
  size_t size = 0;
  int error = read_snapshot(&rows, &size);
  if (error != 0) {
    char message[256];
    snprintf(message, sizeof(message), "KERN_PROC_ALL: %s", strerror(error));
    napi_throw_error(env, NULL, message);
    return NULL;
  }

  napi_value result;
  size_t count = size / sizeof(*rows);
  if (count == 0 || size % sizeof(*rows) != 0 || count > UINT32_MAX ||
      napi_create_array(env, &result) != napi_ok) goto invalid;
  uint32_t index = 0;
  for (size_t offset = 0; offset < count; ++offset) {
    if (rows[offset].kp_proc.p_pid == 0) continue;
    if (append_row(env, result, index++, &rows[offset]) != napi_ok) goto invalid;
  }
  free(rows);
  return result;

invalid:
  free(rows);
  napi_throw_error(env, NULL, "Invalid Darwin process snapshot");
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    {.utf8name = "listProcesses", .method = list_processes},
  };
  if (napi_define_properties(env, exports, 1, methods) != napi_ok) {
    napi_throw_error(env, NULL, "Could not initialize Darwin process snapshot");
    return NULL;
  }
  return exports;
}

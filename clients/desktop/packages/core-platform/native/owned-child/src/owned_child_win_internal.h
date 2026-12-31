// Shared internal ownership, concurrency, and teardown helpers for the Windows
// core-owned-child addon (used by owned_child_win.c and upcoming helper launch
// translation units).
#ifndef OWNED_CHILD_WIN_INTERNAL_H
#define OWNED_CHILD_WIN_INTERNAL_H

#ifndef _WIN32
#error "owned_child_win_internal.h supports Windows only"
#endif

#include <windows.h>

#include <stdbool.h>
#include <stdint.h>

#define DEADLINE_MS 2000
// Exit code of every process this addon terminates. observe() reports it as
// SIGKILL only once the addon has terminated the job.
#define TERMINATED_CODE 0x4F430009u
#define SIGKILL_NUMBER 9
// An execution child's stdin, stdout and stderr.
#define STDIO_COUNT 3
// libuv's stdio pipe buffers.
#define PIPE_BUFFER 65536
// Hex digits of the caller's pipe-name nonce.
#define NONCE_CHARS 32

typedef enum { OWNED, COMMITTED } handle_state;

typedef enum {
  HELPER_PHASE_NONE = 0,
  HELPER_PHASE_INIT,
  HELPER_PHASE_VALIDATED,
  HELPER_PHASE_PIPES_BOUND,
  HELPER_PHASE_CREATED,
  HELPER_PHASE_COMMITTED_RUNNING,
  HELPER_PHASE_QUARANTINED,
  HELPER_PHASE_CLOSED
} helper_phase_state;

typedef enum { ROOT_LOST, ROOT_RUNNING, ROOT_EXITED } root_state;

typedef struct record {
  // Per-record reference count: one ref for the instance list, plus one for any
  // active lookup, worker thread, or reaper. Only the final decrement closes
  // handles and frees the struct.
  volatile LONG ref_count;
  uint64_t serial;
  HANDLE process;
  HANDLE job;
  HANDLE channel;
  bool channel_seen;
  DWORD pid;
  handle_state state;
  bool delivered;
  // Set before the first job termination this addon requests.
  bool terminated;
  // Ephemeral verified-helper launch isolation from daemon/execution records.
  bool helper_mode;
  bool orphaned;
  helper_phase_state helper_phase;
  HANDLE image_pin;
  HANDLE cancel_event;
  HANDLE worker_thread;
  // An execution child created suspended keeps its initial thread and the
  // server ends of its stdio pipes here until resume().
  HANDLE thread;
  HANDLE pipes[STDIO_COUNT];
  // Monotonic pass tag for allocation-free rollback_undelivered traversal.
  uint64_t last_rollback_pass;
  struct record *next;
} record;

// One list per load: a handle from another load or env is unrelated.
typedef struct {
  SRWLOCK lock;
  volatile LONG ref_count;
  volatile LONG env_closing;
  uint64_t rollback_pass;
  record *head;
} instance;

void owned_child_instance_retain(instance *inst);
void owned_child_instance_release(instance *inst);
void owned_child_record_retain(record *item);
void owned_child_record_release(record *item);
HANDLE owned_child_dup_handle(HANDLE source);
void owned_child_link_record(instance *inst, record *item);
bool owned_child_unlink_record(instance *inst, record *target);
bool owned_child_rollback_blocking(record *item);
bool owned_child_rollback_undelivered(instance *inst);
bool owned_child_set_kill_on_close(HANDLE job, bool kill);
HANDLE owned_child_create_job(void);
PSECURITY_DESCRIPTOR owned_child_user_only_descriptor(void);
void owned_child_close_pipes(record *item);

#endif

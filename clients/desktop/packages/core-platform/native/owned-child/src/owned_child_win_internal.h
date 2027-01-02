#ifndef OWNED_CHILD_WIN_INTERNAL_H
#define OWNED_CHILD_WIN_INTERNAL_H

#ifndef _WIN32
#error "owned_child_win_internal.h supports Windows only"
#endif

#include <windows.h>

#include <stdbool.h>
#include <stdint.h>

#define DEADLINE_MS 2000
#define TERMINATED_CODE 0x4F430009u
#define SIGKILL_NUMBER 9
#define STDIO_COUNT 3
#define PIPE_BUFFER 65536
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
  volatile LONG ref_count;
  uint64_t serial;
  HANDLE process;
  HANDLE job;
  HANDLE channel;
  bool channel_seen;
  DWORD pid;
  handle_state state;
  bool delivered;
  bool terminated;
  bool helper_mode;
  bool orphaned;
  helper_phase_state helper_phase;
  HANDLE image_pin;
  HANDLE cancel_event;
  HANDLE worker_thread;
  HANDLE thread;
  HANDLE pipes[STDIO_COUNT];
  uint64_t last_rollback_pass;
  struct record *next;
} record;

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

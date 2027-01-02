#ifdef __linux__
#include "seccomp_filter.h"

#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/syscall.h>

#if defined(__x86_64__)
#define FILTER_ARCH AUDIT_ARCH_X86_64
_Static_assert(__NR_ptrace == 101, "x86_64 ptrace");
_Static_assert(__NR_process_vm_readv == 310, "x86_64 process_vm_readv");
_Static_assert(__NR_process_vm_writev == 311, "x86_64 process_vm_writev");
#elif defined(__aarch64__)
#define FILTER_ARCH AUDIT_ARCH_AARCH64
_Static_assert(__NR_ptrace == 117, "aarch64 ptrace");
_Static_assert(__NR_process_vm_readv == 270, "aarch64 process_vm_readv");
_Static_assert(__NR_process_vm_writev == 271, "aarch64 process_vm_writev");
#else
#error "The seccomp filter supports only x86_64 and aarch64"
#endif
_Static_assert(__NR_io_uring_setup == 425, "io_uring_setup");
_Static_assert(__NR_io_uring_enter == 426, "io_uring_enter");
_Static_assert(__NR_io_uring_register == 427, "io_uring_register");
_Static_assert(__NR_pidfd_getfd == 438, "pidfd_getfd");

#define LOAD(field) \
  BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, field))
#define DENY_IF(nr, deny) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, nr, deny, 0)

int install_seccomp_filter(void) {
  struct sock_filter program[] = {
    LOAD(arch),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, FILTER_ARCH, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    LOAD(nr),
#if defined(__x86_64__)
    BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 8, 0),
#endif
    DENY_IF(__NR_io_uring_setup, 7),
    DENY_IF(__NR_io_uring_enter, 6),
    DENY_IF(__NR_io_uring_register, 5),
    DENY_IF(__NR_ptrace, 4),
    DENY_IF(__NR_process_vm_readv, 3),
    DENY_IF(__NR_process_vm_writev, 2),
    DENY_IF(__NR_pidfd_getfd, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
  };
  struct sock_fprog filter = {
    .len = (unsigned short)(sizeof program / sizeof program[0]),
    .filter = program,
  };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return errno;
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter) != 0) return errno;
  return 0;
}
#else
typedef int seccomp_filter_unused;
#endif

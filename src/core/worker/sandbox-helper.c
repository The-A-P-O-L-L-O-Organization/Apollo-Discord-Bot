#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef SECCOMP_RET_KILL_PROCESS
#define SECCOMP_RET_KILL_PROCESS 0x80000000U
#endif

static int deny_syscall(struct sock_filter *f, int *n, int nr) {
    /* if (arch != AUDIT_ARCH_X86_64) return allow (handled elsewhere) */
    f[(*n)++] = (struct sock_filter)BPF_STMT(BPF_LD|BPF_W|BPF_ABS, offsetof(struct seccomp_data, nr));
    f[(*n)++] = (struct sock_filter)BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, (unsigned)nr, 0, 1);
    f[(*n)++] = (struct sock_filter)BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_KILL_PROCESS);
    return 0;
}

static int apply_seccomp(void) {
    struct sock_filter filter[256];
    int n = 0;
    /* Load arch */
    filter[n++] = (struct sock_filter)BPF_STMT(BPF_LD|BPF_W|BPF_ABS, offsetof(struct seccomp_data, arch));
    /* Fail closed on unsupported architectures. */
    filter[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, AUDIT_ARCH_X86_64, 1, 0);
    filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_KILL_PROCESS);

    /* Deny dangerous syscalls */
    int blocked[] = {
        __NR_mount, __NR_umount2, __NR_pivot_root,
        __NR_ptrace, __NR_process_vm_readv, __NR_process_vm_writev,
        __NR_kexec_load, __NR_kexec_file_load,
        __NR_init_module, __NR_finit_module, __NR_delete_module,
        __NR_bpf, __NR_perf_event_open, __NR_userfaultfd,
        __NR_open_by_handle_at, __NR_name_to_handle_at,
        __NR_keyctl, __NR_add_key, __NR_request_key,
        __NR_unshare, __NR_setns,
        __NR_reboot, __NR_swapon, __NR_swapoff,
        __NR_settimeofday, __NR_clock_settime,
#ifdef __NR_quotactl
        __NR_quotactl,
#endif
#ifdef __NR_quotactl_fd
        __NR_quotactl_fd,
#endif
        -1
    };
    for (int i = 0; blocked[i] != -1; i++) {
        if (n > (int)(sizeof(filter)/sizeof(filter[0]) - 4)) {
            fprintf(stderr, "seccomp filter too large\n");
            return -1;
        }
        deny_syscall(filter, &n, blocked[i]);
    }
    filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_ALLOW);

    struct sock_fprog prog = {
        .len = (unsigned short)n,
        .filter = filter,
    };

    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
        perror("prctl(NO_NEW_PRIVS)");
        return -1;
    }
    if (syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog) != 0) {
        perror("seccomp");
        return -1;
    }
    return 0;
}

static int landlock_create_ruleset(const struct landlock_ruleset_attr *attr, size_t size, __u32 flags) {
    return syscall(__NR_landlock_create_ruleset, attr, size, flags);
}
static int landlock_add_rule(int ruleset_fd, enum landlock_rule_type type, const void *attr, __u32 flags) {
    return syscall(__NR_landlock_add_rule, ruleset_fd, type, attr, flags);
}
static int landlock_restrict_self(int ruleset_fd, __u32 flags) {
    return syscall(__NR_landlock_restrict_self, ruleset_fd, flags);
}

static int add_path_rule(int ruleset_fd, const char *path, __u64 allowed) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) {
        /* missing path is non-fatal (some dirs don't exist on all systems) */
        return 0;
    }
    struct landlock_path_beneath_attr attr = {0};
    attr.allowed_access = allowed;
    attr.parent_fd = fd;
    int rc = landlock_add_rule(ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &attr, 0);
    close(fd);
    if (rc != 0) {
        perror(path);
        return -1;
    }
    return 0;
}

static int apply_landlock(const char *cwd, const char *plugin_dir) {
    (void)cwd;
    (void)plugin_dir;
    struct landlock_ruleset_attr ruleset_attr = {0};
    ruleset_attr.handled_access_fs =
        LANDLOCK_ACCESS_FS_EXECUTE |
        LANDLOCK_ACCESS_FS_WRITE_FILE |
        LANDLOCK_ACCESS_FS_READ_FILE |
        LANDLOCK_ACCESS_FS_READ_DIR |
        LANDLOCK_ACCESS_FS_REMOVE_DIR |
        LANDLOCK_ACCESS_FS_REMOVE_FILE |
        LANDLOCK_ACCESS_FS_MAKE_CHAR |
        LANDLOCK_ACCESS_FS_MAKE_DIR |
        LANDLOCK_ACCESS_FS_MAKE_REG |
        LANDLOCK_ACCESS_FS_MAKE_SOCK |
        LANDLOCK_ACCESS_FS_MAKE_FIFO |
        LANDLOCK_ACCESS_FS_MAKE_BLOCK |
        LANDLOCK_ACCESS_FS_MAKE_SYM |
#ifdef LANDLOCK_ACCESS_FS_REFER
        LANDLOCK_ACCESS_FS_REFER |
#endif
#ifdef LANDLOCK_ACCESS_FS_TRUNCATE
        LANDLOCK_ACCESS_FS_TRUNCATE |
#endif
        0;

    int rs = landlock_create_ruleset(&ruleset_attr, sizeof(ruleset_attr), 0);
    if (rs < 0) {
        if (errno == ENOSYS || errno == EOPNOTSUPP) {
            const char *allow = getenv("ALLOW_UNSAFE_WORKER_NO_LANDLOCK");
            if (allow && strcmp(allow, "1") == 0) {
                fprintf(stderr, "landlock unavailable; continuing in explicit degraded mode (ALLOW_UNSAFE_WORKER_NO_LANDLOCK=1)\n");
                return 0;
            }
            fprintf(stderr, "landlock unavailable; refusing to continue without explicit degraded-mode opt-in\n");
            return -1;
        }
        perror("landlock_create_ruleset");
        return -1;
    }

    __u64 ro = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    __u64 rw = ro | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
               LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |
               LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_SYM
#ifdef LANDLOCK_ACCESS_FS_REFER
               | LANDLOCK_ACCESS_FS_REFER
#endif
#ifdef LANDLOCK_ACCESS_FS_TRUNCATE
               | LANDLOCK_ACCESS_FS_TRUNCATE
#endif
               ;

    /* Read/execute everywhere (bwrap masks secrets); writes only in /tmp. */
    if (add_path_rule(rs, "/", ro) != 0) { close(rs); return -1; }

    /* Writable temp only */
    if (add_path_rule(rs, "/tmp", rw) != 0) { close(rs); return -1; }
    if (add_path_rule(rs, "/var/tmp", rw) != 0) { close(rs); return -1; }

    if (landlock_restrict_self(rs, 0) != 0) {
        perror("landlock_restrict_self");
        close(rs);
        return -1;
    }
    close(rs);
    return 0;
}

static void usage(const char *argv0) {
    fprintf(stderr, "usage: %s --cwd <cwd> --plugin-dir <dir> -- <cmd> [args...]\n", argv0);
}

int main(int argc, char **argv) {
    const char *cwd = "";
    const char *plugin_dir = "";
    int cmd_index = -1;
    for (int i=1;i<argc;i++) {
        if (strcmp(argv[i], "--cwd") == 0 && i+1 < argc) { cwd = argv[++i]; continue; }
        if (strcmp(argv[i], "--plugin-dir") == 0 && i+1 < argc) { plugin_dir = argv[++i]; continue; }
        if (strcmp(argv[i], "--") == 0) { cmd_index = i+1; break; }
    }
    if (cmd_index < 0 || cmd_index >= argc) {
        usage(argv[0]);
        return 2;
    }

    if (apply_seccomp() != 0) return 1;
    if (apply_landlock(cwd, plugin_dir) != 0) return 1;

    execvp(argv[cmd_index], &argv[cmd_index]);
    perror("execvp");
    return 127;
}

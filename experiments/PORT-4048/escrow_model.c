/*
 * Model of the best crash fix on the current stack: one supervisor per daemon.
 *
 * The daemon still owns every PTY, but its parent keeps a duplicate of each PTY
 * master and of a shared-memory output ring, and is the child subreaper. When
 * the daemon dies the jobs stay alive and the supervisor starts a new daemon on
 * the same descriptors. This is a model of the mechanism, not a patched zmuxd.
 *
 * Usage: escrow-model PANES OUTAGE_MS CRASHES GAP_MS OUT_DIR -- CMD [ARG...]
 * Writes OUT_DIR/N.out (ring contents) and OUT_DIR/N.status per pane.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#define CAP (64u << 20)
#define MAX_PANES 64

struct ring { _Atomic uint64_t head; _Atomic int pid; uint8_t data[CAP]; };

static struct ring *rings[MAX_PANES];
static int masters[MAX_PANES], status[MAX_PANES], done[MAX_PANES];
static int panes;

static int send_fd(int sock, int fd) {
    char c = 'f', ctl[CMSG_SPACE(sizeof(int))] = {0};
    struct iovec iov = {&c, 1};
    struct msghdr m = {.msg_iov = &iov, .msg_iovlen = 1, .msg_control = ctl, .msg_controllen = sizeof ctl};
    struct cmsghdr *h = CMSG_FIRSTHDR(&m);
    h->cmsg_level = SOL_SOCKET;
    h->cmsg_type = SCM_RIGHTS;
    h->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(h), &fd, sizeof fd);
    return sendmsg(sock, &m, 0) == 1 ? 0 : -1;
}

static int recv_fd(int sock) {
    char c, ctl[CMSG_SPACE(sizeof(int))];
    struct iovec iov = {&c, 1};
    struct msghdr m = {.msg_iov = &iov, .msg_iovlen = 1, .msg_control = ctl, .msg_controllen = sizeof ctl};
    if (recvmsg(sock, &m, 0) != 1 || !CMSG_FIRSTHDR(&m)) return -1;
    int fd;
    memcpy(&fd, CMSG_DATA(CMSG_FIRSTHDR(&m)), sizeof fd);
    return fd;
}

/* The daemon stand-in: spawns jobs on first start, then drains every PTY. */
static void daemon_main(int sock, int first, char **argv) {
    struct pollfd p[MAX_PANES];
    for (int i = 0; i < panes; i++) {
        if (first) {
            pid_t pid = forkpty(&masters[i], NULL, NULL, NULL);
            if (pid == 0) { execvp(argv[0], argv); _exit(127); }
            rings[i]->pid = pid;
            if (pid < 0 || send_fd(sock, masters[i])) _exit(1);
        }
        p[i] = (struct pollfd){masters[i], POLLIN, 0};
    }
    for (;;) {
        poll(p, (nfds_t)panes, -1);
        for (int i = 0; i < panes; i++) {
            if (p[i].fd < 0 || !p[i].revents) continue;
            uint64_t h = rings[i]->head;
            size_t n = CAP - h % CAP;
            ssize_t r = read(p[i].fd, rings[i]->data + h % CAP, n > 65536 ? 65536 : n);
            /* A crash between the read above and this store loses the chunk. */
            if (r > 0) atomic_store(&rings[i]->head, h + (uint64_t)r);
            else p[i].fd = -1;
        }
    }
}

static int collect(void) {
    int st, left = 0;
    pid_t p;
    while ((p = waitpid(-1, &st, WNOHANG)) > 0)
        for (int i = 0; i < panes; i++)
            if (rings[i]->pid == p) { status[i] = st; done[i] = 1; }
    for (int i = 0; i < panes; i++) {
        /* Before a crash the daemon is the parent, so it holds the zombie. */
        if (!done[i]) left++;
    }
    return left;
}

int main(int argc, char **argv) {
    if (argc < 8 || strcmp(argv[6], "--")) return 2;
    panes = atoi(argv[1]);
    int outage = atoi(argv[2]), crashes = atoi(argv[3]), gap = atoi(argv[4]);
    if (panes < 1 || panes > MAX_PANES) return 2;
    prctl(PR_SET_CHILD_SUBREAPER, 1);
    for (int i = 0; i < panes; i++) {
        rings[i] = mmap(NULL, sizeof(struct ring), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
        if (rings[i] == MAP_FAILED) return 1;
    }
    int sv[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv)) return 1;
    pid_t d = fork();
    if (d == 0) daemon_main(sv[1], 1, argv + 7);
    for (int i = 0; i < panes; i++)
        if ((masters[i] = recv_fd(sv[0])) < 0) return 1;
    for (int c = 0; c < crashes; c++) {
        usleep((useconds_t)gap * 1000);
        kill(d, SIGKILL);
        waitpid(d, NULL, 0);
        usleep((useconds_t)outage * 1000);
        d = fork();
        if (d == 0) daemon_main(sv[1], 0, NULL);
    }
    while (collect()) usleep(1000);
    usleep(100000); /* let the daemon drain what the PTYs still buffer */
    kill(d, SIGKILL);
    waitpid(d, NULL, 0);
    for (int i = 0; i < panes; i++) {
        char p[4096];
        snprintf(p, sizeof p, "%s/%d.out", argv[5], i);
        FILE *f = fopen(p, "w");
        if (!f || fwrite(rings[i]->data, 1, rings[i]->head, f) != rings[i]->head || fclose(f)) return 1;
        snprintf(p, sizeof p, "%s/%d.status", argv[5], i);
        if (!(f = fopen(p, "w"))) return 1;
        fprintf(f, "%d\n", WIFEXITED(status[i]) ? WEXITSTATUS(status[i]) : 128 + WTERMSIG(status[i]));
        fclose(f);
    }
    return 0;
}

/*
 * zmux-keep: panes that outlive zmuxd.
 *
 * Every pane gets its own holder process, outside the daemon's process tree.
 * The holder owns the PTY, drains it into a memory-mapped ring file, and keeps
 * the exit status. zmuxd runs only a relay (`zmux-keep attach NAME`), so the
 * daemon can crash or be upgraded without touching the job. After a restart,
 * `zmux-keep restore` recreates each session and replays its terminal state.
 *
 * Terminal parsing never runs in the holder. When the ring is about to evict
 * bytes that define the screen, a forked child folds them into a checkpoint
 * with libzmux. A parser fault costs a checkpoint, never the job.
 *
 * Linux only.
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#include <utmp.h>

#include "zmux.h"

#define MAGIC "ZKEEP01"
#define HDR 4096
#define DEFAULT_RING (16u << 20)
#define LIVE_LAG (256u << 10)  /* unsent live bytes before the job feels backpressure */
#define DOOM_MS 10000          /* window in which a dropped relay means "terminate" */
#define CHECKPOINT_MS 10000

enum { F_INPUT = 'I', F_RESIZE = 'R', F_SIGNAL = 'S', F_ACK = 'A', F_PARK = 'P' };
enum { F_DATA = 'D', F_EXIT = 'X' };

struct ring_hdr {
    char magic[8];
    uint64_t cap;
    _Atomic uint64_t head;  /* total bytes ever read from the PTY */
    _Atomic uint64_t snap;  /* the checkpoint covers [0, snap) */
    _Atomic uint32_t attached;
    _Atomic uint32_t exited;
    int32_t status;
    int32_t holder, child;
    uint16_t rows, cols;
};

static int home_fd = -1; /* caller's working directory */

static void die(const char *what) {
    fprintf(stderr, "zmux-keep: %s: %s\n", what, errno ? strerror(errno) : "failed");
    exit(125);
}

static int64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static bool valid_name(const char *s) {
    size_t n = strlen(s);
    if (n == 0 || n > 64 || s[0] == '.' || s[0] == '-') return false;
    for (; *s; s++)
        if (!isalnum((unsigned char)*s) && !strchr("._-", *s)) return false;
    return true;
}

static void path_of(char out[96], const char *name, const char *ext) {
    snprintf(out, 96, "%s.%s", name, ext);
}

/* All state lives in one private directory; short relative names dodge sun_path limits. */
static void enter_dir(const char *arg) {
    char buf[4096];
    if (!arg) arg = getenv("ZMUX_KEEP_DIR");
    if (!arg) {
        const char *run = getenv("XDG_RUNTIME_DIR"), *home = getenv("HOME");
        if (run && *run) snprintf(buf, sizeof buf, "%s/zmux-keep", run);
        else if (home && *home) snprintf(buf, sizeof buf, "%s/.zmux-keep", home);
        else snprintf(buf, sizeof buf, "/tmp/zmux-keep-%u", (unsigned)geteuid());
        arg = buf;
    }
    home_fd = open(".", O_PATH | O_CLOEXEC);
    if (mkdir(arg, 0700) && errno != EEXIST) die(arg);
    if (chdir(arg)) die(arg);
    struct stat st;
    if (stat(".", &st)) die(arg);
    if (st.st_uid != geteuid() || (st.st_mode & 077)) {
        fprintf(stderr, "zmux-keep: %s must be owned by you with mode 0700\n", arg);
        exit(125);
    }
}

static struct ring_hdr *map_ring(const char *name, int *fd_out) {
    char p[96];
    path_of(p, name, "ring");
    int fd = open(p, O_RDWR | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return NULL;
    struct stat st;
    struct ring_hdr h;
    if (fstat(fd, &st) || pread(fd, &h, sizeof h, 0) != sizeof h || memcmp(h.magic, MAGIC, 8) ||
        h.cap < 4096 || (uint64_t)st.st_size != HDR + h.cap) {
        close(fd);
        errno = EINVAL;
        return NULL;
    }
    void *m = mmap(NULL, HDR + h.cap, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (m == MAP_FAILED) { close(fd); return NULL; }
    if (fd_out) *fd_out = fd;
    else close(fd);
    return m;
}

/* The holder keeps an exclusive flock for life, so liveness never relies on a recycled pid. */
static bool holder_alive(int ring_fd) {
    if (flock(ring_fd, LOCK_EX | LOCK_NB) == 0) {
        flock(ring_fd, LOCK_UN);
        return false;
    }
    return errno == EWOULDBLOCK;
}

static bool write_all(int fd, const void *buf, size_t n) {
    const char *p = buf;
    while (n) {
        ssize_t w = write(fd, p, n);
        if (w < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN) {
                struct pollfd pf = {fd, POLLOUT, 0};
                poll(&pf, 1, -1);
                continue;
            }
            return false;
        }
        p += w;
        n -= (size_t)w;
    }
    return true;
}

static bool read_all(int fd, void *buf, size_t n) {
    char *p = buf;
    while (n) {
        ssize_t r = read(fd, p, n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return false;
        p += r;
        n -= (size_t)r;
    }
    return true;
}

static bool send_frame(int fd, uint8_t type, const void *body, uint32_t len) {
    char b[5 + 4096];
    if (len > 4096) return false;
    b[0] = (char)type;
    memcpy(b + 1, &len, 4);
    if (len) memcpy(b + 5, body, len);
    return write_all(fd, b, 5 + len);
}

static bool same_user(int fd) {
    struct ucred c;
    socklen_t n = sizeof c;
    return getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &c, &n) == 0 && c.uid == geteuid();
}

static int dial(const char *name) {
    struct sockaddr_un a = {.sun_family = AF_UNIX};
    snprintf(a.sun_path, sizeof a.sun_path, "%s.sock", name);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    if (connect(fd, (void *)&a, sizeof a) || !same_user(fd)) {
        close(fd);
        return -1;
    }
    return fd;
}

/* ------------------------------------------------------------------ holder */

struct holder {
    const char *name;
    struct ring_hdr *h;
    uint8_t *data;
    int master, listener, sigs, client;
    pid_t child, folder;
    uint64_t fold_to, cursor;    /* next ring byte owed to the client */
    int64_t fold_deadline, doom_until;
    bool drained, exit_sent, live, discard;
    uint8_t *snap;               /* checkpoint bytes */
    size_t snap_len;
    uint8_t *pre;                /* checkpoint payload still owed to the client */
    size_t pre_len, pre_off;
    bool pre_due;
    uint8_t in[5 + 4096];        /* partial client frame */
    size_t in_len;
    uint8_t key[65536];          /* input the PTY has not accepted yet */
    size_t key_len;
    uint8_t frame[5];
    size_t frame_off;            /* header bytes sent */
    uint64_t frame_left;         /* body bytes left in the open frame */
};

static void ring_get(const struct holder *s, uint64_t at, uint8_t *dst, size_t n) {
    size_t i = at % s->h->cap, a = s->h->cap - i < n ? s->h->cap - i : n;
    memcpy(dst, s->data + i, a);
    memcpy(dst + a, s->data, n - a);
}

/* Cut just before the last CSI (or after the last newline) so no sequence is split. */
static uint64_t safe_cut(const struct holder *s, uint64_t from, uint64_t to) {
    uint8_t tail[4097];
    size_t n = to - from < 4096 ? to - from : 4096;
    ring_get(s, to - n, tail, n);
    for (size_t i = n; i-- > 1;) {
        if (tail[i] == '\n') return to - n + i + 1;
        if (tail[i] == '[' && tail[i - 1] == 0x1b) return to - n + i - 1;
    }
    return to;
}

/* Fold [snap, to) into a fresh checkpoint inside a disposable child. */
static void fold_start(struct holder *s, uint64_t to, uint16_t rows, uint16_t cols) {
    s->fold_to = to;
    s->fold_deadline = now_ms() + CHECKPOINT_MS;
    s->folder = fork();
    if (s->folder != 0) return;
    char tmp[96], dst[96];
    path_of(tmp, s->name, "snap.tmp");
    path_of(dst, s->name, "snap");
    if (getenv("ZMUX_KEEP_TEST_FOLD_CRASH")) abort();
    zmux_vt_t *vt = zmux_vt_new(s->h->rows, s->h->cols, 0);
    if (!vt) _exit(1);
    if (s->snap_len) zmux_vt_feed(vt, s->snap, s->snap_len);
    for (uint64_t at = s->h->snap; at < to;) {
        size_t i = at % s->h->cap, n = s->h->cap - i;
        if (n > to - at) n = to - at;
        zmux_vt_feed(vt, s->data + i, n);
        at += n;
    }
    char *out = NULL;
    size_t len = 0;
    if (zmux_vt_resize(vt, rows, cols) || zmux_vt_ansi_restore(vt, &out, &len)) _exit(1);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0 || !write_all(fd, out, len) || rename(tmp, dst)) _exit(1);
    _exit(0);
}

static void fold_done(struct holder *s, bool ok) {
    s->folder = 0;
    uint8_t *buf = NULL;
    size_t len = 0;
    if (ok) {
        char p[96];
        struct stat st;
        path_of(p, s->name, "snap");
        int fd = open(p, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
        ok = fd >= 0 && fstat(fd, &st) == 0 && (buf = malloc((size_t)st.st_size + 1)) &&
             read_all(fd, buf, (size_t)st.st_size);
        if (ok) len = (size_t)st.st_size;
        if (fd >= 0) close(fd);
    }
    if (!ok) {
        /* Degrade to "screen unknown before this point". The job keeps running. */
        free(buf);
        buf = NULL;
        len = 0;
    }
    free(s->snap);
    s->snap = buf;
    s->snap_len = len;
    atomic_store(&s->h->snap, s->fold_to);
}

static void fold_wait(struct holder *s) {
    while (s->folder > 0) {
        int st;
        pid_t r = waitpid(s->folder, &st, WNOHANG);
        if (r == s->folder) fold_done(s, WIFEXITED(st) && WEXITSTATUS(st) == 0);
        else if (r < 0) fold_done(s, false);
        else if (now_ms() > s->fold_deadline) kill(s->folder, SIGKILL);
        if (s->folder > 0) usleep(500);
    }
    if (s->folder < 0) fold_done(s, false);
}

static void drop_client(struct holder *s) {
    if (s->client < 0) return;
    shutdown(s->client, SHUT_RDWR); /* a running checkpoint child also holds this descriptor */
    close(s->client);
    s->client = -1;
    s->in_len = 0;
    atomic_store(&s->h->attached, 0);
    if (s->doom_until && now_ms() < s->doom_until && !s->h->exited) {
        /* zmuxd escalated to SIGKILL on a deliberate terminate. Finish the job. */
        s->discard = true;
        pid_t fg = tcgetpgrp(s->master);
        if (fg > 1) kill(-fg, SIGKILL);
        kill(-s->child, SIGKILL);
    }
}

static void adopt_client(struct holder *s, int fd) {
    if (!same_user(fd)) { close(fd); return; }
    s->doom_until = 0;
    drop_client(s);
    s->client = fd;
    atomic_store(&s->h->attached, 1);
    uint64_t head = s->h->head, snap = s->h->snap;
    s->cursor = head > s->h->cap ? head - s->h->cap : 0;
    s->pre_due = snap > 0;
    free(s->pre);
    s->pre = NULL;
    s->pre_len = s->pre_off = s->frame_off = 0;
    s->frame_left = 0;
    s->exit_sent = s->live = false;
}

/* Returns 1 for progress, 0 when blocked or idle, -1 when the client is gone. */
static int push_raw(struct holder *s, const void *p, size_t n, size_t *sent) {
    ssize_t w = send(s->client, p, n, MSG_DONTWAIT | MSG_NOSIGNAL);
    if (w > 0) { *sent += (size_t)w; return 1; }
    return w < 0 && (errno == EAGAIN || errno == EINTR) ? 0 : -1;
}

/* Replay order: raw history up to the checkpoint, the checkpoint, then everything since. */
static int client_step(struct holder *s) {
    uint64_t snap = s->h->snap, head = s->h->head;
    if (s->frame_off == 0) {
        uint64_t n;
        if (s->pre_due && s->cursor >= snap) {
            static const char reset[] = "\x18\x1b[?1049l\x1b[0m\x1b[r\x1b(B\x1b)B\x0f";
            free(s->pre);
            s->pre_len = sizeof reset - 1 + s->snap_len;
            s->pre = malloc(s->pre_len);
            if (!s->pre) return -1;
            memcpy(s->pre, reset, sizeof reset - 1);
            if (s->snap_len) memcpy(s->pre + sizeof reset - 1, s->snap, s->snap_len);
            s->pre_off = 0;
            s->pre_due = false;
            s->cursor = snap;
        }
        if (s->pre) n = s->pre_len;
        else {
            n = (s->pre_due ? snap : head) - s->cursor;
            if (n > 65536) n = 65536;
        }
        if (n == 0) {
            s->live = true;
            if (!s->h->exited || !s->drained || s->exit_sent) return 0;
            s->exit_sent = true;
            return send_frame(s->client, F_EXIT, &s->h->status, 4) ? 1 : -1;
        }
        uint32_t len = (uint32_t)n;
        s->frame[0] = F_DATA;
        memcpy(s->frame + 1, &len, 4);
        s->frame_left = n;
    }
    size_t sent = 0;
    int r;
    if (s->frame_off < 5) {
        r = push_raw(s, s->frame + s->frame_off, 5 - s->frame_off, &sent);
        s->frame_off += sent;
        return r;
    }
    if (s->pre) {
        r = push_raw(s, s->pre + s->pre_off, s->pre_len - s->pre_off, &sent);
        s->pre_off += sent;
        if (s->pre_off == s->pre_len) { free(s->pre); s->pre = NULL; }
    } else {
        size_t i = s->cursor % s->h->cap, n = s->h->cap - i;
        if (n > s->frame_left) n = s->frame_left;
        r = push_raw(s, s->data + i, n, &sent);
        s->cursor += sent;
    }
    s->frame_left -= sent;
    if (s->frame_left == 0) s->frame_off = 0;
    return r;
}

static void signal_job(struct holder *s, int sig) {
    if (s->h->exited || sig < 1 || sig > 64) return;
    pid_t fg = tcgetpgrp(s->master);
    if (sig == SIGHUP) {
        /* zmuxd starts every teardown with SIGHUP; a relay killed soon after means "kill". */
        s->doom_until = now_ms() + DOOM_MS;
        if (fg > 1 && fg != s->child) { kill(-fg, SIGHUP); kill(-fg, SIGCONT); }
        kill(-s->child, SIGHUP);
        kill(-s->child, SIGCONT);
    } else if (kill(fg > 1 ? -fg : -s->child, sig)) {
        kill(-s->child, sig);
    }
}

static void resize_job(struct holder *s, uint16_t rows, uint16_t cols) {
    if (!rows || !cols || (rows == s->h->rows && cols == s->h->cols)) return;
    /* Bytes before a resize must be replayed at the old size, so checkpoint here. */
    fold_wait(s);
    if (s->h->head > 0) {
        fold_start(s, s->h->head, rows, cols);
        fold_wait(s);
    }
    s->h->rows = rows;
    s->h->cols = cols;
    struct winsize ws = {.ws_row = rows, .ws_col = cols};
    ioctl(s->master, TIOCSWINSZ, &ws);
}

static void flush_keys(struct holder *s) {
    while (s->key_len) {
        ssize_t w = write(s->master, s->key, s->key_len);
        if (w <= 0) {
            if (w < 0 && errno != EAGAIN && errno != EINTR) s->key_len = 0;
            return;
        }
        memmove(s->key, s->key + w, s->key_len - (size_t)w);
        s->key_len -= (size_t)w;
    }
}

/* Returns false when the holder should exit because its status was collected. */
static bool client_input(struct holder *s) {
    ssize_t r = recv(s->client, s->in + s->in_len, sizeof s->in - s->in_len, MSG_DONTWAIT);
    if (r < 0 && (errno == EAGAIN || errno == EINTR)) return true;
    if (r <= 0) { drop_client(s); return true; }
    s->in_len += (size_t)r;
    while (s->client >= 0 && s->in_len >= 5) {
        uint32_t len;
        memcpy(&len, s->in + 1, 4);
        if (len > 4096) { drop_client(s); return true; }
        if (s->in_len < 5 + len) break;
        uint8_t *b = s->in + 5;
        uint16_t dims[2];
        int32_t sig;
        switch (s->in[0]) {
        case F_INPUT:
            memcpy(s->key + s->key_len, b, len);
            s->key_len += len;
            flush_keys(s);
            break;
        case F_RESIZE:
            if (len == 4) { memcpy(dims, b, 4); resize_job(s, dims[0], dims[1]); }
            break;
        case F_SIGNAL:
            if (len == 4) { memcpy(&sig, b, 4); signal_job(s, sig); }
            break;
        case F_ACK:
            if (s->exit_sent) return false;
            break;
        case F_PARK:
            s->doom_until = 0;
            drop_client(s);
            return true;
        default:
            drop_client(s);
            return true;
        }
        memmove(s->in, s->in + 5 + len, s->in_len - 5 - len);
        s->in_len -= 5 + len;
    }
    return true;
}

/* Bytes the holder may read now without losing the screen or unsent client data. */
static size_t room(const struct holder *s) {
    uint64_t head = s->h->head, need = s->h->snap;
    uint64_t left = s->h->cap - (head - need);
    if (s->client >= 0) {
        /* A replay may use the whole ring. Once live, a short queue keeps Ctrl-C responsive. */
        uint64_t lag = head - s->cursor, limit = s->h->cap;
        if (s->live) limit = LIVE_LAG < s->h->cap / 2 ? LIVE_LAG : s->h->cap / 2;
        uint64_t slack = lag >= limit ? 0 : limit - lag;
        if (slack < left) left = slack;
    }
    size_t i = head % s->h->cap, edge = s->h->cap - i;
    if (edge < left) left = edge;
    return left > 65536 ? 65536 : (size_t)left;
}

static void read_pty(struct holder *s) {
    size_t n = room(s);
    if (!n) return;
    ssize_t r = read(s->master, s->data + s->h->head % s->h->cap, n);
    if (r > 0) atomic_store(&s->h->head, s->h->head + (uint64_t)r);
    else if (r == 0 || (errno != EAGAIN && errno != EINTR)) s->drained = true;
}

static void reap(struct holder *s) {
    int st;
    pid_t p;
    while ((p = waitpid(-1, &st, WNOHANG)) > 0) {
        if (p == s->folder) fold_done(s, WIFEXITED(st) && WEXITSTATUS(st) == 0);
        else if (p == s->child) {
            s->h->status = st;
            atomic_store(&s->h->exited, 1);
        }
    }
}

static void holder_loop(struct holder *s) {
    int64_t exit_seen = 0;
    for (;;) {
        if (!s->folder && s->h->head - s->h->snap >= s->h->cap / 2)
            fold_start(s, safe_cut(s, s->h->snap, s->h->head), s->h->rows, s->h->cols);
        if (s->folder < 0) fold_done(s, false);
        if (s->folder > 0 && now_ms() > s->fold_deadline) kill(s->folder, SIGKILL);
        if (s->h->exited && !s->drained) {
            /* A background job may hold the PTY open; stop waiting after a short drain. */
            if (!exit_seen) exit_seen = now_ms();
            else if (now_ms() - exit_seen > 250) s->drained = true;
        }
        if (s->discard && s->h->exited) return; /* nobody will ask for this status */
        int r = 1;
        for (int i = 0; i < 8 && s->client >= 0 && r > 0; i++) r = client_step(s);
        if (r < 0) drop_client(s);
        bool want_read = !s->drained && room(s) > 0;
        struct pollfd p[4] = {
            {s->sigs, POLLIN, 0},
            {s->listener, POLLIN, 0},
            {s->drained ? -1 : s->master, (short)((want_read ? POLLIN : 0) | (s->key_len ? POLLOUT : 0)), 0},
            {s->client, 0, 0},
        };
        if (!p[2].events) p[2].fd = -1;
        if (s->client >= 0) {
            if (s->key_len <= sizeof s->key - 2 * sizeof s->in) p[3].events |= POLLIN;
            if (r == 0 && (s->frame_off || s->cursor < s->h->head)) p[3].events |= POLLOUT;
        }
        int wait = r > 0 && s->client >= 0 ? 0 : s->folder > 0 || (s->h->exited && !s->drained) ? 50 : -1;
        if (poll(p, 4, wait) < 0 && errno != EINTR) return;
        if (p[0].revents) {
            struct signalfd_siginfo si;
            while (read(s->sigs, &si, sizeof si) > 0) {}
            reap(s);
        }
        if (p[2].revents & POLLOUT) flush_keys(s);
        if (want_read && p[2].revents) read_pty(s);
        if (p[3].revents && s->client >= 0 && !client_input(s)) return;
        if (p[1].revents) {
            int fd = accept4(s->listener, NULL, NULL, SOCK_CLOEXEC);
            if (fd >= 0) adopt_client(s, fd);
        }
    }
}

static void unlink_all(const char *name) {
    static const char *ext[] = {"sock", "snap", "ring"};
    char p[96];
    for (int i = 0; i < 3; i++) { path_of(p, name, ext[i]); unlink(p); }
}

static void exec_job(int slave, char **argv, mode_t mask) {
    sigset_t none;
    sigemptyset(&none);
    for (int i = 1; i < 32; i++) signal(i, SIG_DFL);
    sigprocmask(SIG_SETMASK, &none, NULL);
    umask(mask);
    if (home_fd >= 0 && fchdir(home_fd)) {}
    if (login_tty(slave)) _exit(126);
    execvp(argv[0], argv);
    fprintf(stderr, "zmux-keep: %s: %s\n", argv[0], strerror(errno));
    _exit(127);
}

static void holder_main(const char *name, uint64_t cap, struct winsize ws, char **argv, int ready, int lock) {
    mode_t mask = umask(077);
    struct holder s = {.name = name, .client = -1};
    char p[96];
    path_of(p, name, "ring");
    int slave;
    struct sockaddr_un a = {.sun_family = AF_UNIX};
    snprintf(a.sun_path, sizeof a.sun_path, "%s.sock", name);
    unlink_all(name);
    int fd = open(p, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0 || flock(fd, LOCK_EX | LOCK_NB) || ftruncate(fd, (off_t)(HDR + cap))) goto fail;
    s.h = mmap(NULL, HDR + cap, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (s.h == MAP_FAILED) goto fail;
    s.data = (uint8_t *)s.h + HDR;
    s.h->cap = cap;
    s.h->rows = ws.ws_row;
    s.h->cols = ws.ws_col;
    s.h->holder = getpid();

    s.listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (s.listener < 0 || bind(s.listener, (void *)&a, sizeof a) || listen(s.listener, 8)) goto fail;
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGCHLD);
    sigprocmask(SIG_BLOCK, &set, NULL);
    s.sigs = signalfd(-1, &set, SFD_CLOEXEC | SFD_NONBLOCK);
    if (s.sigs < 0 || openpty(&s.master, &slave, NULL, NULL, &ws)) goto fail;
    fcntl(s.master, F_SETFD, FD_CLOEXEC);
    fcntl(s.master, F_SETFL, O_NONBLOCK);
    s.child = fork();
    if (s.child < 0) goto fail;
    if (s.child == 0) exec_job(slave, argv, mask);
    close(slave);
    s.h->child = s.child;
    memcpy(s.h->magic, MAGIC, 8);
    char ok = 1;
    if (write(ready, &ok, 1) != 1) {}
    close(ready);
    close(lock);
    int nul = open("/dev/null", O_RDWR);
    for (int i = 0; i < 3; i++) dup2(nul, i);
    if (nul > 2) close(nul);
    holder_loop(&s);
    unlink_all(name);
    _exit(0);
fail:
    fprintf(stderr, "zmux-keep: cannot start %s: %s\n", name, strerror(errno));
    _exit(125);
}

static struct winsize outer_size(void) {
    struct winsize ws = {0};
    if (ioctl(0, TIOCGWINSZ, &ws) || !ws.ws_row || !ws.ws_col) {
        ws.ws_row = 24;
        ws.ws_col = 80;
    }
    return ws;
}

static void start_holder(const char *name, uint64_t cap, char **argv) {
    char p[96];
    path_of(p, name, "lock");
    int lock = open(p, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
    if (lock < 0 || flock(lock, LOCK_EX)) die(p);
    int rfd;
    struct ring_hdr *h = map_ring(name, &rfd);
    if (h) {
        bool alive = holder_alive(rfd);
        munmap(h, HDR + h->cap);
        close(rfd);
        if (alive) { close(lock); return; }
    }
    int ready[2];
    if (pipe2(ready, O_CLOEXEC)) die("pipe");
    pid_t pid = fork();
    if (pid < 0) die("fork");
    if (pid == 0) {
        setsid(); /* leave zmuxd's process group so its teardown cannot reach the job */
        if (fork() == 0) holder_main(name, cap, outer_size(), argv, ready[1], lock);
        _exit(0);
    }
    close(ready[1]);
    waitpid(pid, NULL, 0);
    char ok = 0;
    if (read(ready[0], &ok, 1) != 1) exit(125);
    close(ready[0]);
    close(lock);
}

/* ------------------------------------------------------------------- relay */

static int sig_pipe[2];
static void on_signal(int sig) {
    int e = errno;
    char c = (char)sig;
    if (write(sig_pipe[1], &c, 1) != 1) {}
    errno = e;
}

static bool outer_gone(void) {
    struct pollfd p = {0, POLLIN, 0};
    return poll(&p, 1, 0) > 0 && (p.revents & (POLLHUP | POLLERR | POLLNVAL));
}

static int finish(int sock, int st) {
    tcdrain(1);
    send_frame(sock, F_ACK, NULL, 0);
    char c;
    while (read(sock, &c, 1) > 0) {} /* the holder removes its files, then closes */
    if (WIFSIGNALED(st)) {
        signal(WTERMSIG(st), SIG_DFL);
        sigset_t s;
        sigemptyset(&s);
        sigprocmask(SIG_SETMASK, &s, NULL);
        raise(WTERMSIG(st));
        return 128 + WTERMSIG(st);
    }
    return WEXITSTATUS(st);
}

static int relay(const char *name) {
    int sock = dial(name);
    if (sock < 0) {
        fprintf(stderr, "zmux-keep: no live pane named %s\n", name);
        return 125;
    }
    if (pipe2(sig_pipe, O_CLOEXEC | O_NONBLOCK)) die("pipe");
    static const int sigs[] = {SIGWINCH, SIGHUP, SIGINT, SIGTERM, SIGQUIT, SIGUSR1, SIGUSR2};
    for (size_t i = 0; i < sizeof sigs / sizeof *sigs; i++) {
        struct sigaction a = {.sa_handler = on_signal, .sa_flags = SA_RESTART};
        sigaction(sigs[i], &a, NULL);
    }
    signal(SIGPIPE, SIG_IGN);
    struct termios t;
    if (tcgetattr(0, &t) == 0) {
        cfmakeraw(&t); /* the inner PTY does all line discipline */
        tcsetattr(0, TCSANOW, &t);
    }
    struct winsize ws = outer_size();
    uint16_t dims[2] = {ws.ws_row, ws.ws_col};
    send_frame(sock, F_RESIZE, dims, 4);

    static char buf[65536];
    bool in_open = true;
    for (;;) {
        struct pollfd p[3] = {{sock, POLLIN, 0}, {in_open ? 0 : -1, POLLIN, 0}, {sig_pipe[0], POLLIN, 0}};
        if (poll(p, 3, -1) < 0 && errno != EINTR) return 125;
        if (p[2].revents) {
            char c;
            while (read(sig_pipe[0], &c, 1) == 1) {
                int32_t sig = c;
                if (sig == SIGWINCH) {
                    ws = outer_size();
                    dims[0] = ws.ws_row;
                    dims[1] = ws.ws_col;
                    send_frame(sock, F_RESIZE, dims, 4);
                } else if (sig == SIGHUP && outer_gone()) {
                    return 0; /* the daemon died. The job did not. */
                } else {
                    send_frame(sock, F_SIGNAL, &sig, 4);
                }
            }
        }
        if (p[1].revents) {
            ssize_t r = read(0, buf, 4096);
            if (r <= 0) {
                if (isatty(0) == 0 && !outer_gone()) in_open = false;
                else return 0;
            } else if (!send_frame(sock, F_INPUT, buf, (uint32_t)r)) return 125;
        }
        if (p[0].revents) {
            uint8_t f[5];
            uint32_t len;
            if (!read_all(sock, f, 5)) return 0; /* parked, displaced, or the holder died */
            memcpy(&len, f + 1, 4);
            if (f[0] == F_EXIT) {
                int st;
                if (len != 4 || !read_all(sock, &st, 4)) return 125;
                return finish(sock, st);
            }
            while (len) {
                size_t n = len < sizeof buf ? len : sizeof buf;
                ssize_t r = read(sock, buf, n);
                if (r <= 0) return 0;
                if (!write_all(1, buf, (size_t)r)) return 0;
                len -= (uint32_t)r;
            }
        }
    }
}

/* ---------------------------------------------------------------- commands */

/* Calls fn for each pane; `alive` reflects the holder lock. Returns the sum of results. */
static int each(int (*fn)(const char *, struct ring_hdr *, bool, void *), void *arg) {
    DIR *d = opendir(".");
    if (!d) die("opendir");
    int sum = 0;
    for (struct dirent *e; (e = readdir(d));) {
        char *dot = strrchr(e->d_name, '.');
        if (!dot || strcmp(dot, ".ring")) continue;
        *dot = 0;
        int fd;
        struct ring_hdr *h;
        if (!valid_name(e->d_name) || !(h = map_ring(e->d_name, &fd))) continue;
        sum += fn(e->d_name, h, holder_alive(fd), arg);
        munmap(h, HDR + h->cap);
        close(fd);
    }
    closedir(d);
    return sum;
}

static int cmd_list(const char *n, struct ring_hdr *h, bool alive, void *arg) {
    (void)arg;
    const char *state = !alive ? "lost" : h->exited ? "exited" : h->attached ? "attached" : "detached";
    printf("%s\t%s\tpid=%d\tbytes=%llu\tsize=%ux%u\n", n, state, h->child,
           (unsigned long long)h->head, h->rows, h->cols);
    return 0;
}

static int cmd_park(const char *n, struct ring_hdr *h, bool alive, void *arg) {
    (void)arg;
    if (!alive || !h->attached) return 0;
    int fd = dial(n); /* displaces the relay, which then exits cleanly */
    if (fd < 0) return 1;
    bool ok = send_frame(fd, F_PARK, NULL, 0);
    char b[4096];
    while (read(fd, b, sizeof b) > 0) {}
    close(fd);
    return ok ? 0 : 1;
}

struct restore { const char *zmux, *self, *dir; int restored; };

static int cmd_restore(const char *n, struct ring_hdr *h, bool alive, void *arg) {
    struct restore *r = arg;
    if (!alive || h->attached) return 0;
    char cmd[9000], rows[8], cols[8];
    snprintf(cmd, sizeof cmd, "exec '%s' --dir '%s' attach %s", r->self, r->dir, n);
    snprintf(rows, sizeof rows, "%u", h->rows);
    snprintf(cols, sizeof cols, "%u", h->cols);
    fflush(stdout);
    for (int attempt = 0; attempt < 10 && !h->attached; attempt++) {
        /* A dying daemon can still accept connections for a moment, then reset them. */
        if (attempt) usleep(100000);
        pid_t p = fork();
        if (p == 0) {
            execlp(r->zmux, r->zmux, "new", n, "--rows", rows, "--cols", cols, "--command", cmd, (char *)NULL);
            _exit(127);
        }
        int st;
        if (p < 0 || waitpid(p, &st, 0) < 0) return 1;
        if (WIFEXITED(st) && WEXITSTATUS(st) == 0) {
            r->restored++;
            return 0;
        }
    }
    return h->attached ? 0 : 1;
}

static int cmd_log(const char *name) {
    struct ring_hdr *h = map_ring(name, NULL);
    if (!h) die(name);
    uint64_t head = h->head, at = head > h->cap ? head - h->cap : 0;
    const char *data = (const char *)h + HDR;
    while (at < head) {
        size_t i = at % h->cap, n = h->cap - i;
        if (n > head - at) n = head - at;
        if (!write_all(1, data + i, n)) return 1;
        at += n;
    }
    return 0;
}

/* Restore now, then again each time the daemon named in `pidfile` goes away. */
static _Noreturn void watch(struct restore *r, const char *pidfile) {
    for (;;) {
        int bad = each(cmd_restore, r);
        if (bad) fprintf(stderr, "zmux-keep: %d pane(s) not restored, retrying\n", bad);
        FILE *f = fopen(pidfile, "re");
        int pid = 0;
        if (f && fscanf(f, "%d", &pid) != 1) pid = 0;
        if (f) fclose(f);
        int pfd = pid > 1 ? (int)syscall(SYS_pidfd_open, pid, 0) : -1;
        if (pfd < 0) { usleep(200000); continue; }
        struct pollfd p = {pfd, POLLIN, 0};
        poll(&p, 1, bad ? 200 : -1);
        close(pfd);
    }
}

static int usage(void) {
    fputs("usage: zmux-keep [--dir DIR] COMMAND\n"
          "  run [--ring BYTES] NAME -- CMD [ARG...]   start or rejoin a pane\n"
          "  attach NAME                               rejoin a pane\n"
          "  list                                      show panes\n"
          "  park                                      detach every pane before a planned restart\n"
          "  restore [--zmux PATH] [--watch PIDFILE]   recreate zmux sessions for detached panes\n"
          "  log NAME                                  print retained raw output\n"
          "  kill NAME [SIGNAL]                        signal a job directly\n", stderr);
    return 2;
}

int main(int argc, char **argv) {
    const char *dir = NULL;
    int i = 1;
    char self[4096];
    ssize_t sl = readlink("/proc/self/exe", self, sizeof self - 1);
    if (sl < 0) die("/proc/self/exe");
    self[sl] = 0;
    if (i + 1 < argc && !strcmp(argv[i], "--dir")) { dir = argv[i + 1]; i += 2; }
    if (i >= argc) return usage();
    const char *cmd = argv[i++];
    uint64_t cap = DEFAULT_RING;
    struct restore r = {.zmux = "zmux", .self = self};
    const char *pidfile = NULL;
    char abs_pid[4096], abs_zmux[4096];
    for (; i + 1 < argc && !strncmp(argv[i], "--", 2) && argv[i][2]; i += 2) {
        if (!strcmp(argv[i], "--ring")) cap = strtoull(argv[i + 1], NULL, 10);
        else if (!strcmp(argv[i], "--zmux")) r.zmux = realpath(argv[i + 1], abs_zmux);
        else if (!strcmp(argv[i], "--watch")) {
            char cwd[2048];
            if (argv[i + 1][0] == '/' || !getcwd(cwd, sizeof cwd)) pidfile = argv[i + 1];
            else { snprintf(abs_pid, sizeof abs_pid, "%s/%s", cwd, argv[i + 1]); pidfile = abs_pid; }
        } else return usage();
    }
    if (cap < 65536 || cap > (1ull << 32) || !r.zmux) return usage();
    cap &= ~4095ull;
    const char *name = i < argc ? argv[i] : NULL;
    if (name && !valid_name(name)) {
        fprintf(stderr, "zmux-keep: invalid name\n");
        return 2;
    }
    enter_dir(dir);
    char here[4096];
    if (!getcwd(here, sizeof here)) die("getcwd");
    r.dir = here;
    if (!strcmp(cmd, "list")) return each(cmd_list, NULL);
    if (!strcmp(cmd, "park")) return each(cmd_park, NULL) ? 1 : 0;
    if (!strcmp(cmd, "restore")) {
        if (strchr(here, '\'') || strchr(self, '\'')) return usage();
        if (pidfile) watch(&r, pidfile);
        int bad = each(cmd_restore, &r);
        printf("restored %d, failed %d\n", r.restored, bad);
        return bad ? 1 : 0;
    }
    if (!name) return usage();
    if (!strcmp(cmd, "attach")) return relay(name);
    if (!strcmp(cmd, "log")) return cmd_log(name);
    if (!strcmp(cmd, "kill")) {
        int32_t sig = i + 1 < argc ? atoi(argv[i + 1]) : SIGHUP;
        int fd;
        struct ring_hdr *h = map_ring(name, &fd);
        if (!h || !holder_alive(fd) || h->exited || sig < 1 || sig > 64) {
            fprintf(stderr, "zmux-keep: no live pane named %s\n", name);
            return 1;
        }
        return kill(-h->child, sig) ? 1 : 0;
    }
    if (!strcmp(cmd, "run")) {
        if (i + 2 >= argc || strcmp(argv[i + 1], "--")) return usage();
        start_holder(name, cap, argv + i + 2);
        return relay(name);
    }
    return usage();
}

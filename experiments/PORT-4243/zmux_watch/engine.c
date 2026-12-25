/* Native watch engine: drains a zmuxd event socket on its own thread, without
 * the Python GIL, and matches literals against the visible text of every pane.
 *
 * All pane output passes through one gate, take_output(), which only accepts
 * bytes that continue the stream. Anything else becomes a gap, so output that
 * zmuxd dropped is reported instead of being mistaken for "no match". */
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define LINE_CAP 256
#define MAX_FRAME (16u * 1024 * 1024)

enum { EV_NONE, EV_MATCH, EV_GAP, EV_FRAME, EV_EOF };
enum { TEXT, ESC, ESC_INTER, CSI, STRING };

typedef struct event {
    struct event *next;
    int32_t kind, pane, pattern;
    uint32_t len;
    uint64_t from, to, generation;
    char data[];
} event;

typedef struct {
    char *id;
    uint64_t generation, cursor, tip, armed;
    uint32_t node, line_len;
    uint8_t esc, gapped;
    char line[LINE_CAP];
} pane;

typedef struct {
    pthread_mutex_t lock;
    pthread_cond_t ready;
    pthread_t thread;
    int fd, started;
    event *head, *tail;
    pane *panes;
    size_t pane_count, last_pane;
    uint32_t (*next)[256];
    uint64_t *hits;
    uint64_t all, bytes, emitted;
} engine;

static const uint8_t B64[256] = {
    ['A'] = 1,  ['B'] = 2,  ['C'] = 3,  ['D'] = 4,  ['E'] = 5,  ['F'] = 6,  ['G'] = 7,  ['H'] = 8,
    ['I'] = 9,  ['J'] = 10, ['K'] = 11, ['L'] = 12, ['M'] = 13, ['N'] = 14, ['O'] = 15, ['P'] = 16,
    ['Q'] = 17, ['R'] = 18, ['S'] = 19, ['T'] = 20, ['U'] = 21, ['V'] = 22, ['W'] = 23, ['X'] = 24,
    ['Y'] = 25, ['Z'] = 26, ['a'] = 27, ['b'] = 28, ['c'] = 29, ['d'] = 30, ['e'] = 31, ['f'] = 32,
    ['g'] = 33, ['h'] = 34, ['i'] = 35, ['j'] = 36, ['k'] = 37, ['l'] = 38, ['m'] = 39, ['n'] = 40,
    ['o'] = 41, ['p'] = 42, ['q'] = 43, ['r'] = 44, ['s'] = 45, ['t'] = 46, ['u'] = 47, ['v'] = 48,
    ['w'] = 49, ['x'] = 50, ['y'] = 51, ['z'] = 52, ['0'] = 53, ['1'] = 54, ['2'] = 55, ['3'] = 56,
    ['4'] = 57, ['5'] = 58, ['6'] = 59, ['7'] = 60, ['8'] = 61, ['9'] = 62, ['+'] = 63, ['/'] = 64,
};

/* Decodes padded base64 in place. Returns the decoded size, or -1 when malformed. */
static ssize_t unbase64(uint8_t *s, size_t n) {
    uint8_t *out = s;
    size_t pad = n && s[n - 1] == '=' ? 1 + (n > 1 && s[n - 2] == '=') : 0;
    if (n % 4) return -1;
    for (size_t i = 0; i < n; i += 4) {
        uint32_t v = 0;
        size_t keep = i + 4 == n ? 4 - pad : 4;
        for (size_t j = 0; j < 4; j++) {
            uint8_t c = j < keep ? B64[s[i + j]] : 1;
            if (!c) return -1;
            v = v << 6 | (uint32_t)(c - 1);
        }
        for (size_t j = 0; j + 1 < keep; j++) *out++ = (uint8_t)(v >> (16 - 8 * j));
    }
    return out - s;
}

/* Caller holds the lock. */
static int emit(engine *e, int kind, int32_t p, int32_t pattern, uint64_t from, uint64_t to,
                uint64_t generation, const char *data, size_t len) {
    event *ev = malloc(sizeof *ev + len);
    if (!ev) return -1;
    *ev = (event){NULL, kind, p, pattern, (uint32_t)len, from, to, generation};
    if (len) memcpy(ev->data, data, len);
    if (e->tail) e->tail->next = ev; else e->head = ev;
    e->tail = ev;
    e->emitted++;
    pthread_cond_signal(&e->ready);
    return 0;
}

/* Feeds one visible byte to the matcher. `end` is the raw offset just past it. */
static int visible(engine *e, pane *p, uint8_t c, uint64_t end) {
    if (c == '\n') p->line_len = 0;
    else if (p->line_len < LINE_CAP) p->line[p->line_len++] = (char)c;
    p->node = e->next[p->node][c];
    uint64_t hit = e->hits[p->node] & p->armed;
    p->armed &= ~hit;
    for (int i = 0; hit; i++, hit >>= 1)
        if (hit & 1 && emit(e, EV_MATCH, (int32_t)(p - e->panes), i, 0, end, p->generation,
                            p->line, p->line_len)) return -1;
    return 0;
}

/* Strips ANSI escapes and control bytes, then matches what a reader would see. */
static int scan(engine *e, pane *p, const uint8_t *s, size_t n) {
    for (size_t i = 0; i < n; i++) {
        uint8_t c = s[i];
        uint64_t end = p->cursor + i + 1;
        if (c == 0x1b) {
            p->esc = ESC; /* also the first half of ESC \, which ends a string */
            continue;
        }
        switch (p->esc) {
        case TEXT:
            if ((c >= 0x20 && c != 0x7f) || c == '\n' || c == '\t')
                if (visible(e, p, c, end)) return -1;
            break;
        case ESC:
            if (c == '[') p->esc = CSI;
            else if (c == ']' || c == 'P' || c == 'X' || c == '^' || c == '_') p->esc = STRING;
            else p->esc = c >= 0x20 && c <= 0x2f ? ESC_INTER : TEXT;
            break;
        case ESC_INTER:
            if (c >= 0x30) p->esc = TEXT;
            break;
        case CSI:
            if (c >= 0x40 && c <= 0x7e) p->esc = TEXT;
            break;
        case STRING:
            if (c == 0x07) p->esc = TEXT;
            break;
        }
    }
    p->cursor += n;
    e->bytes += n;
    return 0;
}

static void restart(engine *e, pane *p, uint64_t generation) {
    p->generation = generation;
    p->cursor = p->tip = 0;
    p->armed = e->all;
    p->node = p->line_len = 0;
    p->esc = TEXT;
    p->gapped = 0;
}

static int note_gap(engine *e, pane *p, uint64_t to) {
    if (to > p->tip) p->tip = to;
    if (p->gapped || p->tip <= p->cursor) return 0;
    p->gapped = 1;
    return emit(e, EV_GAP, (int32_t)(p - e->panes), -1, p->cursor, p->tip, p->generation, NULL, 0);
}

/* The only way output reaches the matcher. Repairs pass `repair` to close a gap. */
static int take_output(engine *e, pane *p, uint64_t generation, uint64_t offset,
                       const uint8_t *s, size_t n, int repair) {
    if (generation < p->generation) return 0;
    if (generation > p->generation) restart(e, p, generation);
    uint64_t end = offset + n;
    if (end > p->tip) p->tip = end;
    if (offset > p->cursor) return note_gap(e, p, end);
    if (end > p->cursor) {
        size_t skip = (size_t)(p->cursor - offset);
        if (scan(e, p, s + skip, n - skip)) return -1;
    }
    if (repair) {
        p->gapped = 0;
        return note_gap(e, p, p->tip);
    }
    return 0;
}

/* ---- pane_output frames ------------------------------------------------ */

typedef struct { uint8_t *s; size_t n; int string; } span;

/* Reads one JSON token or balanced value at *i. Returns 0 at malformed input. */
static int value(uint8_t *s, size_t n, size_t *i, span *out) {
    size_t start = *i, depth = 0;
    out->string = 0;
    if (*i < n && s[*i] == '"') {
        uint8_t *close = memchr(s + *i + 1, '"', n - *i - 1);
        if (!close) return 0;
        /* No escape can precede the quote in base64 or an id; reject the rest. */
        if (close[-1] == '\\') return 0;
        *out = (span){s + *i + 1, (size_t)(close - s) - *i - 1, 1};
        *i = (size_t)(close - s) + 1;
        return 1;
    }
    for (; *i < n; (*i)++) {
        uint8_t c = s[*i];
        if (c == '"') return 0; /* strings inside nested values are not needed here */
        if (c == '{' || c == '[') depth++;
        else if (c == '}' || c == ']') { if (!depth) break; depth--; }
        else if (c == ',' && !depth) break;
    }
    *out = (span){s + start, *i - start, 0};
    return out->n > 0;
}

static int is(span v, const char *text) {
    return v.n == strlen(text) && !memcmp(v.s, text, v.n);
}

static int number(span v, uint64_t *out) {
    if (v.string || !v.n || v.n > 19) return 0;
    *out = 0;
    for (size_t i = 0; i < v.n; i++) {
        if (v.s[i] < '0' || v.s[i] > '9') return 0;
        *out = *out * 10 + (v.s[i] - '0');
    }
    return 1;
}

typedef struct { span method, id, data, offset, generation; } output_frame;

/* Walks one compact JSON object, descending into "params". */
static int fields(uint8_t *s, size_t n, size_t *i, output_frame *f, int nested) {
    if (*i >= n || s[(*i)++] != '{') return 0;
    for (;;) {
        span key, v;
        if (!value(s, n, i, &key) || !key.string || *i >= n || s[(*i)++] != ':') return 0;
        if (!nested && is(key, "params")) {
            if (!fields(s, n, i, f, 1)) return 0;
        } else {
            if (!value(s, n, i, &v)) return 0;
            if (!nested && is(key, "method")) f->method = v;
            else if (nested && is(key, "pane_id")) f->id = v;
            else if (nested && is(key, "data_base64")) f->data = v;
            else if (nested && is(key, "offset")) f->offset = v;
            else if (nested && is(key, "generation")) f->generation = v;
        }
        if (*i >= n) return 0;
        uint8_t c = s[(*i)++];
        if (c == '}') return 1;
        if (c != ',') return 0;
    }
}

static pane *find(engine *e, span id) {
    for (size_t k = 0; k < e->pane_count; k++) {
        size_t i = (e->last_pane + k) % e->pane_count;
        if (is(id, e->panes[i].id)) {
            e->last_pane = i;
            return &e->panes[i];
        }
    }
    return NULL;
}

/* Handles one line. Frames that are not plain pane_output go to Python whole. */
static int line(engine *e, uint8_t *s, size_t n) {
    output_frame f = {0};
    size_t i = 0;
    uint64_t offset, generation;
    if (!fields(s, n, &i, &f, 0) || !is(f.method, "pane_output") || !f.id.string ||
        !f.data.string || !number(f.offset, &offset) || !number(f.generation, &generation))
        return emit(e, EV_FRAME, -1, -1, 0, 0, 0, (char *)s, n);
    pane *p = find(e, f.id);
    if (!p) return 0;
    ssize_t size = unbase64(f.data.s, f.data.n);
    return size < 0 ? -1 : take_output(e, p, generation, offset, f.data.s, (size_t)size, 0);
}

static void *reader(void *arg) {
    engine *e = arg;
    size_t cap = 1 << 20, len = 0, from = 0;
    uint8_t *buf = malloc(cap);
    while (buf) {
        if (len == cap) {
            uint8_t *grown = cap < MAX_FRAME ? realloc(buf, cap * 2) : NULL;
            if (!grown) break;
            buf = grown;
            cap *= 2;
        }
        ssize_t got = read(e->fd, buf + len, cap - len);
        if (got <= 0) break;
        len += (size_t)got;
        size_t start = 0;
        uint8_t *nl;
        int bad = 0;
        pthread_mutex_lock(&e->lock);
        while (!bad && (nl = memchr(buf + from, '\n', len - from))) {
            size_t end = (size_t)(nl - buf);
            if (end > start) bad = line(e, buf + start, end - start);
            start = from = end + 1;
        }
        pthread_mutex_unlock(&e->lock);
        if (bad) break;
        memmove(buf, buf + start, len - start);
        from = len -= start;
    }
    free(buf);
    pthread_mutex_lock(&e->lock);
    emit(e, EV_EOF, -1, -1, 0, 0, 0, NULL, 0);
    pthread_mutex_unlock(&e->lock);
    return NULL;
}

/* ---- interface used by engine.py -------------------------------------- */

void zw_free(engine *e) {
    if (!e) return;
    if (e->started) {
        shutdown(e->fd, SHUT_RDWR);
        pthread_join(e->thread, NULL);
    }
    while (e->head) {
        event *ev = e->head;
        e->head = ev->next;
        free(ev);
    }
    for (size_t i = 0; i < e->pane_count; i++) free(e->panes[i].id);
    free(e->panes);
    free(e->next);
    free(e->hits);
    pthread_cond_destroy(&e->ready);
    pthread_mutex_destroy(&e->lock);
    free(e);
}

/* Builds an Aho-Corasick automaton for at most 64 non-empty literals. */
engine *zw_new(const char *const *patterns, const size_t *lens, size_t count,
               const char *const *ids, const uint64_t *generations, size_t panes) {
    size_t cap = 1, used = 1, head = 0, tail = 0;
    engine *e = calloc(1, sizeof *e);
    if (!e) return NULL;
    pthread_mutex_init(&e->lock, NULL);
    pthread_condattr_t attr;
    pthread_condattr_init(&attr);
#ifndef __APPLE__
    pthread_condattr_setclock(&attr, CLOCK_MONOTONIC);
#endif
    pthread_cond_init(&e->ready, &attr);
    pthread_condattr_destroy(&attr);
    for (size_t i = 0; i < count; i++) cap += lens[i];
    e->next = calloc(cap, sizeof *e->next);
    e->hits = calloc(cap, sizeof *e->hits);
    e->panes = calloc(panes ? panes : 1, sizeof *e->panes);
    uint32_t *fail = calloc(cap, sizeof *fail), *queue = calloc(cap, sizeof *queue);
    if (!e->next || !e->hits || !e->panes || !fail || !queue || count > 64) goto broken;
    for (size_t i = 0; i < count; i++) {
        uint32_t node = 0;
        for (size_t j = 0; j < lens[i]; j++) {
            uint32_t *to = &e->next[node][(uint8_t)patterns[i][j]];
            if (!*to) *to = (uint32_t)used++;
            node = *to;
        }
        e->hits[node] |= 1ull << i;
        e->all |= 1ull << i;
    }
    for (int c = 0; c < 256; c++)
        if (e->next[0][c]) queue[tail++] = e->next[0][c];
    while (head < tail) {
        uint32_t node = queue[head++];
        e->hits[node] |= e->hits[fail[node]];
        for (int c = 0; c < 256; c++) {
            uint32_t to = e->next[node][c], other = e->next[fail[node]][c];
            if (to) { fail[to] = other; queue[tail++] = to; }
            else e->next[node][c] = other;
        }
    }
    for (; e->pane_count < panes; e->pane_count++) {
        pane *p = &e->panes[e->pane_count];
        if (!(p->id = strdup(ids[e->pane_count]))) goto broken;
        restart(e, p, generations[e->pane_count]);
    }
    free(fail);
    free(queue);
    return e;
broken:
    free(fail);
    free(queue);
    zw_free(e);
    return NULL;
}

int zw_start(engine *e, int fd) {
    e->fd = fd;
    e->started = !pthread_create(&e->thread, NULL, reader, e);
    return e->started ? 0 : -1;
}

/* Gives the matcher exact bytes from outside the live stream. With `lost`, first
 * gives up on [cursor, offset), so matching resumes at the data. */
int zw_repair(engine *e, size_t index, uint64_t generation, uint64_t offset,
              const uint8_t *data, size_t len, int lost) {
    pthread_mutex_lock(&e->lock);
    pane *p = &e->panes[index];
    if (lost && generation == p->generation && offset > p->cursor) {
        p->cursor = offset;
        p->node = p->line_len = 0;
        p->esc = TEXT;
    }
    int rc = take_output(e, p, generation, offset, data, len, 1);
    pthread_mutex_unlock(&e->lock);
    return rc;
}

/* Records output known to exist up to `to`, for drops with nothing after them. */
int zw_expect(engine *e, size_t index, uint64_t generation, uint64_t to) {
    pthread_mutex_lock(&e->lock);
    pane *p = &e->panes[index];
    if (generation > p->generation) restart(e, p, generation);
    int rc = generation == p->generation ? note_gap(e, p, to) : 0;
    pthread_mutex_unlock(&e->lock);
    return rc;
}

/* `emitted` counts all events so far, so a caller can tell when it has handled them. */
void zw_position(engine *e, size_t index, uint64_t *generation, uint64_t *cursor, uint64_t *emitted) {
    pthread_mutex_lock(&e->lock);
    *generation = e->panes[index].generation;
    *cursor = e->panes[index].cursor;
    *emitted = e->emitted;
    pthread_mutex_unlock(&e->lock);
}

uint64_t zw_bytes(engine *e) {
    pthread_mutex_lock(&e->lock);
    uint64_t n = e->bytes;
    pthread_mutex_unlock(&e->lock);
    return n;
}

/* Returns the next event, or NULL at the timeout. The caller frees it with zw_event_free. */
event *zw_next(engine *e, int64_t timeout_ms) {
    struct timespec until;
#ifdef __APPLE__
    clock_gettime(CLOCK_REALTIME, &until);
#else
    clock_gettime(CLOCK_MONOTONIC, &until);
#endif
    until.tv_sec += timeout_ms / 1000;
    until.tv_nsec += timeout_ms % 1000 * 1000000;
    if (until.tv_nsec >= 1000000000) { until.tv_sec++; until.tv_nsec -= 1000000000; }
    pthread_mutex_lock(&e->lock);
    while (!e->head && !pthread_cond_timedwait(&e->ready, &e->lock, &until)) {}
    event *ev = e->head;
    if (ev && !(e->head = ev->next)) e->tail = NULL;
    pthread_mutex_unlock(&e->lock);
    return ev;
}

void zw_event_free(event *ev) { free(ev); }

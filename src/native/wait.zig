//! Condition-variable wait engine (`pane.wait`) and sentinel-framed command
//! execution (`pane.exec`) for `NativeSession`, with zero busy-spinning.

const std = @import("std");
const exec = @import("exec.zig");
const vt_mod = @import("../vt.zig");
const sys = @import("../sys.zig");
const session = @import("session.zig");

const Allocator = std.mem.Allocator;
const assert = std.debug.assert;
const NativeSession = session.NativeSession;

/// Maximum raw tail scanned per pattern check to keep `pane.wait` bounded.
const wait_scan_max_bytes: usize = 256 * 1024;
/// Upper bound on regex backtracking steps per call to prevent ReDoS.
const regex_max_steps: usize = 100_000;
/// Maximum captured output bytes returned by `pane.exec`.
pub const exec_capture_max_bytes = exec.exec_capture_max_bytes;
pub const ExecWatch = exec.ExecWatch;
pub const execInPane = exec.execInPane;
pub const execWithPeer = exec.execWithPeer;

/// Why `NativeSession.waitCondition` resolved.
pub const WaitReason = enum {
    pattern,
    exit,
    idle,
    prompt,
    status,
    timeout,

    /// Wire-format label matching OpenRPC `PaneWaitResult.reason`.
    pub fn label(self: WaitReason) []const u8 {
        return @tagName(self);
    }
};

/// Conditions awaited by `NativeSession.waitCondition`.
pub const WaitOptions = struct {
    pattern: ?[]const u8 = null,
    regex: bool = false,
    exit: bool = false,
    idle_ms: ?u64 = null,
    prompt_state: ?vt_mod.PromptState = null,
    agent_status: ?vt_mod.AgentStatus = null,
    command_done: bool = false,
    foreground_return: bool = false,
    timeout_ms: u64 = 30_000,
    /// Optional minimum scrollback offset for pattern matching.
    from_offset: ?u64 = null,
    /// Optional external stop flag (e.g. server shutdown / closed connection).
    stop_flag: ?*const std.atomic.Value(bool) = null,
    peer_fd: ?sys.fd_t = null,
    execution: ?*ExecWatch = null,
};

/// Owned outcome of `NativeSession.waitCondition`.
pub const WaitResult = struct {
    matched: bool,
    reason: WaitReason,
    match_text: ?[]u8 = null,
    exit_code: ?u32 = null,
    signal: ?u32 = null,
    generation: u64 = 0,
    offset: u64 = 0,
    screen_text: []u8,

    /// Free owned string buffers.
    pub fn deinit(self: *WaitResult, allocator: Allocator) void {
        if (self.match_text) |m| allocator.free(m);
        allocator.free(self.screen_text);
        self.* = undefined;
    }
};

/// Owned outcome of `NativeSession.execInPane`.
pub const ExecResult = struct {
    exit_code: ?i32 = null,
    signal: ?u32 = null,
    output: []u8,
    timed_out: bool = false,
    duration_ms: u64 = 0,

    /// Release captured output bytes.
    pub fn deinit(self: *ExecResult, allocator: Allocator) void {
        allocator.free(self.output);
        self.* = undefined;
    }
};

/// Wait on `self.state_changed` until any requested condition in `opts` is met
/// or `opts.timeout_ms` elapses. Performs zero busy-spinning.
pub fn waitCondition(self: *NativeSession, allocator: Allocator, opts: WaitOptions) !WaitResult {
    assert(opts.timeout_ms >= 1);
    const start_ms = session.monotonicMs(self);
    const timeout_i64: i64 = @intCast(@min(opts.timeout_ms, @as(u64, std.math.maxInt(i64) / 2)));
    const deadline_ms = start_ms + timeout_i64;
    assert(deadline_ms >= start_ms);

    self.mutex.lockUncancelable(self.io);
    defer self.mutex.unlock(self.io);

    const initial_cmd_seq = self.vt.osc.completion_seq;
    while (true) {
        if (try checkConditionsLocked(self, allocator, opts, start_ms, initial_cmd_seq)) |res| {
            return res;
        }
        const now_ms = session.monotonicMs(self);
        const stopped = self.input_stopped.load(.seq_cst) or
            (opts.stop_flag != null and opts.stop_flag.?.load(.seq_cst));
        if (stopped or now_ms >= deadline_ms or disconnected(opts.peer_fd)) {
            return buildResultLocked(self, allocator, false, .timeout, null);
        }
        const sleep_ms = nextWakeMsLocked(self, opts, start_ms, now_ms, deadline_ms);
        assert(sleep_ms >= 1);
        self.state_changed.waitTimeout(self.io, &self.mutex, .{
            .duration = .{ .raw = .fromMilliseconds(sleep_ms), .clock = .awake },
        }) catch |err| switch (err) {
            error.Timeout => {},
            error.Canceled => return buildResultLocked(self, allocator, false, .timeout, null),
        };
    }
}

fn disconnected(peer: ?sys.fd_t) bool {
    // Register read interest on both poll backends, but never consume
    // pipelined requests or mistake ordinary data for cancellation.
    const poll = std.posix.POLL;
    var fds = [_]std.posix.pollfd{.{ .fd = peer orelse return false, .events = poll.IN, .revents = 0 }};
    _ = sys.poll(&fds, 0) catch return true;
    return fds[0].revents & (poll.HUP | poll.ERR | poll.NVAL) != 0;
}

fn nextWakeMsLocked(
    self: *const NativeSession,
    opts: WaitOptions,
    start_ms: i64,
    now_ms: i64,
    deadline_ms: i64,
) i64 {
    var wake_at = deadline_ms;
    if (opts.peer_fd != null or opts.stop_flag != null) wake_at = @min(wake_at, now_ms + 100);
    if (opts.idle_ms) |idle_u64| {
        const idle_i64: i64 = @intCast(@min(idle_u64, @as(u64, std.math.maxInt(i64) / 2)));
        const ref_ms = self.last_output_ms orelse start_ms;
        wake_at = @min(wake_at, ref_ms + idle_i64);
    }
    if (opts.foreground_return) {
        wake_at = @min(wake_at, now_ms + 50);
    }
    return @max(@as(i64, 1), wake_at - now_ms);
}

fn checkConditionsLocked(
    self: *NativeSession,
    allocator: Allocator,
    opts: WaitOptions,
    start_ms: i64,
    initial_cmd_seq: u64,
) !?WaitResult {
    if (opts.execution) |watch| {
        if (watch.failed) return error.OutOfMemory;
        if (watch.code != null) return try buildResultLocked(self, allocator, true, .pattern, null);
    }
    const done = self.stream_finalized.load(.seq_cst) or
        (opts.execution == null and self.state_value.load(.monotonic) == .terminated);
    if (opts.exit and done) {
        return try buildResultLocked(self, allocator, true, .exit, null);
    }
    if (opts.pattern) |pat| {
        if (try matchPaneTextLocked(self, allocator, pat, opts.regex, opts.from_offset)) |matched| {
            errdefer allocator.free(matched);
            return try buildResultLocked(self, allocator, true, .pattern, matched);
        }
    }
    if (opts.prompt_state) |want| {
        if (self.vt.osc.prompt_state == want) {
            return try buildResultLocked(self, allocator, true, .prompt, null);
        }
    }
    if (opts.command_done and self.vt.osc.completion_seq != initial_cmd_seq) {
        return try buildResultLocked(self, allocator, true, .prompt, null);
    }
    if (opts.agent_status) |want| {
        if (self.vt.osc.agent_status == want) {
            return try buildResultLocked(self, allocator, true, .status, null);
        }
    }
    if (opts.foreground_return) {
        const fg = self.handle.foregroundPgid();
        if (fg == self.handle.child_pid) {
            return try buildResultLocked(self, allocator, true, .prompt, null);
        }
    }
    if (opts.idle_ms) |idle_u64| {
        const idle_i64: i64 = @intCast(@min(idle_u64, @as(u64, std.math.maxInt(i64) / 2)));
        const ref_ms = self.last_output_ms orelse start_ms;
        if (session.monotonicMs(self) - ref_ms >= idle_i64) {
            return try buildResultLocked(self, allocator, true, .idle, null);
        }
    }
    return null;
}

fn buildResultLocked(
    self: *NativeSession,
    allocator: Allocator,
    matched: bool,
    reason: WaitReason,
    match_text: ?[]u8,
) !WaitResult {
    const screen_text = try vt_mod.renderPlainText(&self.vt, allocator, .{});
    const exit = session.exitInfoLocked(self);
    return .{
        .matched = matched,
        .reason = reason,
        .match_text = match_text,
        .exit_code = if (exit) |e| e.exit_code else null,
        .signal = if (exit) |e| e.signal else null,
        .generation = self.generation_value,
        .offset = self.scrollback.endOffset(),
        .screen_text = screen_text,
    };
}

fn matchPaneTextLocked(
    self: *NativeSession,
    allocator: Allocator,
    pattern: []const u8,
    use_regex: bool,
    from_offset: ?u64,
) !?[]u8 {
    if (pattern.len == 0) return try allocator.dupe(u8, "");
    const end_off = self.scrollback.endOffset();
    const start_off = self.scrollback.startOffset();
    const scan_from = if (from_offset) |off| @max(off, start_off) else start_off;
    if (end_off > scan_from) {
        const avail: usize = @intCast(@min(end_off - scan_from, wait_scan_max_bytes));
        const raw = try self.scrollback.view().copyRange(allocator, self.scrollback.len - avail);
        defer allocator.free(raw);
        if (findMatch(raw, pattern, use_regex)) |hit| {
            return try allocator.dupe(u8, hit);
        }
    }
    if (from_offset == null) {
        const plain = try vt_mod.renderPlainText(&self.vt, allocator, .{});
        defer allocator.free(plain);
        if (findMatch(plain, pattern, use_regex)) |hit| {
            return try allocator.dupe(u8, hit);
        }
    }
    return null;
}

/// Match `pattern` against `haystack` either as a literal substring or as a
/// bounded regular expression (`^`, `$`, `.`, `*`, `+`, `?`, `[...]`, `\d/\w/\s`).
pub fn findMatch(haystack: []const u8, pattern: []const u8, use_regex: bool) ?[]const u8 {
    if (!use_regex) {
        const pos = std.mem.indexOf(u8, haystack, pattern) orelse return null;
        assert(pos + pattern.len <= haystack.len);
        return haystack[pos .. pos + pattern.len];
    }
    var steps: usize = 0;
    if (pattern.len > 0 and pattern[0] == '^') {
        const end = matchHere(pattern[1..], haystack, 0, &steps) orelse return null;
        assert(end <= haystack.len);
        return haystack[0..end];
    }
    // Jump between literal-prefix hits so bytes that cannot start a match cost no steps.
    const prefix = literalPrefix(pattern);
    var start: usize = 0;
    while (start <= haystack.len) : (start += 1) {
        if (steps >= regex_max_steps) return null;
        start = std.mem.indexOfPos(u8, haystack, start, prefix) orelse return null;
        if (matchHere(pattern, haystack, start, &steps)) |end| {
            assert(end >= start and end <= haystack.len);
            return haystack[start..end];
        }
    }
    return null;
}

/// Leading bytes of `pattern` that every match must start with verbatim.
fn literalPrefix(pattern: []const u8) []const u8 {
    const end = std.mem.indexOfAny(u8, pattern, "\\.[$*+?") orelse return pattern;
    // A quantifier applies to the byte before it, so that byte is not fixed.
    const quantified = end > 0 and std.mem.indexOfScalar(u8, "*+?", pattern[end]) != null;
    const prefix = pattern[0 .. end - @intFromBool(quantified)];
    assert(prefix.len < pattern.len);
    return prefix;
}

fn matchHere(pat: []const u8, text: []const u8, pos: usize, steps: *usize) ?usize {
    if (steps.* >= regex_max_steps) return null;
    steps.* += 1;
    if (pat.len == 0) return pos;
    if (pat.len == 1 and pat[0] == '$') return if (pos == text.len) pos else null;

    const atom = parseAtom(pat);
    const rest = pat[atom.len..];
    if (rest.len > 0 and (rest[0] == '*' or rest[0] == '+' or rest[0] == '?')) {
        return matchQuantified(atom, rest[0], rest[1..], text, pos, steps);
    }
    if (pos < text.len and atomMatches(atom, text[pos])) {
        return matchHere(rest, text, pos + 1, steps);
    }
    return null;
}

fn matchQuantified(
    atom: Atom,
    quant: u8,
    rest: []const u8,
    text: []const u8,
    pos: usize,
    steps: *usize,
) ?usize {
    const min_rep: usize = if (quant == '+') 1 else 0;
    const max_rep: usize = if (quant == '?') 1 else text.len - pos;
    var matched: usize = 0;
    while (matched < max_rep and pos + matched < text.len and atomMatches(atom, text[pos + matched])) {
        matched += 1;
    }
    var take = matched;
    while (true) {
        if (take < min_rep) return null;
        if (matchHere(rest, text, pos + take, steps)) |end| return end;
        if (take == min_rep) return null;
        take -= 1;
    }
}

const Atom = struct {
    kind: enum { any, literal, digit, word, space, class },
    byte: u8 = 0,
    slice: []const u8 = "",
    len: usize = 1,
};

fn parseAtom(pat: []const u8) Atom {
    assert(pat.len > 0);
    if (pat[0] == '.') return .{ .kind = .any, .len = 1 };
    if (pat[0] == '\\' and pat.len >= 2) {
        return switch (pat[1]) {
            'd' => .{ .kind = .digit, .len = 2 },
            'w' => .{ .kind = .word, .len = 2 },
            's' => .{ .kind = .space, .len = 2 },
            else => .{ .kind = .literal, .byte = pat[1], .len = 2 },
        };
    }
    if (pat[0] == '[') {
        if (std.mem.indexOfScalarPos(u8, pat, 1, ']')) |close| {
            return .{ .kind = .class, .slice = pat[1..close], .len = close + 1 };
        }
    }
    return .{ .kind = .literal, .byte = pat[0], .len = 1 };
}

fn atomMatches(atom: Atom, b: u8) bool {
    return switch (atom.kind) {
        .any => b != '\n',
        .literal => b == atom.byte,
        .digit => std.ascii.isDigit(b),
        .word => std.ascii.isAlphanumeric(b) or b == '_',
        .space => std.ascii.isWhitespace(b),
        .class => classMatches(atom.slice, b),
    };
}

fn classMatches(spec: []const u8, b: u8) bool {
    const negate = spec.len > 0 and spec[0] == '^';
    const body = if (negate) spec[1..] else spec;
    var i: usize = 0;
    var hit = false;
    while (i < body.len) {
        if (i + 2 < body.len and body[i + 1] == '-') {
            if (b >= body[i] and b <= body[i + 2]) hit = true;
            i += 3;
        } else {
            if (b == body[i]) hit = true;
            i += 1;
        }
    }
    return if (negate) !hit else hit;
}

test "findMatch supports literal substring and bounded regex matching" {
    try std.testing.expectEqualStrings("world", findMatch("hello world", "world", false).?);
    try std.testing.expect(findMatch("hello", "xyz", false) == null);
    try std.testing.expectEqualStrings("code:42__", findMatch("xx code:42__ yy", "code:[0-9]+__", true).?);
    try std.testing.expectEqualStrings("abc", findMatch("abc123", "^[a-z]+", true).?);
    try std.testing.expect(findMatch("123abc", "^[a-z]+", true) == null);
    try std.testing.expectEqualStrings("99", findMatch("exit=99", "\\d+$", true).?);
}

test "literalPrefix keeps only bytes every match must start with" {
    try std.testing.expectEqualStrings("__ZMUX_E_0f:", literalPrefix("__ZMUX_E_0f:[0-9]+__"));
    try std.testing.expectEqualStrings("abc", literalPrefix("abc"));
    try std.testing.expectEqualStrings("ab", literalPrefix("abc*"));
    try std.testing.expectEqualStrings("ab", literalPrefix("abc?d"));
    try std.testing.expectEqualStrings("exit", literalPrefix("exit$"));
    for ([_][]const u8{ "", "$", "a+b", "+a", ".a", "\\da", "[ab]c" }) |pattern| {
        try std.testing.expectEqualStrings("", literalPrefix(pattern));
    }
    try std.testing.expectEqualStrings("ac", findMatch("xxac", "ab?c", true).?);
    try std.testing.expectEqualStrings("+a", findMatch("x+a", "+a", true).?);
}

test "findMatch reaches a literal-prefixed regex past the step budget" {
    const allocator = std.testing.allocator;
    const pattern = "__ZMUX_E_0f:[0-9]+__";
    const marker = "__ZMUX_E_0f:7__";
    for ([_]u8{ 'x', '_' }) |filler| {
        const text = try allocator.alloc(u8, 2 * regex_max_steps + marker.len);
        defer allocator.free(text);
        @memset(text, filler);
        @memcpy(text[text.len - marker.len ..], marker);
        try std.testing.expectEqualStrings(marker, findMatch(text, pattern, true).?);
        // A marker still arriving must not match at any split point.
        for (1..marker.len + 1) |missing| {
            try std.testing.expect(findMatch(text[0 .. text.len - missing], pattern, true) == null);
        }
    }
}

test "waitCondition resolves pattern, regex, OSC prompt/status, idle, exit, and timeout" {
    const harness = @import("harness.zig");
    if (!harness.supported_os) return error.SkipZigTest;
    const allocator = std.testing.allocator;

    const native = try NativeSession.create(allocator, std.testing.io, .{
        .id = "wait-live-test",
        .shell = "/bin/sh",
        .command = "printf 'TOKEN_42\\n\\033]133;A\\007\\033]7501;done;ok\\007'; sleep 0.2; exit 3",
    });
    defer native.destroy();

    var pat = try native.waitCondition(allocator, .{ .pattern = "TOKEN_[0-9]+", .regex = true, .timeout_ms = 5_000 });
    defer pat.deinit(allocator);
    try std.testing.expect(pat.matched);
    try std.testing.expectEqual(WaitReason.pattern, pat.reason);
    try std.testing.expectEqualStrings("TOKEN_42", pat.match_text.?);

    var pr = try native.waitCondition(allocator, .{ .prompt_state = .prompt, .timeout_ms = 5_000 });
    defer pr.deinit(allocator);
    try std.testing.expect(pr.matched and pr.reason == .prompt);

    var st = try native.waitCondition(allocator, .{ .agent_status = .done, .timeout_ms = 5_000 });
    defer st.deinit(allocator);
    try std.testing.expect(st.matched and st.reason == .status);

    var ex = try native.waitCondition(allocator, .{ .exit = true, .timeout_ms = 5_000 });
    defer ex.deinit(allocator);
    try std.testing.expect(ex.matched and ex.reason == .exit);
    try std.testing.expectEqual(@as(?u32, 3), ex.exit_code);

    var to = try native.waitCondition(allocator, .{ .pattern = "NEVER_PRESENT", .timeout_ms = 20 });
    defer to.deinit(allocator);
    try std.testing.expect(!to.matched and to.reason == .timeout);
}

test "disconnect probe leaves pipelined input alone and sees peer close" {
    const pair = try sys.socketPair();
    defer sys.close(pair[0]);
    try sys.sendAll(pair[1], "next\n");
    try std.testing.expect(!disconnected(pair[0]));
    sys.close(pair[1]);
    try std.testing.expect(disconnected(pair[0]));
}

test "command done observes D while running even if C starts another command in the same read" {
    const harness = @import("harness.zig");
    if (!harness.supported_os) return error.SkipZigTest;
    const a = std.testing.allocator;
    const n = try harness.testCreate(null, "exec cat", .{});
    defer n.destroy();
    n.mutex.lockUncancelable(n.io);
    defer n.mutex.unlock(n.io);
    const idle = n.vt.osc.completion_seq;
    const opts: WaitOptions = .{ .command_done = true };
    n.vt.feed("\x1b]133;C\x07");
    const running = n.vt.osc.completion_seq;
    try std.testing.expectEqual(idle, running);
    try std.testing.expect((try checkConditionsLocked(n, a, opts, 0, idle)) == null);
    n.vt.feed("\x1b]133;D;0\x07\x1b]133;C\x07");
    var done = (try checkConditionsLocked(n, a, opts, 0, running)) orelse return error.MissedCompletion;
    defer done.deinit(a);
    try std.testing.expect(done.matched);
    try std.testing.expect((try checkConditionsLocked(n, a, opts, 0, n.vt.osc.completion_seq)) == null);
}

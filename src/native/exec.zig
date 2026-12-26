//! Shell execution and bounded incremental PTY marker recognition.
const std = @import("std");
const session = @import("session.zig");
const wait = @import("wait.zig");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const sys = @import("../sys.zig");
const NativeSession = session.NativeSession;
const ExecResult = wait.ExecResult;

/// Maximum command output retained independently of the scrollback ring.
pub const exec_capture_max_bytes: usize = 2 * 1024 * 1024;
var exec_nonce_counter: std.atomic.Value(u64) = .init(1);

/// Run `command` inside a live shell pane using split-printf sentinel framing so
/// PTY input echo never triggers false matches, then collect exit code and output.
pub fn execInPane(
    self: *NativeSession,
    allocator: Allocator,
    command: []const u8,
    timeout_ms: u64,
    capture_output: bool,
    stop_flag: ?*const std.atomic.Value(bool),
) !ExecResult {
    return execWithPeer(self, allocator, command, timeout_ms, capture_output, stop_flag, null);
}

/// Server variant that also checks peer hangup during a quiet wait.
pub fn execWithPeer(
    self: *NativeSession,
    allocator: Allocator,
    command: []const u8,
    timeout_ms: u64,
    capture_output: bool,
    stop_flag: ?*const std.atomic.Value(bool),
    peer_fd: ?sys.fd_t,
) !ExecResult {
    const trimmed = std.mem.trimEnd(u8, command, "\r\n");
    if (trimmed.len == 0) return error.InvalidParams;
    if (!self.isRunning()) return error.SessionTerminated;

    const started_ms = session.monotonicMs(self);
    const nonce = exec_nonce_counter.fetchAdd(1, .monotonic) ^
        @as(u64, @truncate(@as(u96, @bitCast(std.Io.Clock.real.now(self.io).nanoseconds))));
    var start_tok: [32]u8 = undefined;
    var end_tok: [32]u8 = undefined;
    const s_part = try std.fmt.bufPrint(&start_tok, "S_{x:0>16}", .{nonce});
    const e_part = try std.fmt.bufPrint(&end_tok, "E_{x:0>16}", .{nonce});

    var start_marker_buf: [48]u8 = undefined;
    var end_prefix_buf: [48]u8 = undefined;
    const start_marker = try std.fmt.bufPrint(&start_marker_buf, "__ZMUX_{s}__", .{s_part});
    const end_prefix = try std.fmt.bufPrint(&end_prefix_buf, "__ZMUX_{s}:", .{e_part});
    assert(start_marker.len > 0 and end_prefix.len > 0);

    var quoted: std.Io.Writer.Allocating = .init(allocator);
    defer quoted.deinit();
    var parts = std.mem.splitScalar(u8, trimmed, '\'');
    try quoted.writer.writeAll(parts.next().?);
    while (parts.next()) |part| {
        try quoted.writer.writeAll("'\\''");
        try quoted.writer.writeAll(part);
    }
    const wrapped = try std.fmt.allocPrint(
        allocator,
        "printf '__ZMUX_%s__\\n' '{s}'; eval '{s}'; __zmux_ec=$?; printf '\\n__ZMUX_%s:%d__\\n' '{s}' \"$__zmux_ec\"",
        .{ s_part, quoted.written(), e_part },
    );
    defer allocator.free(wrapped);
    var watch: ExecWatch = .{ .start = start_marker, .end = end_prefix, .capture = capture_output };
    self.mutex.lockUncancelable(self.io);
    watch.next = self.exec_watch;
    self.exec_watch = &watch;
    self.mutex.unlock(self.io);
    defer watch.remove(self);
    try self.send(wrapped, true);
    var waited = try wait.waitCondition(self, allocator, .{
        .execution = &watch,
        .exit = true,
        .timeout_ms = timeout_ms,
        .stop_flag = stop_flag,
        .peer_fd = peer_fd,
    });
    defer waited.deinit(allocator);
    self.mutex.lockUncancelable(self.io);
    defer self.mutex.unlock(self.io);
    if (watch.started and watch.code == null and capture_output) {
        watch.collect(self.allocator, watch.pending[0..watch.len]);
    }
    if (watch.failed) return error.OutOfMemory;
    return .{
        .exit_code = if (watch.code) |code| code else if (waited.exit_code) |c| @intCast(c) else null,
        .signal = if (watch.code == null) waited.signal else null,
        .output = try allocator.dupe(u8, watch.body()),
        .timed_out = waited.reason == .timeout and watch.code == null,
        .duration_ms = @intCast(@max(@as(i64, 0), session.monotonicMs(self) - started_ms)),
    };
}

/// One stack-owned observer per pending command, linked only under the
/// session mutex. Recognition continues even when the capture budget is full.
pub const ExecWatch = struct {
    next: ?*ExecWatch = null,
    start: []const u8,
    end: []const u8,
    capture: bool,
    started: bool = false,
    failed: bool = false,
    code: ?i32 = null,
    pending: [64]u8 = undefined,
    len: usize = 0,
    output: std.ArrayList(u8) = .empty,

    fn remove(self: *ExecWatch, native: *NativeSession) void {
        native.mutex.lockUncancelable(native.io);
        defer native.mutex.unlock(native.io);
        var link = &native.exec_watch;
        while (link.*) |item| {
            if (item == self) break;
            link = &item.next;
        }
        assert(link.* == self);
        link.* = self.next;
        self.output.deinit(native.allocator);
    }

    /// Consume PTY bytes before another read can evict a partial sentinel.
    pub fn feed(self: *ExecWatch, allocator: Allocator, data: []const u8) void {
        if (self.code != null or self.failed) return;
        var remaining = data;
        while (remaining.len > 0) {
            if (self.len == 0) {
                const marker = if (self.started) self.end else self.start;
                const count = std.mem.indexOfScalar(u8, remaining, marker[0]) orelse remaining.len;
                if (self.started and self.capture) self.collect(allocator, remaining[0..count]);
                if (self.failed or count == remaining.len) return;
                remaining = remaining[count..];
            }
            assert(self.len < self.pending.len);
            self.pending[self.len] = remaining[0];
            remaining = remaining[1..];
            self.len += 1;
            while (self.len > 0) {
                const prefix = if (self.started) self.end else self.start;
                const pending = self.pending[0..self.len];
                if (std.mem.startsWith(u8, prefix, pending)) {
                    if (!self.started and pending.len == prefix.len) {
                        self.started = true;
                        self.len = 0;
                    }
                    break;
                }
                if (self.started and std.mem.startsWith(u8, pending, prefix)) {
                    const rest = pending[prefix.len..];
                    var digits: usize = 0;
                    while (digits < rest.len and std.ascii.isDigit(rest[digits])) digits += 1;
                    if (digits > 0 and digits <= 10 and std.mem.startsWith(u8, "__", rest[digits..])) {
                        if (rest.len < digits + 2) break;
                        self.code = std.fmt.parseInt(i32, rest[0..digits], 10) catch null;
                        if (self.code != null) return;
                    }
                }
                if (self.started and self.capture) self.collect(allocator, pending[0..1]);
                if (self.failed) return;
                self.len -= 1;
                std.mem.copyForwards(u8, pending[0..self.len], pending[1..]);
            }
        }
    }

    fn collect(self: *ExecWatch, allocator: Allocator, bytes: []const u8) void {
        const room = exec_capture_max_bytes + 4 - self.output.items.len;
        if (room == 0 or bytes.len == 0) return;
        self.output.appendSlice(allocator, bytes[0..@min(room, bytes.len)]) catch {
            self.failed = true;
        };
    }

    fn body(self: *const ExecWatch) []const u8 {
        var bytes: []const u8 = self.output.items;
        if (std.mem.startsWith(u8, bytes, "\r")) bytes = bytes[1..];
        if (std.mem.startsWith(u8, bytes, "\n")) bytes = bytes[1..];
        if (self.code != null and self.output.items.len < exec_capture_max_bytes + 4) {
            if (std.mem.endsWith(u8, bytes, "\n")) bytes = bytes[0 .. bytes.len - 1];
            if (std.mem.endsWith(u8, bytes, "\r")) bytes = bytes[0 .. bytes.len - 1];
        }
        return bytes[0..@min(bytes.len, exec_capture_max_bytes)];
    }
};

test "execInPane collects command exit code and stdout without input-echo false matches" {
    const harness = @import("harness.zig");
    if (!harness.supported_os) return error.SkipZigTest;
    const allocator = std.testing.allocator;

    const native = try NativeSession.create(allocator, std.testing.io, .{
        .id = "exec-live-test",
        .shell = "/bin/sh",
        .env = &.{ "HOME=/nonexistent", "PS1=$ " },
    });
    defer native.destroy();

    var r0 = try native.execInPane(allocator, "printf 'HELLO_EXEC'", 5_000, true, null);
    defer r0.deinit(allocator);
    try std.testing.expect(!r0.timed_out);
    try std.testing.expectEqual(@as(?i32, 0), r0.exit_code);
    try std.testing.expectEqualStrings("HELLO_EXEC", r0.output);

    var r7 = try native.execInPane(allocator, "(exit 7)", 5_000, false, null);
    defer r7.deinit(allocator);
    try std.testing.expect(!r7.timed_out);
    try std.testing.expectEqual(@as(?i32, 7), r7.exit_code);
    try std.testing.expectEqual(@as(usize, 0), r7.output.len);
}

test "execInPane returns promptly after large output and still reports real timeouts" {
    const harness = @import("harness.zig");
    if (!harness.supported_os) return error.SkipZigTest;
    const allocator = std.testing.allocator;

    const native = try NativeSession.create(allocator, std.testing.io, .{
        .id = "exec-large-test",
        .shell = "/bin/sh",
        .env = &.{ "HOME=/nonexistent", "PS1=$ ", "PATH=/usr/bin:/bin" },
    });
    defer native.destroy();

    const timeout_ms: u64 = 20_000;
    const fill = "head -c 300000 /dev/zero | tr '\\0' _";
    var done = try native.execInPane(allocator, fill ++ "; (exit 7)", timeout_ms, true, null);
    defer done.deinit(allocator);
    try std.testing.expect(!done.timed_out);
    try std.testing.expect(done.duration_ms < timeout_ms);
    try std.testing.expectEqual(@as(?i32, 7), done.exit_code);
    try std.testing.expectEqual(@as(usize, 300_000), done.output.len);

    var late = try native.execInPane(allocator, fill ++ "; sleep 30", 1_000, false, null);
    defer late.deinit(allocator);
    try std.testing.expect(late.timed_out);
    try std.testing.expect(late.duration_ms >= 1_000);
    try std.testing.expectEqual(@as(?i32, null), late.exit_code);
}

test "one-byte sentinel fragments survive unrelated later output" {
    const a = std.testing.allocator;
    var watch: ExecWatch = .{ .start = "__S__", .end = "__E:", .capture = true };
    defer watch.output.deinit(a);
    for ("echo__S__\r\nok\r\n__E:17__more") |b| watch.feed(a, &.{b});
    try std.testing.expectEqual(@as(?i32, 17), watch.code);
    try std.testing.expectEqualStrings("ok", watch.body());
}

test "exec survives shell separators and quotes on tiny history and retains cwd" {
    if (!@import("harness.zig").supported_os) return error.SkipZigTest;
    const a = std.testing.allocator;
    const n = try NativeSession.create(a, std.testing.io, .{
        .id = "tiny",
        .shell = "/bin/sh",
        .scrollback_bytes = 8,
    });
    defer n.destroy();
    const commands = [_][]const u8{
        "printf 'ok';",
        "printf ok # note",
        "cd /\nprintf 'ok'",
        "printf ok; (exit 7)",
    };
    for (commands, 0..) |cmd, i| {
        var result = try n.execInPane(a, cmd, 5000, true, null);
        defer result.deinit(a);
        try std.testing.expect(!result.timed_out);
        try std.testing.expectEqual(@as(?i32, if (i == 3) 7 else 0), result.exit_code);
        try std.testing.expectEqualStrings("ok", result.output);
    }
    var pwd = try n.execInPane(a, "printf %s \"$PWD\"", 5000, true, null);
    defer pwd.deinit(a);
    try std.testing.expectEqualStrings("/", pwd.output);
    var quiet = try n.execInPane(a, "true", 5000, false, null);
    defer quiet.deinit(a);
    try std.testing.expectEqual(@as(?i32, 0), quiet.exit_code);
}

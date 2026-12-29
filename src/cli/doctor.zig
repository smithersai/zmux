//! Actionable diagnostics for `zmux doctor`: inspects socket path length,
//! parent directory ownership/mode, sibling `zmuxd` binary discovery, and live
//! daemon `daemon.ping` telemetry without mutating or spawning a daemon.

const std = @import("std");
const posix = std.posix;
const assert = std.debug.assert;
const connect_terminal = @import("../connect/terminal.zig");
const connect_wire = @import("../connect/wire.zig");
const protocol = @import("../protocol.zig");
const socket_path_mod = @import("../socket_path.zig");
const sys = @import("../sys.zig");
const help = @import("help.zig");
const rpc = @import("rpc.zig");

const test_io = std.testing.io;

/// Stable doctor outcomes. Only a validated ping makes the daemon reachable.
pub const DaemonProbe = enum {
    invalid_path,
    absent,
    timeout,
    unverified,
    connect_error,
    io_error,
    rejected,
    rpc_error,
    malformed,
    ok,
};

/// Complete diagnostic snapshot gathered by `zmux doctor`.
pub const DoctorReport = struct {
    cli_version: []const u8 = protocol.version,
    socket_path: []u8,
    socket_len: usize,
    socket_max_len: usize = sys.max_unix_path_len,
    socket_path_ok: bool,
    parent_dir: []u8,
    parent_exists: bool = false,
    parent_mode: ?u32 = null,
    parent_owned_by_self: bool = false,
    parent_secure: bool = false,
    daemon_bin: ?[]u8 = null,
    daemon_bin_found: bool = false,
    daemon_reachable: bool = false,
    daemon_probe: DaemonProbe = .invalid_path,
    daemon_version: ?[]u8 = null,
    version_matches: bool = false,
    daemon_pid: ?u64 = null,
    sessions: u64 = 0,
    panes: u64 = 0,
    live_panes: u64 = 0,
    connections: u64 = 0,
    dropped_events: u64 = 0,
    rejected_connections: u64 = 0,

    /// Free all owned slices inside the report.
    pub fn deinit(self: *DoctorReport, allocator: std.mem.Allocator) void {
        allocator.free(self.socket_path);
        allocator.free(self.parent_dir);
        if (self.daemon_bin) |b| allocator.free(b);
        if (self.daemon_version) |v| allocator.free(v);
    }
};

/// Run `zmux doctor` and write either the human checklist or `--json` object to `out_fd`.
pub fn run(
    allocator: std.mem.Allocator,
    io: std.Io,
    explicit_socket: ?[]const u8,
    json: bool,
    out_fd: posix.fd_t,
) !void {
    assert(out_fd >= 0);
    var report = try inspect(allocator, io, explicit_socket);
    defer report.deinit(allocator);

    const output = if (json) try formatJson(allocator, &report) else try formatHuman(allocator, &report);
    defer allocator.free(output);
    try connect_terminal.writeAllFd(out_fd, output);
}

/// Inspect local zmux environment and optional live daemon without spawning anything.
pub fn inspect(allocator: std.mem.Allocator, io: std.Io, explicit_socket: ?[]const u8) !DoctorReport {
    const path = try socket_path_mod.resolveUnvalidated(allocator, explicit_socket, socket_path_mod.processEnv);
    const parent_slice = std.fs.path.dirname(path) orelse "/";
    const parent_dir = allocator.dupe(u8, parent_slice) catch |err| {
        allocator.free(path);
        return err;
    };

    const path_ok = if (socket_path_mod.validate(path)) |_| true else |_| false;
    var report: DoctorReport = .{
        .socket_path = path,
        .socket_len = path.len,
        .socket_path_ok = path_ok,
        .parent_dir = parent_dir,
    };
    errdefer report.deinit(allocator);

    inspectParentDir(&report);
    try inspectDaemonBinary(allocator, io, &report);
    if (report.socket_path_ok) try inspectLiveDaemon(allocator, io, &report);
    assert(report.socket_len == report.socket_path.len);
    return report;
}

fn inspectParentDir(report: *DoctorReport) void {
    const is_managed = socket_path_mod.isDefaultManaged(report.socket_path, socket_path_mod.processEnv);
    const st = sys.statAt(sys.cwd_fd, report.parent_dir, !is_managed) catch return;
    if (!st.isDir()) return;
    const perms = st.permissions();
    const self_owned = st.uid == sys.geteuid();
    report.parent_exists = true;
    report.parent_mode = perms;
    report.parent_owned_by_self = self_owned;
    if (is_managed) {
        report.parent_secure = self_owned and (perms & 0o077 == 0);
    } else {
        const trusted_sticky = (st.uid == 0 or self_owned) and (st.mode & 0o1000 != 0);
        report.parent_secure = trusted_sticky or (self_owned and (perms & 0o022 == 0));
    }
}

fn inspectDaemonBinary(allocator: std.mem.Allocator, io: std.Io, report: *DoctorReport) !void {
    const self_path = std.process.executablePathAlloc(io, allocator) catch return;
    defer allocator.free(self_path);
    const self_dir = std.fs.path.dirname(self_path) orelse ".";
    if (try rpc.findDaemonBinary(allocator, io, self_dir)) |bin_path| {
        report.daemon_bin = bin_path;
        report.daemon_bin_found = true;
    }
}

fn inspectLiveDaemon(allocator: std.mem.Allocator, io: std.Io, report: *DoctorReport) !void {
    const fd = rpc.connectVerified(null, report.socket_path, sys.monotonicMs() + 500) catch |err| {
        report.daemon_probe = switch (err) {
            error.ConnectionRefused, error.FileNotFound => .absent,
            error.Timeout, error.ConnectionTimedOut => .timeout,
            error.UnverifiedPeer => .unverified,
            else => .connect_error,
        };
        return;
    };
    var client = rpc.RpcClient.initFromFd(allocator, io, fd);
    defer client.deinit();
    try inspectPing(&client, report, 1_000);
}

fn inspectPing(client: *rpc.RpcClient, report: *DoctorReport, timeout_ms: i64) !void {
    report.daemon_probe = probePing(client, report, timeout_ms) catch |err| switch (err) {
        error.OutOfMemory => return err,
        error.ReadTimeout, error.WriteTimeout => .timeout,
        error.MessageTooLarge => .malformed,
        else => .io_error,
    };
    report.daemon_reachable = report.daemon_probe == .ok;
}

// A fresh connection has one outstanding request. Unlike the general RPC
// client, diagnose malformed frames immediately instead of waiting past them.
fn probePing(client: *rpc.RpcClient, report: *DoctorReport, timeout_ms: i64) !DaemonProbe {
    assert(client.next_id == 1);
    const alloc = client.allocator;
    const frame = try connect_wire.buildFrame(alloc, 1, "daemon.ping", .{});
    defer alloc.free(frame);
    const deadline = rpc.Deadline.fromNow(client.io, timeout_ms);
    try rpc.sendRequest(client.fd, frame, deadline);
    // A lifecycle event may precede the ping. Match the daemon's serialized
    // event limit, then apply the smaller budget only to the reply itself.
    const max_event_bytes = 1024 * 1024;
    const max_ping_bytes = 4096;
    while (deadline.remainingMs() > 0) {
        const line = try client.reader.readLineAllocMaybeTimeout(
            alloc,
            client.io,
            client.fd,
            max_event_bytes,
            deadline.timeout(),
        ) orelse return .io_error;
        defer alloc.free(line);
        if (!std.mem.endsWith(u8, line, "\n")) return .malformed;
        const parsed = std.json.parseFromSlice(std.json.Value, alloc, line, .{}) catch |err| switch (err) {
            error.OutOfMemory => return err,
            else => return .malformed,
        };
        defer parsed.deinit();
        const msg = parsed.value;
        if (!connect_wire.jsonAnyStringEquals(msg, &.{"jsonrpc"}, "2.0")) return .malformed;
        const id = msg.object.get("id") orelse {
            if (msg.object.contains("result") or msg.object.contains("error")) return .malformed;
            if (connect_wire.jsonObjectString(msg, "method") != null) continue;
            return .malformed;
        };
        if (line.len > max_ping_bytes or msg.object.contains("method")) return .malformed;
        if (id != .null and (id != .integer or id.integer != 1)) return .malformed;
        if (msg.object.get("error")) |err| {
            if (msg.object.contains("result")) return .malformed;
            const code = connect_wire.jsonField(err, "code");
            if (code != .integer or connect_wire.jsonObjectString(err, "message") == null) return .malformed;
            const data = connect_wire.jsonField(err, "data");
            // Admission failures precede request dispatch and carry a null ID.
            if (id == .null and code.integer == protocol.ErrorCode.session_error and
                connect_wire.jsonAnyStringEquals(data, &.{"kind"}, "limit")) return .rejected;
            return .rpc_error;
        }
        if (id == .null) return .malformed;
        return recordPing(alloc, report, connect_wire.jsonField(msg, "result"));
    }
    return .timeout;
}

fn recordPing(alloc: std.mem.Allocator, report: *DoctorReport, res: std.json.Value) !DaemonProbe {
    const ver = connect_wire.requiredString(res, "version") catch return .malformed;
    if (ver.len > 64) return .malformed;
    const version = std.SemanticVersion.parse(ver) catch return .malformed;
    _ = connect_wire.requiredString(res, "socketPath") catch return .malformed;
    const pid = connect_wire.jsonUnsigned(res, "pid") orelse return .malformed;
    if (pid == 0 or pid > std.math.maxInt(i32)) return .malformed;
    const sessions = connect_wire.jsonUnsigned(res, "sessions") orelse return .malformed;
    const panes = connect_wire.jsonUnsigned(res, "panes") orelse return .malformed;
    // The four additional counters first appeared in v0.5.0.
    const legacy = version.major == 0 and version.minor < 5;
    const fields = [_][]const u8{ "livePanes", "connections", "droppedEvents", "rejectedConnections" };
    var counts: [fields.len]u64 = undefined;
    for (fields, &counts) |key, *count| {
        count.* = connect_wire.jsonUnsigned(res, key) orelse
            if (legacy and !res.object.contains(key)) 0 else return .malformed;
    }

    report.daemon_version = try alloc.dupe(u8, ver);
    report.version_matches = std.mem.eql(u8, ver, protocol.version);
    report.daemon_pid = pid;
    report.sessions = sessions;
    report.panes = panes;
    report.live_panes = counts[0];
    report.connections = counts[1];
    report.dropped_events = counts[2];
    report.rejected_connections = counts[3];
    return .ok;
}

/// Format a `DoctorReport` as a concise human-readable diagnostic checklist.
pub fn formatHuman(allocator: std.mem.Allocator, report: *const DoctorReport) ![]u8 {
    assert(report.cli_version.len > 0);
    var out: std.Io.Writer.Allocating = .init(allocator);
    errdefer out.deinit();
    const w = &out.writer;

    try w.print("[ok]   cli version: {s}\n", .{report.cli_version});
    const path_tag = if (report.socket_path_ok) "[ok]  " else "[fail]";
    try w.print(
        "{s} socket path: {f} ({d}/{d} bytes)\n",
        .{ path_tag, help.escaped(report.socket_path), report.socket_len, report.socket_max_len },
    );

    if (report.parent_exists) {
        const dir_tag = if (report.parent_secure) "[ok]  " else "[warn]";
        try w.print(
            "{s} parent dir: {f} (mode 0{o}, owned={})\n",
            .{ dir_tag, help.escaped(report.parent_dir), report.parent_mode orelse 0, report.parent_owned_by_self },
        );
    } else {
        try w.print("[info] parent dir: {f} (not created yet)\n", .{help.escaped(report.parent_dir)});
    }

    if (report.daemon_bin) |bin| {
        try w.print("[ok]   zmuxd binary: {f}\n", .{help.escaped(bin)});
    } else {
        try w.writeAll("[warn] zmuxd binary: not found next to zmux or on PATH\n");
    }

    if (report.daemon_reachable) {
        const ver_tag = if (report.version_matches) "[ok]  " else "[warn]";
        try w.print(
            "{s} daemon live: pid={d} version={s} sessions={d} panes={d} livePanes={d} connections={d} " ++
                "dropped={d} rejected={d}\n",
            .{
                ver_tag,
                report.daemon_pid orelse 0,
                report.daemon_version orelse "unknown",
                report.sessions,
                report.panes,
                report.live_panes,
                report.connections,
                report.dropped_events,
                report.rejected_connections,
            },
        );
    } else {
        try w.writeAll(switch (report.daemon_probe) {
            .absent => "[info] daemon live: no listener at socket\n",
            .invalid_path => "[fail] daemon probe skipped: invalid socket path\n",
            .timeout => "[warn] daemon probe timed out connecting or waiting for ping\n",
            .unverified => "[fail] cannot verify daemon peer or socket directory\n",
            .connect_error => "[fail] cannot connect to daemon socket\n",
            .io_error => "[warn] daemon connection failed during ping\n",
            .rejected => "[warn] daemon connection limit reached, close idle clients and retry\n",
            .rpc_error => "[warn] daemon returned an RPC error for ping\n",
            .malformed => "[warn] malformed daemon ping reply\n",
            .ok => return error.InvalidReport,
        });
    }
    return out.toOwnedSlice();
}

/// Format a `DoctorReport` as a compact JSON object followed by a newline.
pub fn formatJson(allocator: std.mem.Allocator, report: *const DoctorReport) ![]u8 {
    assert(report.socket_max_len > 0);
    return std.fmt.allocPrint(allocator, "{f}\n", .{std.json.fmt(.{
        .cliVersion = report.cli_version,
        .socketPath = report.socket_path,
        .socketPathLen = report.socket_len,
        .socketPathMaxLen = report.socket_max_len,
        .socketPathOk = report.socket_path_ok,
        .parentDir = report.parent_dir,
        .parentExists = report.parent_exists,
        .parentMode = report.parent_mode,
        .parentOwnedBySelf = report.parent_owned_by_self,
        .parentSecure = report.parent_secure,
        .daemonBinary = report.daemon_bin,
        .daemonBinaryFound = report.daemon_bin_found,
        .daemonReachable = report.daemon_reachable,
        .daemonProbe = @tagName(report.daemon_probe),
        .daemonVersion = report.daemon_version,
        .versionMatches = report.version_matches,
        .daemonPid = report.daemon_pid,
        .sessions = report.sessions,
        .panes = report.panes,
        .livePanes = report.live_panes,
        .connections = report.connections,
        .droppedEvents = report.dropped_events,
        .rejectedConnections = report.rejected_connections,
    }, .{})});
}

test "doctor inspect and formatters produce valid JSON and readable checklist" {
    const alloc = std.testing.allocator;
    const dir = try @import("../sys/fs.zig").TestDir.create("doctor");
    defer dir.remove(&.{});
    var buf: [128]u8 = undefined;
    const path = dir.join(&buf, "missing.sock");
    var report = try inspect(alloc, test_io, path);
    defer report.deinit(alloc);

    try std.testing.expect(report.socket_path_ok);
    try std.testing.expect(report.parent_exists);
    try std.testing.expect(!report.daemon_reachable);
    try std.testing.expectError(error.FileNotFound, sys.statAt(sys.cwd_fd, path, false));

    const human = try formatHuman(alloc, &report);
    defer alloc.free(human);
    try std.testing.expect(std.mem.indexOf(u8, human, "cli version:") != null);
    try std.testing.expect(std.mem.indexOf(u8, human, "socket path:") != null);

    const json = try formatJson(alloc, &report);
    defer alloc.free(json);
    var parsed = try std.json.parseFromSlice(std.json.Value, alloc, json, .{});
    defer parsed.deinit();
    try std.testing.expectEqualStrings(protocol.version, parsed.value.object.get("cliVersion").?.string);
    try std.testing.expectEqual(false, parsed.value.object.get("daemonReachable").?.bool);
    try std.testing.expectEqualStrings("absent", parsed.value.object.get("daemonProbe").?.string);
}

test "doctor skips invalid socket paths" {
    const alloc = std.testing.allocator;
    const long_path: [sys.max_unix_path_len]u8 = @splat('x');
    var report = try inspect(alloc, test_io, "/" ++ long_path);
    defer report.deinit(alloc);
    try std.testing.expect(!report.socket_path_ok);
    try std.testing.expectEqual(DaemonProbe.invalid_path, report.daemon_probe);
}

fn expectProbe(reply: []const u8, expected: DaemonProbe, human_hint: []const u8) !void {
    const alloc = std.testing.allocator;
    const pair = try sys.socketPair();
    var client = rpc.RpcClient.initFromFd(alloc, test_io, pair[0]);
    defer client.deinit();
    var closed = false;
    defer if (!closed) sys.close(pair[1]);
    try sys.setNonBlocking(client.fd);
    try sys.sendAll(pair[1], reply);
    const truncated = reply.len != 0 and !std.mem.endsWith(u8, reply, "\n");
    if (expected == .rejected or expected == .io_error or truncated) {
        sys.close(pair[1]);
        closed = true;
    }
    var path = "/tmp/sock".*;
    var report: DoctorReport = .{
        .socket_path = &path,
        .socket_len = path.len,
        .socket_path_ok = true,
        .parent_dir = path[0..4],
    };
    defer if (report.daemon_version) |ver| alloc.free(ver);
    try inspectPing(&client, &report, if (expected == .timeout) 20 else 1000);
    try std.testing.expectEqual(expected, report.daemon_probe);

    const human = try formatHuman(alloc, &report);
    defer alloc.free(human);
    const json = try formatJson(alloc, &report);
    defer alloc.free(json);
    try std.testing.expect(std.mem.indexOf(u8, human, human_hint) != null);
    for ([_][]const u8{ human, json }) |output| {
        try std.testing.expect(std.mem.indexOf(u8, output, "PRIVATE") == null);
        try std.testing.expect(std.mem.indexOf(u8, output, "no listener") == null);
    }
    const parsed = try std.json.parseFromSlice(std.json.Value, alloc, json, .{});
    defer parsed.deinit();
    const obj = parsed.value.object;
    try std.testing.expectEqualStrings(@tagName(expected), obj.get("daemonProbe").?.string);
    try std.testing.expectEqual(expected == .ok, obj.get("daemonReachable").?.bool);
    const counters = [_][]const u8{
        "sessions",
        "panes",
        "livePanes",
        "connections",
        "droppedEvents",
        "rejectedConnections",
    };
    var counts: [counters.len]i64 = @splat(0);
    if (expected != .ok) {
        try std.testing.expect(obj.get("daemonVersion").? == .null);
        try std.testing.expect(obj.get("daemonPid").? == .null);
    } else {
        const current = std.mem.eql(u8, protocol.version, report.daemon_version.?);
        try std.testing.expectEqualStrings(report.daemon_version.?, obj.get("daemonVersion").?.string);
        try std.testing.expectEqual(current, obj.get("versionMatches").?.bool);
        try std.testing.expectEqual(42, obj.get("daemonPid").?.integer);
        counts = if (current) .{ 2, 3, 2, 5, 6, 7 } else .{ 2, 3, 0, 0, 0, 0 };
    }
    for (counters, counts) |key, count| try std.testing.expectEqual(count, obj.get(key).?.integer);
}

test "doctor distinguishes a queued connection limit rejection from other failures" {
    const limit = ",\"error\":{\"code\":-32000,\"message\":\"LimitExceeded\"," ++
        "\"data\":{\"kind\":\"limit\",\"detail\":\"PRIVATE\"}}}\n";
    try expectProbe("{\"jsonrpc\":\"2.0\",\"id\":null" ++ limit, .rejected, "connection limit");
    try expectProbe("{\"jsonrpc\":\"2.0\",\"id\":1" ++ limit, .rpc_error, "RPC error");
    try expectProbe(
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603,\"message\":\"PRIVATE\"}}\n",
        .rpc_error,
        "RPC error",
    );
    try expectProbe("", .timeout, "timed out");
    try expectProbe("", .io_error, "connection failed");
}

test "doctor enforces the ping frame limit including the terminating newline" {
    const reply = "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603,\"message\":\"PRIVATE\"}}";
    const padding: [4096 - reply.len - 1]u8 = @splat(' ');
    try expectProbe(reply ++ padding ++ "\n", .rpc_error, "RPC error");
    try expectProbe(reply ++ padding ++ " \n", .malformed, "malformed");
    try expectProbe(reply, .malformed, "malformed");
}

test "doctor diagnoses malformed frames without exposing reply content or partial counters" {
    for ([_][]const u8{
        "PRIVATE\n",
        "{\"jsonrpc\":\"2.0\",\"method\":\"pane_output\",\"result\":null}\n",
        "{\"jsonrpc\":\"2.0\",\"method\":\"pane_output\",\"error\":{\"code\":-32603,\"message\":\"PRIVATE\"}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":null}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32000}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"version\":\"0.4.0\",\"pid\":42," ++
            "\"socketPath\":\"/PRIVATE\",\"sessions\":2,\"panes\":3,\"connections\":-1}}\n",
    }) |reply| try expectProbe(reply, .malformed, "malformed");
}

test "doctor validates ping counters and tolerates v0.4.0 without newer telemetry" {
    const base = "\",\"pid\":42,\"socketPath\":\"/PRIVATE\",\"sessions\":2,\"panes\":3";
    const start = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"version\":\"";
    const modern = start ++ protocol.version ++ base ++
        ",\"livePanes\":2,\"connections\":5,\"droppedEvents\":6,\"rejectedConnections\":7}}\n";
    try expectProbe(
        "{\"jsonrpc\":\"2.0\",\"method\":\"pane_output\",\"params\":{\"data\":\"PRIVATE\"}}\n" ++ modern,
        .ok,
        "[ok]   daemon live: pid=42 version=" ++ protocol.version ++
            " sessions=2 panes=3 livePanes=2 connections=5 dropped=6 rejected=7",
    );
    const cwd: [4096]u8 = @splat('x');
    try expectProbe(
        "{\"jsonrpc\":\"2.0\",\"method\":\"pane_cwd_changed\",\"params\":{\"cwd\":\"" ++ cwd ++ "\"}}\n" ++ modern,
        .ok,
        "[ok]   daemon live: pid=42",
    );
    try expectProbe(start ++ "0.4.0" ++ base ++ "}}\n", .ok, "[warn] daemon live: pid=42 version=0.4.0");
    try expectProbe(start ++ "0.4.0\\u001bPRIVATE" ++ base ++ "}}\n", .malformed, "malformed");
    try expectProbe(start ++ protocol.version ++ base ++ "}}\n", .malformed, "malformed");
    try expectProbe(
        start ++ protocol.version ++ base ++
            ",\"livePanes\":2,\"connections\":5,\"droppedEvents\":6,\"rejectedConnections\":null}}\n",
        .malformed,
        "malformed",
    );
}

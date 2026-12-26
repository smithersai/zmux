//! Interactive terminal attach for `zmux`: auto-spawns `zmuxd` by default,
//! supports `--readonly`, `--replay raw|vt`, `--detach-key`, `--no-create`,
//! `--command`, offset resumption for `zmux ssh`, and raw-mode restoration.

const std = @import("std");
const posix = std.posix;
const assert = std.debug.assert;
const connect_events = @import("../connect/events.zig");
const connect_terminal = @import("../connect/terminal.zig");
const connect_wire = @import("../connect/wire.zig");
const protocol = @import("../protocol.zig");
const sys = @import("../sys.zig");
const args_mod = @import("args.zig");
const help = @import("help.zig");
const rpc = @import("rpc.zig");

const test_io = std.testing.io;

/// Configuration for one interactive attach session (local or SSH-tunneled).
pub const AttachOptions = struct {
    target: []const u8,
    socket_path: ?[]const u8 = null,
    spawn_daemon: bool = true,
    auto_create: bool = true,
    remote: bool = false,
    command: ?[]const u8 = null,
    detach_key: ?u8 = args_mod.default_detach_key,
    read_only: bool = false,
    replay: args_mod.ReplayMode = .raw,
    resume_from_offset: ?u64 = null,
    resume_generation: ?u64 = null,
    report_outcome: bool = true,
};

/// Result of one attach session, including latest stream coordinates for resume.
pub const AttachResult = struct {
    outcome: connect_events.RunOutcome,
    pane_id: ?[]u8 = null,
    last_generation: ?u64 = null,
    last_offset: ?u64 = null,

    /// Free the owned `pane_id`, if any.
    pub fn deinit(self: *AttachResult, allocator: std.mem.Allocator) void {
        if (self.pane_id) |p| allocator.free(p);
        self.pane_id = null;
    }
};

/// Run `zmux [attach] <name>` from parsed CLI arguments.
pub fn run(allocator: std.mem.Allocator, io: std.Io, parsed: args_mod.ParsedArgs) !void {
    const target = parsed.target orelse return help.fail(io, "session name is required", .{});
    assert(target.len > 0);
    var res = try attachSession(allocator, io, .{
        .target = target,
        .socket_path = parsed.socket_path,
        .spawn_daemon = parsed.spawn_daemon,
        .auto_create = parsed.auto_create,
        .command = parsed.cmd_text,
        .detach_key = parsed.detach_key,
        .read_only = parsed.read_only,
        .replay = parsed.replay,
        .report_outcome = true,
    });
    defer res.deinit(allocator);
}

/// Connect to the daemon and attach interactively, returning stream cursor state.
pub fn attachSession(allocator: std.mem.Allocator, io: std.Io, opts: AttachOptions) !AttachResult {
    assert(opts.target.len > 0);
    var client = try rpc.RpcClient.connect(allocator, io, opts.socket_path, opts.spawn_daemon);
    defer client.deinit();

    try warnVersionMismatch(&client);
    const stdin_fd: posix.fd_t = 0;
    const stdout_fd: posix.fd_t = 1;
    const is_tty = sys.isatty(stdin_fd);
    const size = connect_terminal.currentTerminalSize(stdout_fd, stdin_fd) orelse
        connect_terminal.TerminalSize{ .rows = 24, .cols = 80 };
    assert(size.rows > 0 and size.cols > 0);

    var attached = try attachOrCreate(&client, opts, size);
    defer attached.deinit(allocator);

    const setup = connect_terminal.enterTerminalGuarded(stdin_fd, stdout_fd, is_tty);
    defer connect_terminal.leaveTerminal();
    try setup;

    try connect_terminal.replayScrollback(allocator, attached.result(), stdout_fd);
    if (!opts.read_only and attachExited(attached)) {
        try respawnIfExited(&client, &attached, opts, size, stdout_fd);
        if (attachExited(attached)) {
            connect_terminal.leaveTerminal();
            if (opts.report_outcome) try help.stderrWrite(io, "session ended\n");
            return .{ .outcome = .session_ended };
        }
    }

    const pane_id = try connect_wire.requiredString(attached.result(), "paneId");
    const client_id = try connect_wire.requiredString(attached.result(), "clientId");
    var state: connect_events.RunState = .{
        .pane_id = pane_id,
        .client_id = client_id,
        .generation = connect_wire.jsonUnsigned(attached.result(), "generation"),
        .next_offset = connect_wire.jsonUnsigned(attached.result(), "replayEndOffset"),
    };
    defer if (state.switched_pane) |p| allocator.free(p);
    defer state.pending_sends.deinit(allocator);

    const outcome = if (attachExited(attached)) connect_events.RunOutcome.session_ended else try runTrackedLoop(
        allocator,
        &client,
        &state,
        stdin_fd,
        stdout_fd,
        if (is_tty) opts.detach_key else null,
        opts.read_only,
        !is_tty,
    );
    connect_terminal.leaveTerminal();
    if (opts.report_outcome) try reportOutcome(io, outcome);
    return .{
        .outcome = outcome,
        .pane_id = try allocator.dupe(u8, state.pane_id),
        .last_generation = state.generation,
        .last_offset = state.next_offset,
    };
}

fn warnVersionMismatch(client: *rpc.RpcClient) !void {
    const resp = try rpc.ping(client, rpc.connect_timeout_ms);
    defer resp.deinit(client.allocator);
    if (resp.rpcError()) |err| return help.reportRpcError(client.io, err);
    const ver = connect_wire.jsonObjectString(resp.result(), "version") orelse return;
    if (!std.mem.eql(u8, ver, protocol.version)) {
        help.printDiagnostic(
            client.io,
            "warning: daemon protocol {f} differs from client {s}",
            .{ help.escaped(ver), protocol.version },
        );
    }
}

fn attachOrCreate(
    client: *rpc.RpcClient,
    opts: AttachOptions,
    size: connect_terminal.TerminalSize,
) !rpc.Response {
    var cwd_buf: [posix.PATH_MAX]u8 = undefined;
    const cwd = if (opts.remote) null else currentDir(&cwd_buf);
    const create_if_missing = if (opts.auto_create and !opts.read_only) CreateSpec{
        .id = opts.target,
        .rows = size.rows,
        .cols = size.cols,
        .command = opts.command,
        .cwd = cwd,
    } else null;

    const resp = try sendAttachRpc(client, opts, size, create_if_missing);
    if (create_if_missing) |spec| {
        if (resp.rpcError()) |rpc_err| {
            if (rpc_err.isKind("not_found") or std.mem.eql(u8, rpc_err.message, "PaneNotFound")) {
                resp.deinit(client.allocator);
                const created = try client.call("session.create", spec, rpc.default_timeout_ms);
                defer created.deinit(client.allocator);
                if (created.rpcError()) |e| if (!e.isKind("conflict")) return help.reportRpcError(client.io, e);
                const retry = try sendAttachRpc(client, opts, size, null);
                return validateAttach(client, retry);
            }
        }
    }
    return validateAttach(client, resp);
}

const CreateSpec = struct {
    id: []const u8,
    rows: u16,
    cols: u16,
    command: ?[]const u8,
    cwd: ?[]const u8 = null,
};

fn sendAttachRpc(
    client: *rpc.RpcClient,
    opts: AttachOptions,
    size: connect_terminal.TerminalSize,
    create: ?CreateSpec,
) !rpc.Response {
    assert(opts.target.len > 0 and size.rows > 0 and size.cols > 0);
    const replay_str: ?[]const u8 = if (opts.replay == .vt) "vt" else null;
    return client.call("client.attach", .{
        .paneId = opts.target,
        .rows = size.rows,
        .cols = size.cols,
        .createIfMissing = create,
        .readOnly = if (opts.read_only) true else null,
        .resizePolicy = if (opts.read_only) "none" else null,
        .replayMode = replay_str,
        .resumeFromOffset = opts.resume_from_offset,
        .resumeGeneration = opts.resume_generation,
    }, rpc.default_timeout_ms);
}

fn validateAttach(client: *rpc.RpcClient, resp: rpc.Response) !rpc.Response {
    errdefer resp.deinit(client.allocator);
    if (resp.rpcError()) |err| return help.reportRpcError(client.io, err);
    const pid = try connect_wire.requiredString(resp.result(), "paneId");
    const cid = try connect_wire.requiredString(resp.result(), "clientId");
    assert(pid.len > 0 and cid.len > 0);
    return resp;
}

fn respawnIfExited(
    client: *rpc.RpcClient,
    attached: *rpc.Response,
    opts: AttachOptions,
    size: connect_terminal.TerminalSize,
    stdout_fd: posix.fd_t,
) !void {
    const pane_id = try connect_wire.requiredString(attached.result(), "paneId");
    const client_id = try connect_wire.requiredString(attached.result(), "clientId");
    assert(pane_id.len > 0 and client_id.len > 0);
    const resp = try client.call("pane.respawn", .{ .paneId = pane_id, .kill = false }, rpc.default_timeout_ms);
    defer resp.deinit(client.allocator);
    if (resp.rpcError()) |err| if (!err.isKind("conflict")) return help.reportRpcError(client.io, err);
    const det = try client.call("client.detach", .{ .clientId = client_id }, rpc.default_timeout_ms);
    defer det.deinit(client.allocator);
    const next = try validateAttach(client, try sendAttachRpc(client, opts, size, null));
    attached.deinit(client.allocator);
    attached.* = next;
    try connect_terminal.replayScrollback(client.allocator, attached.result(), stdout_fd);
}

fn attachExited(resp: rpc.Response) bool {
    const ex = connect_wire.jsonField(resp.result(), "exited");
    return ex == .bool and ex.bool;
}

fn currentDir(buf: *[posix.PATH_MAX]u8) ?[]const u8 {
    const ptr = std.c.getcwd(buf, buf.len) orelse return null;
    const cwd = std.mem.sliceTo(@as([*:0]u8, @ptrCast(ptr)), 0);
    if (cwd.len == 0 or cwd[0] != '/' or !std.unicode.utf8ValidateSlice(cwd)) return null;
    return cwd;
}

fn reportOutcome(io: std.Io, outcome: connect_events.RunOutcome) !void {
    switch (outcome) {
        .detached => try help.stderrWrite(io, "[detached]\n"),
        .detached_remotely => try help.stderrWrite(io, "[detached remotely]\n"),
        .session_ended => try help.stderrWrite(io, "session ended\n"),
        .connection_lost => return help.diagnostic(io, "daemon connection lost", .{}),
        .exited => {},
    }
}

/// Interactive loop that tracks exact `generation` / `next_offset` and enforces `--readonly`.
pub fn runTrackedLoop(
    allocator: std.mem.Allocator,
    client: *rpc.RpcClient,
    state: *connect_events.RunState,
    stdin_fd: posix.fd_t,
    stdout_fd: posix.fd_t,
    detach_key: ?u8,
    read_only: bool,
    piped: bool,
) !connect_events.RunOutcome {
    return @import("../connect/run_loop.zig").runLoop(stdin_fd, stdout_fd, client.fd, &client.reader, allocator, .{
        .pane_id = state.pane_id,
        .client_id = state.client_id,
        .tracked = state,
        .detach_key = detach_key,
        .read_only = read_only,
        .piped = piped,
        .io = client.io,
    });
}

test "runTrackedLoop updates generation and next_offset and enforces read-only detach" {
    const alloc = std.testing.allocator;
    const pair = try sys.socketPair();
    defer sys.close(pair[1]);
    const in_pipe = try sys.pipe();
    defer sys.close(in_pipe[0]);
    defer sys.close(in_pipe[1]);
    const out_pipe = try sys.pipe();
    defer sys.close(out_pipe[0]);
    defer sys.close(out_pipe[1]);

    try sys.sendAll(
        pair[1],
        "{\"jsonrpc\":\"2.0\",\"method\":\"pane_output\",\"params\":" ++
            "{\"pane_id\":\"p1\",\"data_base64\":\"aGVsbG8=\",\"offset\":10,\"generation\":3}}\n",
    );
    try sys.writeAll(in_pipe[1], "ignored\x1c");

    var client = rpc.RpcClient.initFromFd(alloc, test_io, pair[0]);
    defer client.deinit();
    var state: connect_events.RunState = .{
        .pane_id = "p1",
        .client_id = "c1",
        .generation = 3,
        .next_offset = 10,
    };
    defer state.pending_sends.deinit(alloc);

    const outcome = try runTrackedLoop(
        alloc,
        &client,
        &state,
        in_pipe[0],
        out_pipe[1],
        args_mod.default_detach_key,
        true,
        false,
    );
    try std.testing.expectEqual(connect_events.RunOutcome.detached, outcome);
    try std.testing.expectEqual(@as(?u64, 15), state.next_offset);

    var req_reader = @import("../rpc_line_reader.zig").LineReader{};
    defer req_reader.deinit();
    const sent = try req_reader.readLineAlloc(alloc, pair[1], 4096);
    defer alloc.free(sent);
    // Read-only must NOT have sent session.send for "ignored", only client.detach!
    try std.testing.expect(std.mem.indexOf(u8, sent, "\"method\":\"client.detach\"") != null);
}

test "tracked loop drains a fragmented 64 KiB switch replay exactly once before live output and exit" {
    const a = std.testing.allocator;
    var reader: @import("../rpc_line_reader.zig").LineReader = .{};
    defer reader.deinit();
    var state: connect_events.RunState = .{ .pane_id = "old", .client_id = "c", .generation = 0, .next_offset = 0 };
    defer if (state.switched_pane) |pane| a.free(pane);
    defer state.pending_sends.deinit(a);
    var loop: @import("../connect/run_loop.zig").RunLoop = .{
        .reader = &reader,
        .allocator = a,
        .stdin_fd = -1,
        .stdout_fd = -1,
        .socket_fd = -1,
        .options = .{ .pane_id = "old", .tracked = &state, .io = test_io },
        .state = state,
        .bootstrap_lines = &.{},
        .stdin_unpollable = false,
        .stdout_unpollable = false,
    };
    defer loop.deinit();
    const bytes = try a.alloc(u8, 65536);
    defer a.free(bytes);
    @memset(bytes, 'x');
    const b64 = try connect_wire.base64Encode(a, bytes);
    defer a.free(b64);
    const frames = try std.fmt.allocPrint(
        a,
        "{{\"method\":\"client_switched\",\"params\":{{\"clientId\":\"c\",\"paneId\":\"new\"," ++
            "\"generation\":1,\"replayEndOffset\":65536,\"replayBase64\":\"{s}\"}}}}\n" ++
            "{{\"method\":\"pane_output\",\"params\":{{\"pane_id\":\"new\"," ++
            "\"offset\":65536,\"data_base64\":\"IQ==\"}}}}\n" ++
            "{{\"method\":\"session_exited\",\"params\":{{\"session_id\":\"new\"}}}}\n",
        .{b64},
    );
    defer a.free(frames);
    var cursor: usize = 0;
    while (cursor < frames.len) {
        const n = @min(reader.buffer.len, frames.len - cursor);
        @memcpy(reader.buffer[0..n], frames[cursor..][0..n]);
        reader.start = 0;
        reader.end = n;
        cursor += n;
        try loop.drainLines();
        if (cursor < frames.len) try std.testing.expect(reader.start == reader.end);
    }
    try std.testing.expectEqualStrings(bytes, loop.pending_output.?);
    a.free(loop.pending_output.?);
    loop.pending_output = null;
    try loop.drainLines();
    try std.testing.expectEqualStrings("!", loop.pending_output.?);
    a.free(loop.pending_output.?);
    loop.pending_output = null;
    try loop.drainLines();
    try std.testing.expectEqual(@as(?connect_events.RunOutcome, .session_ended), loop.eof_outcome);
    try std.testing.expectEqual(@as(?u64, 65537), loop.state.next_offset);
}

test "remote attach omits local cwd from both creation paths" {
    const a = std.testing.allocator;
    const pair = try sys.socketPair();
    defer sys.close(pair[1]);
    var client = rpc.RpcClient.initFromFd(a, test_io, pair[0]);
    defer client.deinit();
    try sys.sendAll(pair[1], "{\"id\":1,\"error\":{\"code\":-32000,\"message\":\"PaneNotFound\"}}\n" ++
        "{\"id\":2,\"result\":{\"paneId\":\"p\"}}\n" ++
        "{\"id\":3,\"result\":{\"paneId\":\"p\",\"clientId\":\"c\",\"exited\":true}}\n");
    const resp = try attachOrCreate(&client, .{ .target = "work", .remote = true }, .{ .rows = 24, .cols = 80 });
    defer resp.deinit(a);
    try std.testing.expect(attachExited(resp));
    var reader: @import("../rpc_line_reader.zig").LineReader = .{};
    defer reader.deinit();
    for ([_][]const u8{ "createIfMissing", "session.create", "client.attach" }) |key| {
        const frame = try reader.readLineAlloc(a, pair[1], 4096);
        defer a.free(frame);
        try std.testing.expect(std.mem.indexOf(u8, frame, key) != null);
        try std.testing.expect(std.mem.indexOf(u8, frame, "\"cwd\"") == null);
    }
}

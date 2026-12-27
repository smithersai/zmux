const std = @import("std");
const zmux = @import("zmux");
const hooks = zmux.server.fuzz_hooks;
const sys = zmux.sys;

// Retain raw events since each pane's last notice. Recompute its summary in
// two passes, independently of recordDropLocked's incremental updates.
const Loss = struct {
    pane: u8,
    generation: u64,
    bytes: u64,
    end: u64,

    fn summary(events: []const Loss, pane: u8) Loss {
        var result: Loss = .{ .pane = pane, .generation = 0, .bytes = 0, .end = 0 };
        for (events) |e| {
            if (e.pane == pane) result.generation = @max(result.generation, e.generation);
        }
        for (events) |e| {
            if (e.pane != pane or e.generation != result.generation) continue;
            result.bytes += e.bytes;
            result.end = @max(result.end, e.end);
        }
        return result;
    }

    fn check(self: Loss, record: anytype) !void {
        try std.testing.expectEqualStrings(&.{self.pane}, record.pane_id);
        try std.testing.expectEqual(self.generation, record.generation);
        try std.testing.expectEqual(self.bytes, record.dropped_bytes);
        try std.testing.expectEqual(self.end, record.resume_offset);
    }
};

fn checkLossQueue(conn: *hooks.Connection, events: []const Loss) !void {
    conn.queue_mutex.lockUncancelable(conn.io);
    defer conn.queue_mutex.unlock(conn.io);
    var seen: [4]bool = @splat(false);
    var i: usize = 0;
    for (events) |e| {
        const index = e.pane - 'a';
        if (seen[index]) continue;
        seen[index] = true;
        try std.testing.expect(i < conn.dropped.items.len);
        try Loss.summary(events, e.pane).check(conn.dropped.items[i]);
        i += 1;
    }
    try std.testing.expectEqual(i, conn.dropped.items.len);
}

fn popLoss(conn: *hooks.Connection, events: []Loss) !usize {
    const payload = conn.tryTakeQueuedWrite() orelse {
        try std.testing.expectEqual(@as(usize, 0), events.len);
        return 0;
    };
    defer payload.release();
    try std.testing.expect(events.len > 0);
    const Notice = struct { method: []const u8, params: zmux.protocol.PaneOutputDroppedParams };
    var msg = try std.json.parseFromSlice(Notice, std.testing.allocator, payload.bytes, .{
        .ignore_unknown_fields = true,
    });
    defer msg.deinit();
    try std.testing.expectEqualStrings("pane_output_dropped", msg.value.method);
    const pane = events[0].pane;
    try Loss.summary(events, pane).check(msg.value.params);
    var keep: usize = 0;
    for (events) |e| {
        if (e.pane == pane) continue;
        events[keep] = e;
        keep += 1;
    }
    return keep;
}

test "seeded pane loss notices preserve generation, totals and first pending order" {
    const pair = try sys.socketPair();
    defer sys.close(pair[1]);
    const conn = try hooks.createConnection(std.testing.allocator, std.testing.io, pair[0]);
    defer hooks.releaseConnection(conn);

    // Equal offsets across generations, stale high offset, same-generation
    // out-of-order end, FIFO pop, reinsert with lower generation, empty pops.
    const fixed = [_]?Loss{
        .{ .pane = 'a', .generation = 1, .bytes = 9, .end = 20 },
        .{ .pane = 'b', .generation = 0, .bytes = 4, .end = 5 },
        .{ .pane = 'a', .generation = 2, .bytes = 3, .end = 20 },
        .{ .pane = 'a', .generation = 1, .bytes = 8, .end = 999 },
        .{ .pane = 'a', .generation = 2, .bytes = 5, .end = 10 },
        null,
        .{ .pane = 'a', .generation = 0, .bytes = 1, .end = 1 },
        null,
        null,
        null,
        null,
    };
    for ([_]u64{ 1, 1227, 0x5eed_beef }) |seed| {
        var prng = std.Random.DefaultPrng.init(seed);
        var events: [fixed.len + 256]Loss = undefined;
        var len: usize = 0;
        for (0..events.len + 4) |step| {
            errdefer std.debug.print("pane loss seed={d} step={d}\n", .{ seed, step });
            const r = prng.random().int(u64);
            const op: ?Loss = if (step < fixed.len) fixed[step] else if (step >= events.len or r % 4 == 0) null else .{
                .pane = 'a' + @as(u8, @intCast((r >> 2) % 4)),
                .generation = (r >> 4) % 8,
                .bytes = 1 + (r >> 8) % 65536,
                .end = 65536 + (r >> 24),
            };
            if (op) |e| {
                var id = [_]u8{e.pane};
                conn.queue_mutex.lockUncancelable(conn.io);
                defer conn.queue_mutex.unlock(conn.io);
                try conn.recordDropLocked(.{
                    .pane_id = &id,
                    .generation = e.generation,
                    .data_len = e.bytes,
                    .end_offset = e.end,
                });
                events[len] = e;
                len += 1;
            } else len = try popLoss(conn, events[0..len]);
            try checkLossQueue(conn, events[0..len]);
        }
        try std.testing.expectEqual(@as(usize, 0), len);
    }
}

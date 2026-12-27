//! Emit production ring state, spans and the input trace for the Lean oracle.
const std = @import("std");
const ScrollbackBuffer = @import("buffer").ScrollbackBuffer;

pub fn main(init: std.process.Init) !void {
    var storage: [8192]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(init.io, &storage);
    const out = &stdout.interface;
    var prng = std.Random.DefaultPrng.init(0x5a4d5558);
    const rand = prng.random();
    var stream: [32 * 256]u8 = undefined;
    for (0..4096) |case| {
        const cap = rand.intRangeAtMost(usize, 0, 255);
        var ring = try ScrollbackBuffer.init(init.gpa, cap);
        defer ring.deinit();
        const limit = switch (case % 5) {
            0 => 0,
            1 => std.math.maxInt(usize),
            2 => cap / 2,
            else => rand.intRangeAtMost(usize, 0, cap + 1),
        };
        // An odd stride gives distinct bytes throughout every retained window
        // (capacity < 256). The unrestricted byte fuzzer covers repeated bytes.
        const seed = rand.int(u8);
        const stride = rand.int(u8) | 1;
        try out.print("{d} {d} {d} {d}", .{ cap, limit, seed, stride });
        var total: usize = 0;
        for (0..rand.intRangeAtMost(usize, 0, 32)) |_| {
            const n = rand.intRangeAtMost(usize, 0, if (case % 2 == 0) 256 else cap);
            const chunk = stream[total..][0..n];
            for (chunk, total..) |*byte, i| byte.* = @truncate(seed + stride * i);
            ring.append(chunk);
            total += n;
            try out.print(" {d}", .{n});
        }

        const tail = try ring.snapshotTail(init.gpa, limit);
        defer init.gpa.free(tail.bytes);
        const n = @min(total, @max(1, cap), limit);
        if (!std.mem.eql(u8, stream[total - n .. total], tail.bytes)) return error.IncorrectTail;
        const parts = ring.view().spans(ring.len - n);
        try out.print("\t{d} {d} {d} {d} {d} {d} {d} {d}", .{
            ring.start,        ring.len,        ring.startOffset(), ring.endOffset(),
            tail.start_offset, tail.end_offset, parts[0].len,       parts[1].len,
        });
        for (parts) |part| {
            if (part.len == 0) continue;
            const offset = @intFromPtr(part.ptr) - @intFromPtr(ring.data.ptr);
            for (0..part.len) |i| try out.print(" {d}", .{offset + i});
        }
        for (tail.bytes) |byte| try out.print(" {d}", .{byte});
        try out.writeByte('\n');
    }
    try out.flush();
}

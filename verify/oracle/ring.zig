//! Emit production ring state and the input trace for the Lean oracle.
const std = @import("std");
const ScrollbackBuffer = @import("buffer").ScrollbackBuffer;

pub fn main(init: std.process.Init) !void {
    var storage: [8192]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(init.io, &storage);
    const out = &stdout.interface;
    var prng = std.Random.DefaultPrng.init(0x5a4d5558);
    const rand = prng.random();
    var bytes: [256]u8 = undefined;
    for (0..4096) |_| {
        const cap = rand.intRangeAtMost(usize, 0, 255);
        var ring = try ScrollbackBuffer.init(init.gpa, cap);
        defer ring.deinit();
        try out.print("{d}", .{cap});
        for (0..rand.intRangeAtMost(usize, 1, 32)) |_| {
            const n = rand.intRangeAtMost(usize, 0, 256);
            rand.bytes(bytes[0..n]);
            ring.append(bytes[0..n]);
            try out.print(" {d}", .{n});
        }
        try out.print("\t{d} {d} {d} {d}\n", .{ ring.start, ring.len, ring.startOffset(), ring.endOffset() });
    }
    try out.flush();
}

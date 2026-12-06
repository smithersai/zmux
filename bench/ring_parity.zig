//! Compare fresh and reused ring workloads with a contiguous reference stream.
const std = @import("std");
const Ring = @import("buffer").ScrollbackBuffer;

const capacity = 4093;
const stream_size = 8192;

fn sample(init: std.process.Init, ring: *Ring, stream: []const u8, fresh: bool) !u64 {
    const start = std.Io.Clock.awake.now(init.io);
    var local: Ring = undefined;
    if (fresh) local = try Ring.init(init.gpa, capacity);
    defer if (fresh) local.deinit();
    const active = if (fresh) &local else ring;
    var offset: usize = 0;
    while (offset < stream.len) : (offset += 127) {
        active.append(stream[offset..@min(offset + 127, stream.len)]);
    }
    const out = try active.snapshot(init.gpa);
    defer init.gpa.free(out);
    const elapsed = start.untilNow(init.io, .awake).toNanoseconds();
    if (!std.mem.eql(u8, stream[stream.len - capacity ..], out)) return error.ParityMismatch;
    return @intCast(elapsed);
}

pub fn main(init: std.process.Init) !void {
    var ring = try Ring.init(init.gpa, capacity);
    defer ring.deinit();
    var stream: [stream_size]u8 = undefined;
    var prng = std.Random.DefaultPrng.init(7);
    var storage: [4096]u8 = undefined;
    var output = std.Io.File.stdout().writerStreaming(init.io, &storage);
    for (0..101) |round| {
        prng.random().bytes(&stream);
        for (0..2) |phase| {
            const fresh = (round + phase) % 2 == 0;
            const ns = try sample(init, &ring, &stream, fresh);
            try output.interface.print("{s} {d}\n", .{ if (fresh) "cold" else "warm", ns });
        }
    }
    try output.interface.flush();
}

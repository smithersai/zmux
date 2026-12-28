//! Line movement in `vt.Terminal` against a reference that moves one line at a
//! time and shares no engine code. Seeds are fixed. Replay with
//! `zig build fuzz -Dtest-filter="VT line model"`, search with `--fuzz=100K`.
//! A failure prints a minimized program. Add it to `pinned` to keep it.

const std = @import("std");
const vt = @import("zmux").vt;

const rows = 6;
const cap = 3;
const Kind = enum(u8) { write, margins, il, dl, su, sd, ri, ind };
const Op = struct { kind: Kind, a: u8 = 0, b: u8 = 0 };

/// Compare rows and history after every operation. `dropped` hides one kind
/// from the engine, which proves the reference can tell the difference.
fn agrees(ops: []const Op, dropped: ?Kind) !bool {
    var term = try vt.Terminal.init(std.testing.allocator, .{ .rows = rows, .cols = 2, .scrollback_lines = cap });
    defer term.deinit();
    var lines: [rows]u8 = @splat(' ');
    var history: [cap]u8 = @splat(' ');
    var kept: usize = 0;
    var top: usize = 0;
    var bottom: usize = rows - 1;
    for (ops) |op| {
        const row: usize = op.a % rows;
        const n: usize = 1 + op.b % 8;
        const letter: u8 = 'a' + op.b % 26;
        var buf: [32]u8 = undefined;
        var w: std.Io.Writer = .fixed(&buf);
        try w.print("\x1b[{d}H", .{row + 1});
        switch (op.kind) {
            .write => try w.writeByte(letter),
            .margins => {
                top = op.a % (rows - 1);
                bottom = top + 1 + op.b % (rows - 1 - top);
                try w.print("\x1b[{d};{d}r", .{ top + 1, bottom + 1 });
            },
            .il => try w.print("\x1b[{d}L", .{n}),
            .dl => try w.print("\x1b[{d}M", .{n}),
            .su => try w.print("\x1b[{d}S", .{n}),
            .sd => try w.print("\x1b[{d}T", .{n}),
            .ri => try w.writeAll("\x1bM"),
            .ind => try w.writeAll("\x1bD"),
        }
        if (op.kind == .write) lines[row] = letter;
        const at_row = op.kind == .il or op.kind == .dl;
        const first = if (at_row) row else top;
        const moves = switch (op.kind) {
            .write, .margins => 0,
            .il, .dl => if (row < top or row > bottom) 0 else n,
            .su, .sd => n,
            .ri => @intFromBool(row == top),
            .ind => @intFromBool(row == bottom),
        };
        for (0..@min(moves, bottom + 1 -| first)) |_| {
            if (op.kind == .dl or op.kind == .su or op.kind == .ind) {
                if (top == 0 and !at_row) {
                    history = .{ history[1], history[2], lines[0] };
                    kept = @min(kept + 1, cap);
                }
                for (first..bottom) |r| lines[r] = lines[r + 1];
                lines[bottom] = ' ';
            } else {
                var r = bottom;
                while (r > first) : (r -= 1) lines[r] = lines[r - 1];
                lines[first] = ' ';
            }
        }
        if (dropped != op.kind) term.feed(w.buffered());
        for (lines, 0..) |ch, r| if (term.primary.cellAt(@intCast(r), 0).cp != ch) return false;
        if (term.primary.scrollbackCount() != kept) return false;
        for (history[cap - kept ..], 0..) |ch, i| {
            const line = term.primary.scrollbackLine(i);
            if ((if (line.len == 0) ' ' else line[0].cp) != ch) return false;
        }
    }
    return true;
}

/// Delete operations one by one while the program still fails.
fn shrink(ops: []Op, dropped: ?Kind) ![]Op {
    var len = ops.len;
    var i = len;
    while (i > 0) {
        i -= 1;
        const gone = ops[i];
        @memmove(ops[i .. len - 1], ops[i + 1 .. len]);
        if (!try agrees(ops[0 .. len - 1], dropped)) {
            len -= 1;
            continue;
        }
        @memmove(ops[i + 1 .. len], ops[i .. len - 1]);
        ops[i] = gone;
    }
    return ops[0..len];
}

fn check(ops: []Op) !void {
    if (try agrees(ops, null)) return;
    for (try shrink(ops, null)) |op| std.debug.print("{any}\n", .{op});
    return error.EngineDiffersFromReference;
}

fn seeded(case: u64) [40]Op {
    var prng = std.Random.DefaultPrng.init(case);
    var ops: [40]Op = undefined;
    for (&ops) |*op| {
        const r = prng.random().int(u32);
        op.* = .{ .kind = @fromBackingInt(@intCast(r % 8)), .a = @truncate(r >> 8), .b = @truncate(r >> 16) };
    }
    return ops;
}

test "property: VT line model agrees on pinned and seeded programs" {
    var pinned = [_]Op{ .{ .kind = .write }, .{ .kind = .margins, .a = 1 }, .{ .kind = .ri, .a = 1 }, .{ .kind = .dl } };
    try check(&pinned);
    for (0..500) |case| {
        var ops = seeded(case);
        try check(&ops);
    }
}

test "property: VT line model notices every dropped operation" {
    for (0..8) |k| {
        const small = for (0..500) |case| {
            var ops = seeded(case);
            if (!try agrees(&ops, @fromBackingInt(@intCast(k)))) break (try shrink(&ops, @fromBackingInt(@intCast(k)))).len;
        } else return error.DroppedOperationWentUnnoticed;
        try std.testing.expect(small <= 4);
    }
}

fn fuzzLines(_: void, smith: *std.testing.Smith) !void {
    var ops: [40]Op = undefined;
    for (&ops) |*op| op.* = .{ .kind = smith.value(Kind), .a = smith.value(u8), .b = smith.value(u8) };
    try check(&ops);
}

test "fuzz: VT line model agrees on generated programs" {
    try std.testing.fuzz({}, fuzzLines, .{});
}

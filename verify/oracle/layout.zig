//! Emit production `LayoutNode` results for every operation trace up to `max_steps`.
const std = @import("std");
const LayoutNode = @import("zmux").mux.LayoutNode;

const max_steps = 5;
const Op = struct { kind: usize, target: usize };

fn writeTree(out: *std.Io.Writer, node: *const LayoutNode) std.Io.Writer.Error!void {
    switch (node.*) {
        .leaf => |pane| try out.writeAll(pane),
        .split => |split| {
            try out.print("({s}/{d} ", .{ split.id, @backingInt(split.axis) });
            try writeTree(out, split.first);
            try out.writeByte(' ');
            try writeTree(out, split.second);
            try out.writeByte(')');
        },
    }
}

fn emit(gpa: std.mem.Allocator, out: *std.Io.Writer, ops: []const Op) !void {
    const root = try LayoutNode.leafNode(gpa, "0");
    defer {
        root.deinit(gpa);
        gpa.destroy(root);
    }
    var results: [max_steps]u8 = undefined;
    for (ops, 0..) |op, index| {
        var target_buf: [20]u8 = undefined;
        var fresh_buf: [20]u8 = undefined;
        const target = try std.fmt.bufPrint(&target_buf, "{d}", .{op.target});
        const fresh = try std.fmt.bufPrint(&fresh_buf, "{d}", .{index + 1});
        const changed = if (op.kind == 2)
            root.removeLeaf(gpa, target)
        else
            try root.replaceLeafWithSplit(gpa, target, @fromBackingInt(@intCast(op.kind)), fresh, fresh);
        results[index] = if (changed) '1' else '0';
        if (index > 0) try out.writeByte(' ');
        try out.print("{d} {d}", .{ op.kind, op.target });
    }
    try out.print("\t{s} ", .{results[0..ops.len]});
    try writeTree(out, root);
    try out.writeByte('\n');
}

/// Step `n` targets every pane id that could exist, including removed and unused ones.
fn explore(gpa: std.mem.Allocator, out: *std.Io.Writer, ops: *[max_steps]Op, len: usize) !void {
    if (len > 0) try emit(gpa, out, ops[0..len]);
    if (len == max_steps) return;
    for (0..3) |kind| {
        for (0..len + 1) |target| {
            ops[len] = .{ .kind = kind, .target = target };
            try explore(gpa, out, ops, len + 1);
        }
    }
}

pub fn main(init: std.process.Init) !void {
    var storage: [8192]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(init.io, &storage);
    var ops: [max_steps]Op = undefined;
    try explore(init.gpa, &stdout.interface, &ops, 0);
    try stdout.interface.flush();
}

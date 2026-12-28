//! Tracks the modes a pane switches on in the user's own terminal, so leaving
//! the session can undo exactly those and nothing else.

const std = @import("std");
const vt_parser = @import("../vt/parser.zig");

const CsiEvent = vt_parser.CsiEvent;

/// DEC private modes a pane may leave changed, with the value a shell expects.
/// The alternate screen (`?47`, `?1047`, `?1049`) is tracked separately,
/// and so is origin mode (`?6`), which is saved and restored with the cursor.
const dec_modes = [_]struct { param: u16, default: bool }{
    .{ .param = 1, .default = false }, // application cursor keys
    .{ .param = 7, .default = true }, // autowrap
    .{ .param = 9, .default = false }, // mouse reporting: X10
    .{ .param = 25, .default = true }, // cursor visible
    .{ .param = 1000, .default = false }, // mouse reporting: buttons
    .{ .param = 1002, .default = false }, // mouse reporting: drag
    .{ .param = 1003, .default = false }, // mouse reporting: any motion
    .{ .param = 1004, .default = false }, // focus events
    .{ .param = 1005, .default = false }, // mouse encoding: UTF-8
    .{ .param = 1006, .default = false }, // mouse encoding: SGR
    .{ .param = 1015, .default = false }, // mouse encoding: urxvt
    .{ .param = 1016, .default = false }, // mouse encoding: SGR pixels
    .{ .param = 2004, .default = false }, // bracketed paste
    .{ .param = 2026, .default = false }, // synchronized output
};

/// Longest restore sequence, with every tracked mode changed.
pub const restore_max = 256;

/// Follows the output written to one terminal. Never allocates.
pub const HostModes = struct {
    parser: vt_parser.Parser = .{},
    changes: Changes = .{},

    /// Record bytes that reached the terminal, in order and in any chunking.
    pub fn feed(self: *HostModes, bytes: []const u8) void {
        // OSC payloads are irrelevant here, so the parser may drop them all.
        self.parser.feed(.failing, bytes, &self.changes);
    }

    /// The bytes that undo every tracked change. Nothing stays tracked afterwards.
    pub fn takeRestore(self: *HostModes, buf: *[restore_max]u8) []const u8 {
        var writer: std.Io.Writer = .fixed(buf);
        // CAN ends a sequence the pane left half written.
        if (!self.parser.atGround()) writer.writeByte(0x18) catch unreachable;
        self.changes.writeRestore(&writer) catch unreachable; // `restore_max` fits every mode
        self.* = .{};
        return writer.buffered();
    }
};

const Changes = struct {
    dec: [dec_modes.len]bool = @splat(false),
    alt_screen: bool = false,
    keypad_app: bool = false,
    styled: bool = false,
    scroll_region: bool = false,
    origin: bool = false,
    /// Origin mode saved with the cursor on the primary and alternate screens.
    saved_origin: [2]bool = @splat(false),
    cursor_style: bool = false,
    modify_other_keys: bool = false,
    /// Kitty keyboard entries pushed on the primary and alternate screens.
    kitty_depth: [2]u8 = @splat(0),

    fn writeRestore(self: *const Changes, w: *std.Io.Writer) std.Io.Writer.Error!void {
        if (self.alt_screen) {
            if (self.origin) try w.writeAll("\x1b[?6l");
            if (self.scroll_region) try w.writeAll("\x1b[r");
            if (self.kitty_depth[1] != 0) try w.print("\x1b[<{d}u", .{self.kitty_depth[1]});
            try w.writeAll("\x1b[?1049l");
        }
        // Leaving the alternate screen restores the origin mode saved before it.
        const origin = if (self.alt_screen) self.saved_origin[0] else self.origin;
        if (origin) {
            // Resetting origin mode homes the cursor, and restoring a saved cursor
            // would switch it back on. Continue on a new last line instead.
            try w.writeAll("\x1b[r\x1b[?6l\x1b[9999;1H\n");
        } else if (self.scroll_region and !self.alt_screen) {
            // Resetting the region homes the cursor, so save it around the reset.
            try w.writeAll("\x1b7\x1b[r\x1b8");
        }
        for (dec_modes, self.dec) |mode, changed| {
            if (changed) try w.print("\x1b[?{d}{c}", .{ mode.param, @as(u8, if (mode.default) 'h' else 'l') });
        }
        if (self.kitty_depth[0] != 0) try w.print("\x1b[<{d}u", .{self.kitty_depth[0]});
        if (self.modify_other_keys) try w.writeAll("\x1b[>4;0m");
        if (self.keypad_app) try w.writeAll("\x1b>");
        if (self.cursor_style) try w.writeAll("\x1b[0 q");
        if (self.styled or self.alt_screen) try w.writeAll("\x1b[0m");
    }

    fn saveCursor(self: *Changes) void {
        self.saved_origin[@intFromBool(self.alt_screen)] = self.origin;
    }

    fn restoreCursor(self: *Changes) void {
        self.origin = self.saved_origin[@intFromBool(self.alt_screen)];
    }

    pub fn print(_: *Changes, _: u21) void {}
    pub fn execute(_: *Changes, _: u8) void {}
    pub fn oscDispatch(_: *Changes, _: []const u8) void {}

    pub fn escDispatch(self: *Changes, intermediates: []const u8, final: u8) void {
        if (intermediates.len != 0) return;
        switch (final) {
            '=' => self.keypad_app = true,
            '>' => self.keypad_app = false,
            '7' => self.saveCursor(),
            '8' => self.restoreCursor(),
            'c' => self.* = .{}, // RIS resets the terminal itself
            else => {},
        }
    }

    pub fn csiDispatch(self: *Changes, ev: CsiEvent) void {
        const first = ev.rawParam(0, 0);
        const second = ev.rawParam(1, 0);
        if (std.mem.eql(u8, ev.intermediates, " ") and ev.final == 'q') self.cursor_style = first != 0;
        if (std.mem.eql(u8, ev.intermediates, "!") and ev.final == 'p') {
            self.origin = false; // DECSTR also resets the saved cursor
            self.saveCursor();
        }
        if (ev.intermediates.len != 0) return;
        const kitty = &self.kitty_depth[@intFromBool(self.alt_screen)];
        switch (ev.private) {
            0 => switch (ev.final) {
                'm' => self.styled = ev.params.len > 1 or first != 0,
                'r' => self.scroll_region = first != 0 or second != 0,
                else => {},
            },
            '?' => if (ev.final == 'h' or ev.final == 'l') {
                for (ev.params) |param| self.setDecMode(param.value, ev.final == 'h');
            },
            '>' => switch (ev.final) {
                'u' => kitty.* +|= 1,
                'm' => if (first == 4) {
                    self.modify_other_keys = second != 0;
                },
                else => {},
            },
            '<' => if (ev.final == 'u') {
                kitty.* -|= @intCast(@min(ev.param(0, 1), std.math.maxInt(u8)));
            },
            else => {},
        }
    }

    fn setDecMode(self: *Changes, param: u16, enabled: bool) void {
        switch (param) {
            6 => self.origin = enabled,
            47, 1047 => self.alt_screen = enabled,
            1048 => if (enabled) self.saveCursor() else self.restoreCursor(),
            1049 => if (enabled != self.alt_screen) {
                if (enabled) self.saveCursor();
                self.alt_screen = enabled;
                if (!enabled) self.restoreCursor();
            },
            else => for (dec_modes, &self.dec) |mode, *changed| {
                if (mode.param == param) changed.* = enabled != mode.default;
            },
        }
    }
};

test "host modes restore only what the pane left changed" {
    var host: HostModes = .{};
    var buf: [restore_max]u8 = undefined;
    host.feed("\x1b[1mbold\x1b[0m \x1b]2;title\x07plain\r\n");
    try std.testing.expectEqualStrings("", host.takeRestore(&buf));

    // A full-screen app that is still running, split at awkward places.
    for ([_][]const u8{ "\x1b[?10", "49h\x1b", "[?25l\x1b[?1000;1006h\x1b[1;23r" }) |chunk| host.feed(chunk);
    try std.testing.expectEqualStrings(
        "\x1b[r\x1b[?1049l\x1b[?25h\x1b[?1000l\x1b[?1006l\x1b[0m",
        host.takeRestore(&buf),
    );
    try std.testing.expectEqualStrings("", host.takeRestore(&buf));

    // The same app after a clean exit.
    host.feed("\x1b[?1049h\x1b[?25l\x1b[>1u\x1b=\x1b[2 q\x1b[>4;2m\x1b[2;5r");
    host.feed("\x1b[r\x1b[>4;0m\x1b[0 q\x1b>\x1b[<u\x1b[?25h\x1b[?1049l\x1b[m");
    try std.testing.expectEqualStrings("", host.takeRestore(&buf));
}

test "host modes keep the cursor in place, track both kitty stacks, and end a cut sequence" {
    var host: HostModes = .{};
    var buf: [restore_max]u8 = undefined;
    host.feed("\x1b[2;5r");
    try std.testing.expectEqualStrings("\x1b7\x1b[r\x1b8", host.takeRestore(&buf));
    host.feed("\x1b[>1u\x1b[?1049h\x1b[>1u\x1b[>5u");
    try std.testing.expectEqualStrings("\x1b[<2u\x1b[?1049l\x1b[<1u\x1b[0m", host.takeRestore(&buf));
    host.feed("\x1b[?25l\x1b]0;cut off");
    try std.testing.expectEqualStrings("\x18\x1b[?25h", host.takeRestore(&buf));
    host.feed("\x1b[?1049h\x1b[?2004h\x1bc");
    try std.testing.expectEqualStrings("", host.takeRestore(&buf));
}

test "host modes reset origin mode on either screen unless the pane already did" {
    var host: HostModes = .{};
    var buf: [restore_max]u8 = undefined;
    const last_line = "\x1b[r\x1b[?6l\x1b[9999;1H\n";
    host.feed("\x1b[?1049h\x1b[2;5r\x1b[?6h");
    try std.testing.expectEqualStrings("\x1b[?6l\x1b[r\x1b[?1049l\x1b[0m", host.takeRestore(&buf));
    host.feed("\x1b[2;5r\x1b[?6h");
    try std.testing.expectEqualStrings(last_line, host.takeRestore(&buf));
    // Set before the alternate screen, so it comes back with the saved cursor.
    host.feed("\x1b[?6h\x1b[?1049h\x1b[?6l");
    try std.testing.expectEqualStrings("\x1b[?1049l" ++ last_line ++ "\x1b[0m", host.takeRestore(&buf));
    for ([_][]const u8{
        "\x1b[?6h\x1b[?6l",
        "\x1b7\x1b[?6h\x1b8",
        "\x1b[?1048h\x1b[?6h\x1b[?1048l",
        "\x1b[?1049h\x1b[?6h\x1b[?1049l",
        "\x1b[?6h\x1b[!p",
    }) |undone| {
        host.feed(undone);
        try std.testing.expectEqualStrings("", host.takeRestore(&buf));
    }
}

test "host modes restore fits its buffer with every mode changed" {
    var host: HostModes = .{};
    var buf: [restore_max]u8 = undefined;
    for (0..300) |_| host.feed("\x1b[>1u");
    host.feed("\x1b[?6h\x1b[?1049h\x1b[2;5r\x1b=\x1b[4 q\x1b[>4;2m\x1b[31m");
    for (0..300) |_| host.feed("\x1b[>1u");
    for (dec_modes) |mode| {
        var seq: [16]u8 = undefined;
        const final: u8 = if (mode.default) 'l' else 'h';
        host.feed(try std.fmt.bufPrint(&seq, "\x1b[?{d}{c}", .{ mode.param, final }));
    }
    host.feed("\x1b[");
    const bytes = host.takeRestore(&buf);
    try std.testing.expect(std.mem.startsWith(u8, bytes, "\x18\x1b[?6l\x1b[r\x1b[<255u\x1b[?1049l\x1b[r\x1b[?6l"));
    try std.testing.expect(std.mem.endsWith(u8, bytes, "\x1b[0m"));
}

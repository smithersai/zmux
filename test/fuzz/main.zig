//! Entry point for zmux's fast coverage-guided structured fuzz suite.
//!
//! Run corpus smoke tests:
//!   zig build test
//!   zig build fuzz
//!
//! Run coverage-guided fuzzing (bounded or continuous):
//!   zig build fuzz --fuzz=100K
//!   zig build fuzz --fuzz

comptime {
    _ = @import("buffer.zig");
    _ = @import("protocol.zig");
    _ = @import("line_reader.zig");
    _ = @import("log.zig");
    _ = @import("foreground.zig");
    _ = @import("native.zig");
    _ = @import("mux.zig");
    _ = @import("server.zig");
    _ = @import("pane_loss.zig");
    _ = @import("connect.zig");
    _ = @import("daemon_sys.zig");
    _ = @import("socket_path.zig");
    _ = @import("pty.zig");
    _ = @import("vt.zig");
    _ = @import("vt_model.zig");
    _ = @import("reactor.zig");
    _ = @import("cli.zig");
    _ = @import("c_api.zig");
}

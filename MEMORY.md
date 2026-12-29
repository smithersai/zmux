# Resource ownership

| Boundary | Evidence | Ownership and release |
| --- | --- | --- |
| Scrollback backing store | [FUZZ] `test/fuzz/buffer.zig` | Each pane owns a fixed allocation. Appends overwrite retained bytes in place. Snapshots and captures allocate independent slices that the caller frees. |
| Wrapped ring writes | [FV] `verify/smt/proofs/ring.smt2` | The proof checks both copy lengths after eviction. It assumes the initialized capacity and valid ring indices. |
| Frame assembly | [FUZZ] `test/fuzz/line_reader.zig` | The reader retains partial input across timeouts and releases pending bytes during teardown. A returned complete line belongs to the caller. |
| Frame length arithmetic | [FV] `verify/smt/proofs/frame.smt2` | Acceptance of a chunk bounds the sum before allocating a combined line. |
| PTY creation and failure | [TEST] `src/pty/spawn.zig` | Parent and child take different ends of the PTY. Setup failure in the child must reach the parent, which closes its descriptors and collects the failed child. |
| Reap and signal serialization | [TEST] `src/pty/session.zig` | The wait mutex protects the reaped flag and exit status. Observer callbacks run after unlock. |
| Reactor event scratch | [FV] `verify/smt/proofs/epoll.smt2` | The epoll result count must fit both the backend stack array and the caller's output slice. |
| UNIX socket streams | [FUZZ] `test/fuzz/live.zig` | An accepted connection transfers its descriptor to the server's client lifecycle. Disconnect and shutdown must release it while other clients can still use their connections. |
| C strings | [FV] `verify/smt/proofs/cstring.smt2` | A successful allocation has space for the terminating byte. The foreign caller releases the allocation with `zmux_string_free`. |
| C handles | [TEST] `src/c_api/scrollback.zig` | A failed ring initialization destroys the partially constructed handle. Successful handles retain their owning allocator for destruction. |
| SSH forwarding arguments | [TEST] `src/cli/ssh.zig` | The forwarding specification transfers to the argument list on successful append. Subsequent allocation failures release it through list cleanup. |
| SSH tunnel and socket directory | [TEST] `src/cli/ssh.zig` | The `zmux ssh` process owns one `ssh` child and one private directory. A normal return releases both through `defer`. A signal that ends the process releases them from the handler, which is armed before the directory exists. The child is recorded with signals blocked. |
| VT parsing | [FUZZ] `test/fuzz/vt.zig` | The parser retains the OSC scratch buffer across sequences and releases it at deinit. CSI parameter and intermediate storage is inline. |
| FFI input spans | [ARG] `include/zmux.h` | The caller keeps borrowed input readable for the duration of the call and pairs every live owning handle with its matching destructor. |

## Drift check

The inventory covers every Zig file under `src/`, including embedded tests. Hashing the entire file catches changes to deferred cleanup, ownership transfers, aliases, and syscall wrappers even when operation names stay the same. A digest match establishes source identity. The evidence column states which ownership properties have separate checks. Review resource acquisition, success transfers, partial failures, and teardown before refreshing a row with `python3 scripts/check-memory-audit.py --print-inventory`.

| Source | Direct resource calls including inline tests | SHA-256 |
| --- | --- | --- |
<!-- inventory begins -->
| `src/buffer/capture.zig` | alloc×1, append×15, deinit×14, free×26 | `0b655dd4f3505de29e488365bf4fd09103b04187237746760404fe1ce23dc36a` |
| `src/buffer.zig` | alloc×2, append×16, appendSlice×1, deinit×13, free×17 | `e84590b4e6f0761b56a00741f5e27aedc9bf0fbe91d7067b0809e0df42966934` |
| `src/c_api/client.zig` | close×6, create×1, deinit×4, destroy×3, dupe×1, free×10, readFrameAllocMaybe×1, socketPair×3, toOwnedSlice×1 | `e50b85f6390e4faed61c921305bd1513752f1b467cd5a9cc2b2aeeada4e034eb` |
| `src/c_api/scrollback.zig` | append×2, captureLinesAlloc×2, create×4, deinit×1, destroy×3, free×3, malloc×1 | `95a47bf73d58690b27563e8164e30dfb592099a4a9faa39cc732710ba9fa360f` |
| `src/c_api/vt.zig` | ansiRestoreAlloc×2, create×3, deinit×3, destroy×4, free×6, plainTextAlloc×2, resize×3, screenJsonAlloc×2, toOwnedSlice×1 | `b480177239ad809281294adfb9dd88437d0a66edcefa237187edebf0fd3c6d75` |
| `src/c_api.zig` | accept×1, append×1, captureLinesAlloc×1, close×10, create×1, destroy×2, free×4, join×1, socketPair×8, spawn×1, unixStreamSocket×1 | `6a5a8fed2f2a5d9e6935cfbf4ea19cec59246db2771ed256e3612b29465d9b6e` |
| `src/cli/args.zig` | none | `e816ce66ac742ec98d3d644cddf42e007cb929b4dd88935a5174eae42c3722f1` |
| `src/cli/args_sub.zig` | none | `ae44e8e1aa28b3b644cb0ba5527180de8b63d817bc5f8c2930aefedb78d10838` |
| `src/cli/attach.zig` | close×10, deinit×19, dupe×1, free×7, join×1, nextBufferedLineAlloc×1, pipe×4, put×1, readLineAlloc×2, socketPair×2, spawn×1 | `2cd755e47f4ec03b3d4b24f7f59ab1372a79476876b074efd6e4e5721c83030d` |
| `src/cli/doctor.zig` | allocPrint×1, close×2, create×1, deinit×10, dupe×2, executablePathAlloc×1, free×14, join×1, socketPair×1, toOwnedSlice×1 | `3d24b2afb149b59d0e16680e64da081e1c81166415693568f343e78daa7eabb4` |
| `src/cli/help.zig` | none | `308155b321a496c4d244602ef4a93e75058cca668d93fbf2e2844785c9cf1811` |
| `src/cli/mcp.zig` | allocPrint×2, close×5, deinit×7, free×16, pipe×2, readLineAllocMaybe×1, socketPair×1 | `b3e548ef5e89be752a880e35ad48165c2d62b22b77a478a14774e41acfde3a5b` |
| `src/cli/mcp_tools.zig` | allocPrint×1, close×2, deinit×11, free×2, initCapacity×2, jsonValueAlloc×1, socketPair×2, toOwnedSlice×2 | `031e0f411d173b8224b869d6e7f2738bdfdfe62214481335792fb7ad27096c73` |
| `src/cli/rpc.zig` | allocPrint×2, close×15, deinit×7, dup2×4, executablePathAlloc×1, execve×1, fork×2, free×16, join×2, open×1, pipe×1, readLineAlloc×1, readLineAllocTimeout×2, socketPair×2, waitpid×1 | `5f2d6fdee27fd90c03c2c515fe03b250e363c37a805816f5fa58e1f15f57f347` |
| `src/cli/ssh.zig` | alloc×1, allocPrint×4, allocSentinel×1, append×2, close×10, deinit×6, dup2×2, dupe×5, fork×5, free×16, kill×3, pipe×1, toOwnedSlice×2, unixStreamSocket×1, waitpid×3 | `c8f8753728a6a76d1020c13de00960a15d78c3e42d31d23e2d66e3d12e2ce95f` |
| `src/cli/stream.zig` | allocPrint×2, appendSlice×2, close×12, deinit×15, dupe×1, free×14, pipe×4, socketPair×4, toOwnedSlice×2 | `3ef74a3ce6568f63e3a56c7dfbb633a0af98df2e11a86ae1a11e51d6be68c67e` |
| `src/cli/verbs.zig` | allocPrint×3, close×16, deinit×21, free×7, join×1, open×1, pipe×5, socketPair×5 | `e2860fd2a6272db184660a0e2a2694b3d01c1b977e444dddcfdaa2ffa3d50548` |
| `src/cli.zig` | alloc×1, allocSentinel×1, executablePathAlloc×1, free×7 | `f1b84bce5f56b1d2a78e35edac9f939dae21699af6e4e4e3b683dc01d76be9ad` |
| `src/connect/cli.zig` | none | `94e6a788f26e2f36f4d5a44a15ef931cd7e495f2eb11e4ace6e5fb943630fe37` |
| `src/connect/events.zig` | append×2, deinit×1, dupe×2, free×9 | `502f8c6448bdc25751ba409038029ce2ca79302be0019199d6c8b468741e4656` |
| `src/connect/host_modes.zig` | none | `b03df146fdc713a633719d4afee83bfab8484009bb7a19df36a39b48b0795e5b` |
| `src/connect/rpc.zig` | append×3, close×12, deinit×21, free×8, pipe×1, readLineAllocTimeout×2, socketPair×5 | `98faea47bd9746efc29504dab665c5fec9f95cf02c15ba6029dcb0011cce557b` |
| `src/connect/run_loop.zig` | alloc×1, close×29, deinit×12, free×7, join×1, nextBufferedLineAlloc×2, open×2, pipe×6, put×1, readLineAllocTimeout×2, socketPair×7, spawn×1 | `78e5fb1999f11f79dba78e937950101f79a6001727765169627083d6897e6445` |
| `src/connect/spawn.zig` | allocPrint×1, close×14, dup2×4, executablePathAlloc×1, execve×1, fork×2, free×11, join×5, open×1, pipe×1, realPathFileAlloc×1, waitpid×1 | `7a8ea63734a617e0b021a623f45ddd0e0368e43e9922ada8390a657d6b071af4` |
| `src/connect/terminal.zig` | alloc×1, append×3, appendSlice×1, close×5, deinit×1, free×2, pipe×1, socketPair×1 | `569263c38853e26014d421e750b10cc2feb981d2e3c5c03979f96c7a25614caa` |
| `src/connect/verbs.zig` | allocPrint×6, close×5, deinit×5, dupe×2, free×4, pipe×1, socketPair×1, toOwnedSlice×1 | `23d2a19cdf6d83c7f9d18fd495a5c05208c840556c78d83745d3e147753b15b5` |
| `src/connect/wire.zig` | alloc×3, allocPrint×1, deinit×1, free×6 | `6ea882d62f785546293d00c357971f5ed6b5d970063865b46322bcf63860d15b` |
| `src/connect.zig` | close×1, deinit×5, free×1 | `988f249b86987b8dc4a4dee55f9e7e77e5f655c0f047572a2291b1976c3f8e86` |
| `src/daemon/cli.zig` | none | `72ec062b04fbba0b3affab5ea3a650f8a6ca3fc9add36d73c7755c9ce82de767` |
| `src/daemon/lock.zig` | close×5, deinit×5, free×3, join×1, spawn×1 | `605f45419a641287d79e016d8ef804c07c292de658a921bb571834e53dccb0f9` |
| `src/daemon/paths.zig` | allocPrint×3, close×1, deinit×5, free×15, join×4 | `e3b4a1703b5b685cfc315d8665c915ec6f7b1b958d7a3b9c2b4e43aac12d79fc` |
| `src/daemon/pidfile.zig` | allocPrint×3, allocPrintSentinel×1, close×5, deinit×4, free×11, readFileAlloc×3 | `0b514ed3573ec1eae54672da8419f30f53596079ac826ca1ee851002deda450d` |
| `src/daemon.zig` | allocPrint×1, close×6, deinit×7, free×6, join×1, readFileAlloc×1, unixStreamSocket×1 | `b82ab19ff46b1b9ed9c9b5253a34e87854e199a35d0f435c9bcaf40402ea122b` |
| `src/foreground/argv.zig` | alloc×2, append×2, deinit×1, dupe×3, ensureTotalCapacity×1, free×9, toOwnedSlice×1 | `85418b38236134535e41631e7710df5d8765788e567f095d79bd4ca47ee2ef83` |
| `src/foreground/darwin.zig` | alloc×1, allocPrint×1, dupe×1, execve×1, fork×1, free×2, kill×1, waitpid×1 | `030943438d2fc5a2ae42d7e50a808aebc84c32ee50213d9a8ff6ff58ae674d6b` |
| `src/foreground/linux.zig` | alloc×3, allocPrint×1, appendSlice×1, close×1, deinit×5, dupe×3, free×5, toOwnedSlice×1 | `9d722a1c0cfc333ff387d3bfffb75ae52864cfd8d20bd19cfbc1ca349d870770` |
| `src/foreground.zig` | alloc×7, allocPrint×1, close×2, deinit×9, dupe×3, free×13, pipe×1, sanitizeUtf8Alloc×2 | `e74725872c2a2f1bb002da49e2096174f9d90a50deeafb4e14c3cd93ac7e855b` |
| `src/log/format.zig` | alloc×1, deinit×8, free×1 | `bc2580b2268ae2da04a6dd2fa4b121751591bee00d5c0d2b535bcfdff79f2a3a` |
| `src/log.zig` | join×1, spawn×1 | `c0b456823c9c12dffc3b9160773aed60106bb011b35cc41ded7f698848e56698` |
| `src/main.zig` | append×2, create×1, deinit×9, free×4, readFileAlloc×3 | `dd73543792ca7fabb09caa84f4fe666229ea611ccbd187fd42ded96efacca9cb` |
| `src/mux/attach.zig` | alloc×1, create×1, deinit×28, destroy×1, dupe×9, ensureTotalCapacity×1, ensureUnusedCapacity×2, free×18, join×1, resize×1, spawn×1 | `4415d8a792ac8f84762fc0b25bfc41e91a2be6ba4b56b7b66b82e1279a7002ff` |
| `src/mux/commands.zig` | append×4, appendSlice×1, deinit×22, dupe×9, ensureUnusedCapacity×1, free×21, toOwnedSlice×1 | `da0b425b879a913c19039e78a5b79b09cff8d91513aa6aea3ec0245314f73ffa` |
| `src/mux/creation.zig` | allocPrint×1, create×7, deinit×18, destroy×8, dupe×18, ensureUnusedCapacity×9, free×28, join×2, spawn×2 | `5e787f8154d29bc8875ae8a1279fd4fab98cf62aa314b2eb52144d7c2a4fc8db` |
| `src/mux/events.zig` | deinit×8, join×1, rawAlloc×1, rawFree×1, spawn×1 | `96945bea8f51d94e0eddc7ac78c3265315784228603a397e020d4a145d089677` |
| `src/mux/invariants.zig` | deinit×9 | `912940d1ec0d8bac8a0891701715c2d35e102b1de7917dfd25256628bd8d8ad0` |
| `src/mux/json.zig` | deinit×10, free×2, initCapacity×5, toOwnedSlice×5 | `4015c0c8ae25c2bff83950e1d8d478a9d4057719f94645a9ea1628c3e168ac31` |
| `src/mux/layout.zig` | create×1, deinit×17, destroy×9, dupe×8, free×13 | `e1300e61edd763cac8b1c1e4d9b1fab39e2176cb0fa0bcb662abe2fffd96befc` |
| `src/mux/layout_ops.zig` | deinit×14, dupe×1, free×5, resize×1 | `6c6e949a04f2121ef05793cb8c13044f368d5df856d22fbdf070c548edc7ee18` |
| `src/mux/lookup.zig` | deinit×19, dupe×7, free×12 | `4d8a163b9be950a0eb9936f024ebe423b0d732e4c4077c5391dc03b9c4e99bb6` |
| `src/mux/metadata.zig` | alloc×1, deinit×14, dupe×5, free×14, initCapacity×1, put×1, toJsonAlloc×3, toOwnedSlice×1 | `2f88da4e4c5a65685e0a4386071e5043ad7b360b7985bf276be3fd564ab79eec` |
| `src/mux/removal.zig` | alloc×1, deinit×28, dupe×5, free×10 | `4b4507ab83c2266c4a7704bd45ab24616ed279264342f66597c5972ede31acdc` |
| `src/mux/respawn.zig` | append×1, create×1, deinit×8, destroy×1, dupe×2, free×4 | `015a20828eb35645289129533fc0592cc3b6811314fdc9523b7f76dcc08a4847` |
| `src/mux/types.zig` | alloc×1, create×2, deinit×19, destroy×6, dupe×12, free×46 | `eb6b54ff84799c19e9bbf3365f2394d9ca4124ea418ea1ce1c6c704ae8fc0368` |
| `src/mux.zig` | deinit×8, free×2 | `954b09e729141314988eb71b5c81492980ef0d8152c3aa09e253ac684214f56f` |
| `src/native/control.zig` | alloc×1, append×1, deinit×4, destroy×5, free×3, join×5, kill×1, resize×3, spawn×5 | `826cf121102fd3e85e22f33c406d8915a84d88c8467855a5426e137443668c87` |
| `src/native/events.zig` | create×1, deinit×5, destroy×4, free×2, waitpid×1 | `f0a1c4fca3b94cfe46f349e9ebf5b57f4e143fe60c642d5a3e528b368474d635` |
| `src/native/harness.zig` | append×1, appendSlice×1, create×1, deinit×6, destroy×4, free×1, join×1, spawn×1, waitpid×1 | `2db6d3ff324ff0344a529748eac6f507918a35263ab8a46dc83597771b7be896` |
| `src/native/keys.zig` | none | `c830510d8028a5f5ff0743b775522e15364331359105fb9d9cad2a642722d66e` |
| `src/native/reader.zig` | allocPrint×1, append×1, close×1, deinit×7, destroy×6, detach×1, free×5, join×2, realPathFileAlloc×1, spawn×1 | `1d4755b93ae909c6adf7e7b2cb74bcc80326143257b31164d89ace3a35f83841` |
| `src/native/recording.zig` | append×1, appendSlice×1, close×4, create×1, deinit×13, destroy×1, dupe×3, free×11, initCapacity×1, open×1, toOwnedSlice×1 | `1474d30299f6c60a9a58f1385ef862de13cc74b584ebd06b1c63462c002eceb8` |
| `src/native/screen.zig` | create×1, deinit×8, destroy×1, free×4, initCapacity×2, resize×2, toOwnedSlice×2 | `e160e22155894dd63508435fd1087df1acb942ce075c3da09830c68c479ce3d0` |
| `src/native/session.zig` | close×8, create×2, deinit×11, destroy×5, dupe×5, free×19, join×1, kill×1, pipeCloexec×1, spawn×2, waitpid×1 | `3c353ff5340da5eb971d469b4f52475a7c56a0b1b773542555dbc530259148b2` |
| `src/native/vt_bridge.zig` | create×2, deinit×4, destroy×2, free×7, initCapacity×1, toOwnedSlice×1 | `dae9c386cac4dfd49733eec7fd5aca272f6653724ef5ca4fee6d284e7dde18da` |
| `src/native/wait.zig` | alloc×2, allocPrint×1, create×4, deinit×11, destroy×4, dupe×4, free×10 | `eeae3ea1ea0a1d1c10d302866eaeb5f4f3b74c9a5042548c72ff2a67737daeb0` |
| `src/native.zig` | deinit×9, destroy×9, free×3, kill×1, waitpid×1 | `aba2ec080ea3806cc7576c19f7dc824557e3b2fbcb6ce8a323f90b207bce806c` |
| `src/protocol/errors.zig` | deinit×2, free×1, toOwnedSlice×1 | `bb7c16cb992d28b04674cdf068a36be73a96a7fad0d513e0f710e9c35003aa38` |
| `src/protocol/frames.zig` | alloc×3, deinit×3, free×1, initCapacity×2 | `bdb6c8b012c77c04406d9178a85324225d16f323a1198270e51819b143f59966` |
| `src/protocol/request.zig` | allocPrint×1, append×2, appendSlice×6, deinit×19, dupe×3, free×6, idJsonAlloc×1, nestedRequestAlloc×2, toOwnedSlice×2 | `1b9e040c84ea7db22cd5ab016ebad36e40a5686495dbbf0b70038fa13309e563` |
| `src/protocol/text.zig` | appendSlice×2, deinit×3, free×2, sanitizeUtf8Alloc×2, toOwnedSlice×1 | `361935d536c228d5420f732f97a03a55da97bf18fa36709d72af2875ccc4b057` |
| `src/protocol.zig` | alloc×3, deinit×8, free×10, initCapacity×4, toOwnedSlice×4 | `c8970860649e67f090644d77ca75c01e42043e81c19a95490ab70f2a1042bf91` |
| `src/pty/child.zig` | close×18, dup2×2, execve×1, kill×2, openpty×1, pidfd_open×1, pipeCloexec×5, posix_openpt×1, waitpid×2 | `5ef459477c245280af4e2cad598fc7d38cde248d3b9e2717bc421a2e3770c821` |
| `src/pty/env.zig` | alloc×1, allocPrint×1, allocPrintSentinel×1, allocSentinel×2, append×4, deinit×21, ensureTotalCapacity×1, free×2 | `62e5406ed65ff303be344fc3065e8e0f2b8e0be1a2e4c99a3bc6fd74ba4e0e21` |
| `src/pty/proc.zig` | appendSlice×1, close×2, deinit×1, kill×2, spawn×1, toOwnedSlice×1 | `1593d258e716d8646e1b56dc17f055136b19207c8aec437319561fefdd8b1fb3` |
| `src/pty/session.zig` | alloc×1, close×9, free×3, join×1, pipeCloexec×2, resize×2, spawn×7 | `1d60c36699940dab53d87fcabd43b7079f13cfd92f972a99495b9753961b4f6b` |
| `src/pty/signal.zig` | close×4, free×2, kill×14, spawn×9 | `83d25067eb608ca349116cf85a1d1535a0b4852916e4ec9133200970dda93947` |
| `src/pty/spawn.zig` | close×17, deinit×2, dup2×4, fork×1, free×11, join×2, kill×1, pipe×1, pipeCloexec×2, spawn×7, unixStreamSocket×1, waitpid×3 | `59452dbaed8a990b0cad57068532717ae4c8cbf32d65b4a522ede7deaa4ea849` |
| `src/pty.zig` | deinit×1, spawn×1 | `cbcf515476711ea5ed50e566e114d35bdfe593f326abf81269ec4f691aec2a58` |
| `src/reactor/epoll.zig` | close×8, deinit×3, ensureUnusedCapacity×3, epoll_create1×1, eventfd×1, pidfd_open×1 | `53c07da7f98eea62d2132f9f46f3c2085e0fa3350a815a296de39d6e137e3f10` |
| `src/reactor/kqueue.zig` | close×5, deinit×4, ensureUnusedCapacity×2, kqueue×1, pipeCloexec×1 | `c6fad5761a3c2161f2fa2974738a7e2b296e048f09c6b6fba11e688645e4d734` |
| `src/reactor.zig` | close×28, deinit×22, fork×4, join×1, pipeCloexec×12, socketPair×1, spawn×1, waitpid×4 | `698ce11fce50cde356dce112deb73c4ccbefd683bcd761220f272db8537f0dbe` |
| `src/rpc_line_reader/wait.zig` | close×22, deinit×10, free×7, join×3, pipe×11, readFrameAllocMaybe×5, readLineAlloc×3, readLineAllocMaybe×1, readLineAllocTimeout×3, spawn×3 | `0782394caa0f056bce212a475405ea2b9a491ee16caf8c11cdbbe38cd57db962` |
| `src/rpc_line_reader.zig` | alloc×3, appendSlice×1, close×22, deinit×10, free×17, join×3, nextBufferedLineAlloc×16, pipe×9, readLineAlloc×7, readLineAllocMaybe×3, socketPair×2, spawn×3 | `f00d0189da706c86912b7a98b6ff76c6bd79dab827385c195f51029ea7fd8d15` |
| `src/server/accept.zig` | accept×1, alloc×1, close×13, create×1, deinit×3, detach×1, free×4, join×1, open×1, socketPair×3, spawn×2 | `122b6aaadd75d295476b61d013a028fd509700abe5924555a9a9fa9bf21fbfbf` |
| `src/server/conn_queue.zig` | alloc×2, append×1, close×2, create×4, dupe×2, free×8, socketPair×2 | `7367c7f5d2898b6826f52c23db431004c7e3427d18bbef66b8d9e44646a74e93` |
| `src/server/conn_routes.zig` | append×1, create×1, deinit×3, dupe×6, ensureTotalCapacity×1, free×11 | `f6713a2caf80d83450f0761daf23cbe4253b00ea842a8a8400ff576af789c32b` |
| `src/server/conn_writer.zig` | alloc×1, appendSlice×1, close×4, create×1, deinit×1, detach×1, free×1, socketPair×1, spawn×1 | `75efa35227427d615055a365834868b15a3a7d1a5b37f57de5da031dddf5af4f` |
| `src/server/connection.zig` | alloc×1, close×9, create×5, deinit×6, destroy×1, free×5, open×1, pipe×1, readLineAllocMaybe×2, socketPair×3 | `35f3c58713f4748ddf785d37b3632f07f758dab636cbfc120afd3c54387aa9b7` |
| `src/server/dispatch.zig` | deinit×8, free×4 | `53b8f0780fd42591a98c781a61ffa1708e3e1b15d27383ffcd7f3a17e7898938` |
| `src/server/events.zig` | alloc×4, close×1, create×3, deinit×14, dupe×1, free×14 | `9271e5b0bac80d9817d520184a45ce5e342b969c026338860ab770087abd0c54` |
| `src/server/fuzz_hooks.zig` | close×4, create×3, deinit×3, dupe×4, free×3 | `acd5f4527a84d2efcb16f2ec1665658b9cfa9c5d5efd6e2a8eae10995b496a9a` |
| `src/server/lifecycle.zig` | append×1, close×5, create×1, deinit×11, free×5, join×2, socketPair×1, spawn×2 | `d8cd11c68b37a1126c64f348f2425de58cc9a8e825a8abcfbc97ef7e691df4f5` |
| `src/server/limits.zig` | none | `cf46f9350469d33fff6e56dd6f78234d66403fb2c9a00ebf1519c92278c202bb` |
| `src/server/params.zig` | alloc×1, allocPrint×2, append×1, deinit×21, dupe×2, free×12, toOwnedSlice×1 | `818237874c82a654ce40ede8ea04bff986d4011f447b2575c064392b2254cb75` |
| `src/server/payload.zig` | alloc×2, close×2, create×5, deinit×1, destroy×1, dupe×2, free×7, socketpair×2 | `010d6970470d6cad27d49c79e054db10c0262523a790f17b09548350668779ed` |
| `src/server/rpc_agent.zig` | deinit×15, dupe×1, free×2 | `82948b5ae27d30833a3b340d1c9dbbc5d461fb9f4d677911ccb9c2a35693dc95` |
| `src/server/rpc_client.zig` | append×1, appendSlice×2, close×1, deinit×15, dupe×6, free×13 | `ba1acba7eea297d51855a2c311c9d8b14bd76ce45d8d25dfc643b4aea5d15bbc` |
| `src/server/rpc_layout.zig` | deinit×19, dupe×3, free×4, initCapacity×1 | `5bddf35e9af0056897f9bd9495decac0a4494c3a077bfb37ef0b37b3c6f9ca6d` |
| `src/server/rpc_pane.zig` | alloc×1, deinit×17, dupe×5, free×9 | `e6e8563942f1f03d5de2d0c1e0ad69f403b47e5f85f6ecb6d24bd0fb861783c7` |
| `src/server/rpc_screen.zig` | alloc×1, appendSlice×1, create×1, deinit×25, destroy×1, dupe×1, free×11 | `243da1f6099630b66ac8b294b9716f3894ec2c993f8612fd2ce7c170de251b2c` |
| `src/server/rpc_session.zig` | alloc×3, appendSlice×1, deinit×11, dupe×2, free×12 | `dcf39f218537f35cf40b447cfdfe6d2ce58d789c013494a3a7f4e4ad3f388713` |
| `src/server/socket_bind.zig` | close×7, deinit×5, free×9, join×2, unixStreamSocket×1 | `01ec58aa560b4ba0b2348acf425c5f7f1593ee63e08d51c87cdf071429609313` |
| `src/server/socket_dir.zig` | close×6, deinit×4, free×16, join×8, openat×1 | `80bca616c0146db21e0c32fb410eb9e6069fc0d59c53714263fc1401a229c4d6` |
| `src/server/socket_io.zig` | alloc×1, close×6, free×1, join×1, socketPair×3, spawn×1 | `1339ed705b6c8f645fa3d1a47d00d47204bf0d514d092f0fe64eb0dcf8a25228` |
| `src/server/startup.zig` | close×7, deinit×2, dupe×1, free×11, open×1, readFileAlloc×1, unixStreamSocket×1 | `6f5c40c31177d9a838f1c85ddfc7404286eed22a1f5e41007915b030cdfe6ac7` |
| `src/server/test_support.zig` | alloc×1, allocPrint×2, append×1, close×10, create×1, deinit×3, free×5, join×1, socketPair×2, spawn×1, toOwnedSlice×1, unixStreamSocket×1 | `42feacea38f3b2c1466f3b4c25d4a8c93dd1c5a983bcec36286a60f830c52712` |
| `src/server.zig` | close×6, deinit×4, free×3 | `7e43660bbcc08bb8f87df45f2c3b44ccbaaa12c63b1e9512d560e069dc883a89` |
| `src/socket_path.zig` | allocPrint×1, dupe×4, free×12, join×4 | `a5a8771ce8f41d5a76306c8f4fdafb9dc91d72fdbc22452d11c541c17b61a7bc` |
| `src/sys/child.zig` | close×13, close_range×1, dup×1, dup2×5, fork×1, open×1, pipe×2, waitpid×1 | `14e7932f8d5a062750044620e6f41a627319786abcbc223b51996d4c0c4f1a24` |
| `src/sys/fd.zig` | close×11, dup2×4, pipe×4, pipe2×1, pipeCloexec×2 | `3db1a8cb0ce2f8495183eeb42860ccb36cc6ee8d3ecbf86449858c49eb7dced9` |
| `src/sys/fs.zig` | close×2, create×2, join×8, open×3, unixStreamSocket×1 | `e2adc56a9d228d764f1aa7e46ec157c330fe45946598272661c5971d072f6eab` |
| `src/sys/private.zig` | close×15, create×6, fork×1, join×18, open×3, openat×1, spawn×2, waitpid×1 | `ee5ac5ff3ba3daffcf4bcc68dae7e1a64edd2fdff4dda1557db983a7af0539d5` |
| `src/sys/socket.zig` | accept×2, accept4×1, close×16, create×2, join×2, pipe×1, socket×1, socketPair×2, socketpair×1, unixStreamSocket×5 | `e5bd63d406c03984b49d728d8a123aa314f54edff1770d07eb7b2386d2c936b7` |
| `src/sys.zig` | close×3, execve×2, fork×2, kill×4, pidfd_open×1, pipe×1, waitpid×2 | `eef6a966d4c3579bdf286ba12675fc025a4450facf7fd512311b84871c7faa0d` |
| `src/vt/grid.zig` | alloc×4, deinit×10, free×9, resize×1 | `c8e41e8394e5bfe21e739697cb89f837986b68cf858263e4f9d876c9c372019f` |
| `src/vt/modes.zig` | none | `9dfeaad57d6865694654a2d255a8663e8f97afc951ec48cc1beb5e6722408257` |
| `src/vt/osc.zig` | alloc×1, deinit×3, free×3 | `914f83400f63687b47686eb57a75991e4dbafba85e131f52267fbbd9ed9417ea` |
| `src/vt/parser.zig` | append×2, deinit×7 | `610ce74055bf274c07dba2211f65a0b715c4e0361022ba15c58a3fdfebd05a9f` |
| `src/vt/scrollback.zig` | alloc×2, deinit×3, free×3 | `5877bc58dd1c0f841867878c53550b6ce885d13ab3760b8d35dff74065678f62` |
| `src/vt/snapshot.zig` | append×2, appendSlice×1, deinit×16, free×5, resize×1, toOwnedSlice×2 | `deaa45d3c71a78ea301f9a3b9f0d45d06467bd8168ddf58201bf7ce49925be0a` |
| `src/vt/style.zig` | none | `806090510eb6421f5d4bb68b45c785c7b4e607cfe74a713ea8297c98206c3e92` |
| `src/vt/terminal.zig` | alloc×1, deinit×19, free×10, resize×8 | `168656abffd77572f34c47320af426a3ee6db9f3aa012b16b83fdf3dd9f2a525` |
| `src/vt.zig` | deinit×14, free×10 | `8408aaa065df9de2c13f4286465c43d0b0c82c342006b733171b7e5a33b49d1c` |
<!-- inventory ends -->

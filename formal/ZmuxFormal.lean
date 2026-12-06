/-!
# Formal Specification & Proofs for `smithersai/zmux`

Machine-checked Lean 4 proofs (zero custom axioms, zero unproven obligations)
covering three core invariants of the `zmux` PTY multiplexer:

1. **Scrollback ring-buffer offset monotonicity & eviction bounds** (`src/buffer.zig`):
   `ScrollbackBuffer.append` preserves `len ≤ cap`, `start < cap`,
   `len = min totalAppended cap`, monotonic `endOffset` and `startOffset`,
   exact eviction bounds, and valid `snapshotTail` windows across arbitrary
   append sequences.
2. **Generation monotonicity & respawn gating** (`src/mux/respawn.zig`, `src/native/session.zig`):
   Every successful pane respawn strictly increments the pane's generation
   (`generation' = generation + 1 > 0`), rejected respawns leave generation
   unchanged, generation is monotonically non-decreasing across arbitrary
   lifecycle traces, and respawn gates hold events until lifted.
3. **Session/pane attach-detach state invariants** (`src/mux/attach.zig`, `src/mux/invariants.zig`):
   `attachClient`, `detachClient`, `detachClientRemote`, `switchClient`, and
   `removePane` preserve referential integrity (zero dangling clients, exact
   session/window/pane binding, unique client IDs, owner vs remote detach
   queue semantics, and detach idempotence).
-/

namespace ZmuxFormal

-- ============================================================================
-- 1. Scrollback Ring Buffer (`src/buffer.zig`)
-- ============================================================================

/-- Abstract state of `ScrollbackBuffer` (`src/buffer.zig`). -/
structure RingState where
  cap : Nat
  start : Nat
  len : Nat
  totalAppended : Nat
  deriving DecidableEq, Repr

/-- Structural validity invariant of a scrollback ring buffer. -/
structure RingValid (r : RingState) : Prop where
  cap_pos : r.cap ≥ 1
  start_lt_cap : r.start < r.cap
  len_le_cap : r.len ≤ r.cap
  len_eq_min : r.len = Nat.min r.totalAppended r.cap

/-- Construct an empty ring with capacity clamped to `≥ 1` (models `ScrollbackBuffer.init`). -/
def RingState.init (requestedCap : Nat) : RingState :=
  { cap := Nat.max requestedCap 1
  , start := 0
  , len := 0
  , totalAppended := 0
  }

/-- Stream offset one past the newest appended byte (`ScrollbackBuffer.endOffset`). -/
def RingState.endOffset (r : RingState) : Nat :=
  r.totalAppended

/-- Stream offset of the oldest retained byte (`ScrollbackBuffer.startOffset`). -/
def RingState.startOffset (r : RingState) : Nat :=
  r.totalAppended - r.len

/-- Exact count of bytes evicted since stream creation. -/
def RingState.evictedBytes (r : RingState) : Nat :=
  r.totalAppended - r.len

/-- Exact model of `ScrollbackBuffer.append` index and offset arithmetic. -/
def RingState.append (r : RingState) (n : Nat) : RingState :=
  if n == 0 then
    r
  else if n ≥ r.cap then
    { r with
      start := 0
    , len := r.cap
    , totalAppended := r.totalAppended + n
    }
  else
    let overflow := if r.len + n > r.cap then r.len + n - r.cap else 0
    let start' :=
      if r.start + overflow ≥ r.cap then
        r.start + overflow - r.cap
      else
        r.start + overflow
    { r with
      start := start'
    , len := r.len - overflow + n
    , totalAppended := r.totalAppended + n
    }

/-- Fold `append` across an arbitrary list of chunk sizes. -/
def RingState.appendMany (r : RingState) (chunks : List Nat) : RingState :=
  chunks.foldl RingState.append r

/-- Initial ring buffer always satisfies `RingValid`. -/
theorem ring_init_valid (req : Nat) : RingValid (RingState.init req) := by
  refine ⟨?_, ?_, ?_, ?_⟩ <;> simp [RingState.init, Nat.max_def] <;> split <;> omega

/-- `RingState.append` preserves all ring-buffer invariants (`len ≤ cap`, `start < cap`,
    and `len = min totalAppended cap`). -/
theorem ring_append_valid (r : RingState) (n : Nat) (h : RingValid r) :
    RingValid (r.append n) := by
  have hCap := h.cap_pos
  have hStart := h.start_lt_cap
  have hLen := h.len_le_cap
  have hMin := h.len_eq_min
  simp only [Nat.min_def] at hMin
  unfold RingState.append
  by_cases hZero : n = 0
  · simp [hZero]
    exact h
  · have hBeq : (n == 0) = false := beq_false_of_ne hZero
    simp only [hBeq, Bool.false_eq_true, ↓reduceIte]
    by_cases hBig : n ≥ r.cap
    · simp only [hBig, ↓reduceIte]
      refine ⟨hCap, by dsimp only; omega, Nat.le_refl _, ?_⟩
      dsimp only
      simp only [Nat.min_def]
      split <;> omega
    · simp only [hBig, ↓reduceIte]
      by_cases hOver : r.len + n > r.cap
      · simp only [hOver, ↓reduceIte]
        by_cases hWrap : r.start + (r.len + n - r.cap) ≥ r.cap
        · simp only [hWrap, ↓reduceIte]
          refine ⟨hCap, by dsimp only; omega, by dsimp only; omega, ?_⟩
          dsimp only
          simp only [Nat.min_def]
          split at hMin <;> split <;> omega
        · simp only [hWrap, ↓reduceIte]
          refine ⟨hCap, by dsimp only; omega, by dsimp only; omega, ?_⟩
          dsimp only
          simp only [Nat.min_def]
          split at hMin <;> split <;> omega
      · simp only [hOver, ↓reduceIte]
        have hNoWrap : ¬ (r.start + 0 ≥ r.cap) := by omega
        simp only [hNoWrap, ↓reduceIte]
        refine ⟨hCap, by dsimp only; omega, by dsimp only; omega, ?_⟩
        dsimp only
        simp only [Nat.min_def]
        split at hMin <;> split <;> omega

/-- `endOffset` is monotonically non-decreasing on every append. -/
theorem ring_endOffset_mono (r : RingState) (n : Nat) :
    r.endOffset ≤ (r.append n).endOffset := by
  unfold RingState.append RingState.endOffset
  split
  · exact Nat.le_refl _
  · split <;> dsimp only <;> omega

/-- `endOffset` strictly increases whenever a non-empty chunk is appended. -/
theorem ring_endOffset_strict_pos (r : RingState) (n : Nat) (hn : n > 0) :
    r.endOffset < (r.append n).endOffset := by
  have hBeq : (n == 0) = false := beq_false_of_ne (Nat.ne_of_gt hn)
  unfold RingState.append RingState.endOffset
  simp only [hBeq, Bool.false_eq_true, ↓reduceIte]
  split <;> dsimp only <;> omega

/-- `startOffset` (oldest retained byte offset) is monotonically non-decreasing across wraps
    and evictions: evicted offsets are never resurrected. -/
theorem ring_startOffset_mono (r : RingState) (n : Nat) (h : RingValid r) :
    r.startOffset ≤ (r.append n).startOffset := by
  have h' := ring_append_valid r n h
  have hEnd := ring_endOffset_mono r n
  have hMin1 := h.len_eq_min
  have hMin2 := h'.len_eq_min
  have hCapEq : (r.append n).cap = r.cap := by
    unfold RingState.append
    split
    · rfl
    · split <;> rfl
  unfold RingState.startOffset RingState.endOffset at *
  simp only [Nat.min_def] at hMin1 hMin2
  split at hMin1 <;> split at hMin2 <;> omega

/-- Retained window span `endOffset - startOffset` equals `len` and never exceeds `cap`. -/
theorem ring_window_bounds (r : RingState) (h : RingValid r) :
    r.endOffset - r.startOffset = r.len ∧ r.endOffset - r.startOffset ≤ r.cap := by
  have hLen := h.len_le_cap
  have hMin := h.len_eq_min
  simp only [Nat.min_def] at hMin
  unfold RingState.endOffset RingState.startOffset
  split at hMin <;> omega

/-- Zero bytes are evicted while `totalAppended ≤ cap`; once full, evicted bytes equal
    `totalAppended - cap`. -/
theorem ring_eviction_exact (r : RingState) (h : RingValid r) :
    (r.totalAppended ≤ r.cap → r.evictedBytes = 0) ∧
    (r.totalAppended ≥ r.cap → r.evictedBytes = r.totalAppended - r.cap) := by
  have hMin := h.len_eq_min
  simp only [Nat.min_def] at hMin
  unfold RingState.evictedBytes
  split at hMin <;> omega

/-- `snapshotTail(maxBytes)` returns a window `[tailStart, endOffset)` completely contained
    within `[startOffset, endOffset)` with exact byte length `min len maxBytes ≤ cap`. -/
theorem ring_snapshotTail_bounds (r : RingState) (maxBytes : Nat) (h : RingValid r) :
    let n := Nat.min r.len maxBytes
    let tailStart := r.totalAppended - n
    r.startOffset ≤ tailStart ∧
    tailStart ≤ r.endOffset ∧
    r.endOffset - tailStart = n ∧
    n ≤ r.cap := by
  have hLen := h.len_le_cap
  have hMin := h.len_eq_min
  simp only [Nat.min_def] at hMin ⊢
  unfold RingState.startOffset RingState.endOffset
  split at hMin <;> split <;> omega

/-- All ring invariants and both offset monotonicities hold across arbitrary sequences of appends. -/
theorem ring_appendMany_invariants (r : RingState) (chunks : List Nat) (h : RingValid r) :
    RingValid (r.appendMany chunks) ∧
    r.startOffset ≤ (r.appendMany chunks).startOffset ∧
    r.endOffset ≤ (r.appendMany chunks).endOffset := by
  induction chunks generalizing r with
  | nil =>
      exact ⟨h, Nat.le_refl _, Nat.le_refl _⟩
  | cons n rest ih =>
      simp only [RingState.appendMany, List.foldl_cons]
      have hStepValid := ring_append_valid r n h
      have hStartStep := ring_startOffset_mono r n h
      have hEndStep := ring_endOffset_mono r n
      obtain ⟨hValidEnd, hStartRest, hEndRest⟩ := ih (r.append n) hStepValid
      exact ⟨hValidEnd, Nat.le_trans hStartStep hStartRest, Nat.le_trans hEndStep hEndRest⟩

-- ============================================================================
-- 2. Generation Monotonicity & Respawn Gating (`src/mux/respawn.zig`)
-- ============================================================================

/-- Lifecycle state of a pane's generation counter and exit status. -/
structure PaneLifecycle where
  paneId : String
  generation : Nat
  exited : Bool
  deriving DecidableEq, Repr

/-- Events that can occur on a pane lifecycle. -/
inductive PaneOp where
  | markExited
  | respawn (forceKill : Bool)
  | resize
  deriving DecidableEq, Repr

/-- Model of `src/mux/respawn.zig:respawnPane` generation transition. -/
def stepPaneLifecycle (p : PaneLifecycle) (op : PaneOp) : PaneLifecycle :=
  match op with
  | .markExited => { p with exited := true }
  | .resize => p
  | .respawn forceKill =>
      if forceKill || p.exited then
        { p with generation := p.generation + 1, exited := false }
      else
        p

/-- Fold `stepPaneLifecycle` over an arbitrary operation trace. -/
def runPaneLifecycle (p : PaneLifecycle) (ops : List PaneOp) : PaneLifecycle :=
  ops.foldl stepPaneLifecycle p

/-- A successful respawn strictly increments the generation and produces `generation > 0`
    (satisfying `assert(generation > 0)` in `addRespawnGate`). -/
theorem respawn_strictly_increments_gen (p : PaneLifecycle) (forceKill : Bool)
    (hAllowed : forceKill = true ∨ p.exited = true) :
    let p' := stepPaneLifecycle p (.respawn forceKill)
    p'.generation = p.generation + 1 ∧ p'.generation > p.generation ∧ p'.generation > 0 := by
  rcases hAllowed with hKill | hExit
  · simp [stepPaneLifecycle, hKill]
  · simp [stepPaneLifecycle, hExit]

/-- Respawning a running pane with `kill = false` fails without mutating generation. -/
theorem respawn_refused_preserves_gen (p : PaneLifecycle) (hRunning : p.exited = false) :
    stepPaneLifecycle p (.respawn false) = p := by
  simp [stepPaneLifecycle, hRunning]

/-- Generation is monotonically non-decreasing across every single lifecycle operation. -/
theorem stepPaneLifecycle_gen_mono (p : PaneLifecycle) (op : PaneOp) :
    p.generation ≤ (stepPaneLifecycle p op).generation := by
  cases op with
  | markExited => simp [stepPaneLifecycle]
  | resize => simp [stepPaneLifecycle]
  | respawn forceKill =>
      dsimp [stepPaneLifecycle]
      split <;> simp

/-- Generation is monotonically non-decreasing across any arbitrary trace of pane operations. -/
theorem runPaneLifecycle_gen_mono (p : PaneLifecycle) (ops : List PaneOp) :
    p.generation ≤ (runPaneLifecycle p ops).generation := by
  induction ops generalizing p with
  | nil => exact Nat.le_refl _
  | cons op rest ih =>
      simp only [runPaneLifecycle, List.foldl_cons]
      exact Nat.le_trans (stepPaneLifecycle_gen_mono p op) (ih (stepPaneLifecycle p op))

/-- Respawn gate entry `(paneId, generation)` holding new-generation events until announced. -/
structure RespawnGate where
  paneId : String
  generation : Nat
  deriving DecidableEq, Repr

def addRespawnGate (gates : List RespawnGate) (paneId : String) (gen : Nat) : List RespawnGate :=
  { paneId := paneId, generation := gen } :: gates

def liftRespawnGate (gates : List RespawnGate) (paneId : String) (gen : Nat) : List RespawnGate :=
  gates.filter (fun g => !(g.paneId == paneId && g.generation == gen))

def isGated (gates : List RespawnGate) (paneId : String) (gen : Nat) : Bool :=
  gates.any (fun g => g.paneId == paneId && g.generation == gen)

/-- Adding a respawn gate causes `isGated` to return `true` for that `(paneId, gen)`. -/
theorem addRespawnGate_blocks (gates : List RespawnGate) (paneId : String) (gen : Nat) :
    isGated (addRespawnGate gates paneId gen) paneId gen = true := by
  simp [addRespawnGate, isGated]

/-- Lifting a respawn gate clears all gates for `(paneId, gen)` so events flow freely. -/
theorem liftRespawnGate_unblocks (gates : List RespawnGate) (paneId : String) (gen : Nat) :
    isGated (liftRespawnGate gates paneId gen) paneId gen = false := by
  unfold isGated liftRespawnGate
  rw [Bool.eq_false_iff]
  intro hAny
  obtain ⟨g, hMem, hMatch⟩ := List.any_eq_true.mp hAny
  have hFilt := (List.mem_filter.mp hMem).2
  simp [hMatch] at hFilt

-- ============================================================================
-- 3. Session/Pane Attach-Detach State Invariants (`src/mux/attach.zig`)
-- ============================================================================

/-- Live pane registered in the mux tree (`session -> window -> pane`). -/
structure PaneEntry where
  paneId : String
  sessionId : String
  windowId : String
  deriving DecidableEq, Repr

/-- Attached logical client (`src/mux/types.zig:Client`). -/
structure ClientEntry where
  clientId : String
  paneId : String
  sessionId : String
  windowId : String
  deriving DecidableEq, Repr

/-- Reason a client was placed on `detached_clients` (`src/mux/types.zig:DetachReason`). -/
inductive DetachReason where
  | remoteDetach
  | paneRemoved
  deriving DecidableEq, Repr

structure DetachedEntry where
  clientId : String
  reason : DetachReason
  deriving DecidableEq, Repr

/-- Abstract state of `mux.Manager`'s pane graph and attached client table. -/
structure MuxState where
  panes : List PaneEntry
  clients : List ClientEntry
  detached : List DetachedEntry
  deriving DecidableEq, Repr

/-- Structural integrity invariant matching `src/mux/invariants.zig:checkInvariants`:
    1. Every attached client points to an existing live pane with matching session & window IDs.
    2. All attached client IDs are pairwise distinct. -/
structure MuxValid (m : MuxState) : Prop where
  no_dangling_clients :
    ∀ c ∈ m.clients, ∃ p ∈ m.panes,
      p.paneId = c.paneId ∧ p.sessionId = c.sessionId ∧ p.windowId = c.windowId
  unique_client_ids :
    (m.clients.map ClientEntry.clientId).Nodup

/-- Lookup a pane by `paneId`. -/
def MuxState.findPane (m : MuxState) (paneId : String) : Option PaneEntry :=
  m.panes.find? (fun p => p.paneId == paneId)

/-- Attach a new client `cid` to `paneId` (no-op if `paneId` does not exist or `cid` exists). -/
def MuxState.attachClient (m : MuxState) (cid paneId : String) : MuxState :=
  if m.clients.any (fun c => c.clientId == cid) then
    m
  else
    match m.findPane paneId with
    | none => m
    | some p =>
        let c : ClientEntry :=
          { clientId := cid
          , paneId := p.paneId
          , sessionId := p.sessionId
          , windowId := p.windowId
          }
        { m with clients := c :: m.clients }

/-- Detach `cid` with optional `reason`:
    - `none` (owner detach): removes client without appending to `detached`.
    - `some r` (remote detach): removes client and records `(cid, r)` in `detached`. -/
def MuxState.detachClient (m : MuxState) (cid : String) (reason : Option DetachReason) : MuxState :=
  if m.clients.any (fun c => c.clientId == cid) then
    let clients' := m.clients.filter (fun c => c.clientId != cid)
    let detached' := match reason with
      | none => m.detached
      | some r => m.detached ++ [{ clientId := cid, reason := r }]
    { m with clients := clients', detached := detached' }
  else
    m

/-- Atomically switch an existing client `cid` to another live pane `targetPaneId`. -/
def MuxState.switchClient (m : MuxState) (cid targetPaneId : String) : MuxState :=
  match m.findPane targetPaneId with
  | none => m
  | some p =>
      let clients' := m.clients.map (fun c =>
        if c.clientId == cid then
          { c with paneId := p.paneId, sessionId := p.sessionId, windowId := p.windowId }
        else
          c)
      { m with clients := clients' }

/-- Remove `paneId` and prune all clients attached to it (recording `.paneRemoved`). -/
def MuxState.removePane (m : MuxState) (paneId : String) : MuxState :=
  let panes' := m.panes.filter (fun p => p.paneId != paneId)
  let pruned := m.clients.filter (fun c => c.paneId == paneId)
  let clients' := m.clients.filter (fun c => c.paneId != paneId)
  let detached' := m.detached ++ pruned.map (fun c => { clientId := c.clientId, reason := .paneRemoved })
  { panes := panes', clients := clients', detached := detached' }

private theorem nodup_map_filter {α β : Type} (f : α → β) (p : α → Bool) (xs : List α)
    (h : (xs.map f).Nodup) : ((xs.filter p).map f).Nodup := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
      simp only [List.map_cons, List.nodup_cons] at h
      obtain ⟨hNotMem, hTail⟩ := h
      simp only [List.filter_cons]
      split
      · simp only [List.map_cons, List.nodup_cons]
        refine ⟨?_, ih hTail⟩
        intro hIn
        rw [List.mem_map] at hIn
        obtain ⟨y, hyFilt, hyEq⟩ := hIn
        have hyMem : y ∈ xs := (List.mem_filter.mp hyFilt).1
        exact hNotMem (List.mem_map.mpr ⟨y, hyMem, hyEq⟩)
      · exact ih hTail

/-- Attaching a client preserves `MuxValid` (never creates a dangling or duplicate client). -/
theorem attachClient_preserves_valid (m : MuxState) (cid paneId : String) (h : MuxValid m) :
    MuxValid (m.attachClient cid paneId) := by
  unfold MuxState.attachClient
  split
  · exact h
  · rename_i hNotDup
    cases hFind : m.findPane paneId with
    | none => exact h
    | some p =>
        have hpMem : p ∈ m.panes := List.mem_of_find?_eq_some hFind
        refine ⟨?_, ?_⟩
        · intro c hc
          simp only [List.mem_cons] at hc
          rcases hc with rfl | hOld
          · exact ⟨p, hpMem, rfl, rfl, rfl⟩
          · exact h.no_dangling_clients c hOld
        · simp only [List.map_cons, List.nodup_cons]
          refine ⟨?_, h.unique_client_ids⟩
          intro hIn
          rw [List.mem_map] at hIn
          obtain ⟨c, hcMem, hcEq⟩ := hIn
          have hAny : m.clients.any (fun x => x.clientId == cid) = true :=
            List.any_eq_true.mpr ⟨c, hcMem, by simp [hcEq]⟩
          exact hNotDup hAny

/-- Detaching a client preserves `MuxValid` and guarantees `cid` is no longer attached. -/
theorem detachClient_preserves_valid_and_removes (m : MuxState) (cid : String)
    (reason : Option DetachReason) (h : MuxValid m) :
    MuxValid (m.detachClient cid reason) ∧
    ∀ c ∈ (m.detachClient cid reason).clients, c.clientId ≠ cid := by
  unfold MuxState.detachClient
  split
  · refine ⟨⟨?_, ?_⟩, ?_⟩
    · intro c hc
      exact h.no_dangling_clients c (List.mem_filter.mp hc).1
    · exact nodup_map_filter ClientEntry.clientId (fun c => c.clientId != cid) m.clients h.unique_client_ids
    · intro c hc
      have hNe := (List.mem_filter.mp hc).2
      simpa [bne_iff_ne] using hNe
  · rename_i hNotAny
    refine ⟨h, ?_⟩
    intro c hc hEq
    have hAny : m.clients.any (fun x => x.clientId == cid) = true :=
      List.any_eq_true.mpr ⟨c, hc, by simp [hEq]⟩
    exact hNotAny hAny

/-- Owner detach (`reason = none`) never pollutes the `detached` notification queue. -/
theorem owner_detach_leaves_detached_unchanged (m : MuxState) (cid : String) :
    (m.detachClient cid none).detached = m.detached := by
  unfold MuxState.detachClient
  split <;> rfl

private theorem detachClient_noop (m : MuxState) (cid : String) (r : Option DetachReason)
    (hNo : m.clients.any (fun c => c.clientId == cid) = false) :
    m.detachClient cid r = m := by
  unfold MuxState.detachClient
  rw [hNo]
  rfl

/-- Detaching the same client twice is idempotent: the second detach is a no-op. -/
theorem detachClient_idempotent (m : MuxState) (cid : String)
    (r1 r2 : Option DetachReason) (h : MuxValid m) :
    (m.detachClient cid r1).detachClient cid r2 = m.detachClient cid r1 := by
  have hGone := (detachClient_preserves_valid_and_removes m cid r1 h).2
  have hNoMatch : ((m.detachClient cid r1).clients.any (fun c => c.clientId == cid)) = false := by
    rw [Bool.eq_false_iff]
    intro hAny
    obtain ⟨c, hcMem, hcEq⟩ := List.any_eq_true.mp hAny
    exact hGone c hcMem (eq_of_beq hcEq)
  exact detachClient_noop (m.detachClient cid r1) cid r2 hNoMatch

/-- Switching a client to any existing pane preserves `MuxValid` (including unique client IDs). -/
theorem switchClient_preserves_valid (m : MuxState) (cid targetPaneId : String) (h : MuxValid m) :
    MuxValid (m.switchClient cid targetPaneId) := by
  unfold MuxState.switchClient
  cases hFind : m.findPane targetPaneId with
  | none => exact h
  | some p =>
      have hpMem : p ∈ m.panes := List.mem_of_find?_eq_some hFind
      refine ⟨?_, ?_⟩
      · intro c hc
        dsimp only at hc ⊢
        rw [List.mem_map] at hc
        obtain ⟨orig, hOrigMem, rfl⟩ := hc
        by_cases hEq : (orig.clientId == cid) = true
        · simp only [hEq, ↓reduceIte]
          exact ⟨p, hpMem, rfl, rfl, rfl⟩
        · simp only [hEq]
          exact h.no_dangling_clients orig hOrigMem
      · dsimp only
        have hIdsSame :
            (m.clients.map (fun c =>
              if c.clientId == cid then
                { c with paneId := p.paneId, sessionId := p.sessionId, windowId := p.windowId }
              else c)).map ClientEntry.clientId =
            m.clients.map ClientEntry.clientId := by
          rw [List.map_map]
          apply List.map_congr_left
          intro c _
          dsimp [Function.comp]
          split <;> rfl
        rw [hIdsSame]
        exact h.unique_client_ids

/-- Removing a pane prunes every client attached to it, leaving zero dangling clients
    and preserving `MuxValid`. -/
theorem removePane_preserves_valid (m : MuxState) (paneId : String) (h : MuxValid m) :
    MuxValid (m.removePane paneId) ∧
    ∀ c ∈ (m.removePane paneId).clients, c.paneId ≠ paneId := by
  unfold MuxState.removePane
  refine ⟨⟨?_, ?_⟩, ?_⟩
  · intro c hc
    obtain ⟨hcMem, hcNe⟩ := List.mem_filter.mp hc
    obtain ⟨p, hpMem, hpId, hpSess, hpWin⟩ := h.no_dangling_clients c hcMem
    refine ⟨p, List.mem_filter.mpr ⟨hpMem, ?_⟩, hpId, hpSess, hpWin⟩
    simpa [hpId] using hcNe
  · exact nodup_map_filter ClientEntry.clientId (fun c => c.paneId != paneId) m.clients h.unique_client_ids
  · intro c hc
    have hNe := (List.mem_filter.mp hc).2
    simpa [bne_iff_ne] using hNe

end ZmuxFormal

import Zmux.RingData

/-!
Physical slices returned by `RingView.spans` in `src/buffer/capture.zig`.
The final theorem connects physical writes to logical reads for an arbitrary
stream and sequence of append lengths.
-/
namespace Zmux.Spans
open ZmuxFormal Zmux.RingData

structure Parts where
  firstStart : Nat
  firstLen : Nat
  secondStart : Nat
  secondLen : Nat

/-- Positions of empty spans are immaterial. -/
def spans (r : RingState) (fromIdx : Nat) : Parts :=
  let first := min r.len (r.cap - r.start)
  if fromIdx ≥ first then
    ⟨0, 0, fromIdx - first, r.len - first - (fromIdx - first)⟩
  else
    ⟨r.start + fromIdx, first - fromIdx, 0, r.len - first⟩

/-- Source of byte `i` in the concatenation of the two spans. -/
def Parts.index (p : Parts) (i : Nat) : Nat :=
  if i < p.firstLen then p.firstStart + i else p.secondStart + (i - p.firstLen)

/-- Both slices fit in storage and together have exactly the requested length. -/
theorem spans_bounds (r : RingState) (valid : RingValid r) (k : Nat) (hk : k ≤ r.len) :
    let p := spans r k
    p.firstStart + p.firstLen ≤ r.cap ∧ p.secondStart + p.secondLen ≤ r.cap ∧
      p.firstLen + p.secondLen = r.len - k := by
  have := valid.start_lt_cap
  have := valid.len_le_cap
  simp only [spans]
  split <;> simp only <;> omega

/-- No gaps or reordering, even if the first retained byte has already wrapped. -/
theorem spans_index (r : RingState) (valid : RingValid r) (k i : Nat) (hi : i < r.len - k) :
    (spans r k).index i = (r.start + k + i) % r.cap := by
  have := valid.start_lt_cap
  have := valid.len_le_cap
  rw [← wrap_mod _ _ (by omega)]
  simp only [Parts.index, spans, wrap]
  split <;> simp only <;> split <;> split <;> omega

/-- Independent of chunk boundaries, the ring ends at the total stream length. -/
theorem trace_length (r : RingState) (chunks : List Nat) :
    (r.appendMany chunks).endOffset = r.endOffset + chunks.sum := by
  induction chunks generalizing r with
  | nil => rfl
  | cons n rest ih =>
    have step : (r.append n).endOffset = r.endOffset + n := by
      by_cases hn : n = 0
      · simp [RingState.endOffset, RingState.append, hn]
      · simp [RingState.endOffset, RingState.append, hn]
        split <;> rfl
    change ((r.append n).appendMany rest).endOffset = _
    rw [ih, step, List.sum_cons, Nat.add_assoc]

/-- Every tail byte is exactly the byte at its absolute stream offset after
arbitrary chunks. Initial storage contents and chunk boundaries do not matter. -/
theorem tail_bytes (cap limit : Nat) (chunks : List Nat) (initial stream : Bytes) :
    let r := (RingState.init cap).appendMany chunks
    let data := replay (RingState.init cap) initial stream chunks
    let n := min r.len limit
    let p := spans r (r.len - n)
    p.firstLen + p.secondLen = n ∧
      ∀ i < n, data (p.index i) = stream (chunks.sum - n + i) := by
  let r := (RingState.init cap).appendMany chunks
  let data := replay (RingState.init cap) initial stream chunks
  let n := min r.len limit
  have valid : RingValid r := (ring_appendMany_invariants _ chunks (ring_init_valid cap)).1
  have ok : Matches r data stream :=
    replay_matches _ initial stream chunks (ring_init_valid cap) (by intro i hi; simp [RingState.init] at hi)
  have total : r.totalAppended = chunks.sum := by
    simpa [r, RingState.endOffset, RingState.init] using trace_length (RingState.init cap) chunks
  have bound := spans_bounds r valid (r.len - n) (by omega)
  have size : r.len - (r.len - n) = n := by unfold n; omega
  refine ⟨bound.2.2.trans size, ?_⟩
  intro i hi
  change i < n at hi
  have hl := valid.len_le_cap
  have hs := valid.start_lt_cap
  have ht := valid.len_eq_min
  change r.len = min r.totalAppended r.cap at ht
  have index := spans_index r valid (r.len - n) i (by omega)
  rw [Nat.add_assoc, ← wrap_mod _ _ (by omega)] at index
  change data ((spans r (r.len - n)).index i) = stream (chunks.sum - n + i)
  rw [index, ok _ (by omega)]
  congr 1
  unfold RingState.startOffset
  omega

end Zmux.Spans

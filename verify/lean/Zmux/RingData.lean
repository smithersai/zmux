import ZmuxFormal

/-!
Contents of the scrollback ring in `src/buffer.zig`. The stream supplies an
arbitrary byte at each absolute offset. Capacities are effective capacities
after clamping and arithmetic assumes the stream counter has not overflowed.
-/
namespace Zmux.RingData
open ZmuxFormal

abbrev Bytes := Nat → UInt8

/-- Both Zig index increments need at most one subtraction. -/
def wrap (cap x : Nat) := if x ≥ cap then x - cap else x

theorem wrap_mod (cap x : Nat) (hx : x < cap + cap) : wrap cap x = x % cap := by
  unfold wrap
  split
  · rw [Nat.mod_eq_sub_mod (by omega), Nat.mod_eq_of_lt (by omega)]
  · exact (Nat.mod_eq_of_lt (by omega)).symm

/-- The two writes used when a chunk is smaller than the capacity. The write
begins after the retained prefix, and any remainder starts at physical slot 0. -/
def copyChunk (cap start kept n : Nat) (old chunk : Bytes) (slot : Nat) : UInt8 :=
  let pos := wrap cap (start + kept)
  let first := min n (cap - pos)
  if pos ≤ slot ∧ slot < pos + first then chunk (slot - pos)
  else if slot < n - first then chunk (first + slot)
  else old slot

/-- Writes leave every retained slot unchanged and copy each new byte in order. -/
theorem copyChunk_read (cap start kept n i : Nat) (old chunk : Bytes)
    (hs : start < cap) (hfit : kept + n ≤ cap) (hi : i < kept + n) :
    copyChunk cap start kept n old chunk (wrap cap (start + i)) =
      if i < kept then old (wrap cap (start + i)) else chunk (i - kept) := by
  by_cases a : start + kept ≥ cap <;> by_cases b : start + i ≥ cap <;>
    simp only [copyChunk, wrap, a, b, ↓reduceIte] <;>
    split <;> split <;> try split
  all_goals first | rfl | omega | congr 1 <;> omega

/-- Every retained logical position refers to the corresponding stream byte. -/
def Matches (r : RingState) (data stream : Bytes) : Prop :=
  ∀ i < r.len, data (wrap r.cap (r.start + i)) = stream (r.startOffset + i)

/-- Physical contents after appending `n` bytes beginning at `r.endOffset`. -/
def appendBytes (r : RingState) (data stream : Bytes) (n : Nat) : Bytes :=
  if n == 0 then data
  else if n ≥ r.cap then fun i => stream (r.endOffset + (n - r.cap) + i)
  else
    let overflow := r.len + n - r.cap
    copyChunk r.cap (r.append n).start (r.len - overflow) n data (fun i => stream (r.endOffset + i))

theorem append_matches (r : RingState) (data stream : Bytes) (n : Nat)
    (valid : RingValid r) (ok : Matches r data stream) :
    Matches (r.append n) (appendBytes r data stream n) stream := by
  have hs := valid.start_lt_cap
  have hl := valid.len_le_cap
  have ht := valid.len_eq_min
  change r.len = min r.totalAppended r.cap at ht
  by_cases hn : n = 0
  · simpa [hn, RingState.append, appendBytes] using ok
  have hne : (n == 0) = false := by simp [hn]
  by_cases big : n ≥ r.cap
  · intro i hi
    simp only [RingState.append, appendBytes, hne, big, ↓reduceIte, Bool.false_eq_true,
      RingState.startOffset, RingState.endOffset, Nat.zero_add] at hi ⊢
    rw [wrap, ite_eq_right (by omega)]
    congr 1
    omega
  let evict := r.len + n - r.cap
  let keep := r.len - evict
  have he : (if r.len + n > r.cap then r.len + n - r.cap else 0) = evict := by
    unfold evict
    split <;> omega
  have hstart : (r.append n).start = wrap r.cap (r.start + evict) := by
    simp [RingState.append, hn, big, he, wrap]
  have hlen : (r.append n).len = keep + n := by
    simp [RingState.append, hn, big, he, keep]
  have hcap : (r.append n).cap = r.cap := by simp [RingState.append, hn, big]
  have hend : (r.append n).totalAppended = r.endOffset + n := by
    simp [RingState.append, RingState.endOffset, hn, big]
  have hfit : keep + n ≤ r.cap := by unfold keep evict; omega
  have hpos := (ring_append_valid r n valid).start_lt_cap
  rw [hcap] at hpos
  intro i hi
  rw [hlen] at hi
  simp only [appendBytes, hne, Bool.false_eq_true, big, ↓reduceIte, hcap]
  rw [copyChunk_read _ _ _ _ _ _ _ hpos hfit hi]
  split
  · have old := ok (evict + i) (by unfold keep evict at *; omega)
    have addr : wrap r.cap ((r.append n).start + i) = wrap r.cap (r.start + (evict + i)) := by
      rw [hstart]
      unfold keep evict at *
      simp only [wrap]
      split <;> split <;> split <;> omega
    rw [addr, old]
    congr 1
    unfold RingState.startOffset
    rw [hend, hlen]
    unfold RingState.endOffset keep evict
    omega
  · congr 1
    unfold RingState.startOffset
    rw [hend, hlen]
    unfold RingState.endOffset keep evict
    omega

/-- Replay the same logical chunks, preserving the state of the physical slots. -/
def replay (r : RingState) (data stream : Bytes) : List Nat → Bytes
  | [] => data
  | n :: rest => replay (r.append n) (appendBytes r data stream n) stream rest

theorem replay_matches (r : RingState) (data stream : Bytes) (chunks : List Nat)
    (valid : RingValid r) (ok : Matches r data stream) :
    Matches (r.appendMany chunks) (replay r data stream chunks) stream := by
  induction chunks generalizing r data with
  | nil => exact ok
  | cons n rest ih =>
    exact ih _ _ (ring_append_valid _ _ valid) (append_matches r data stream n valid ok)

end Zmux.RingData

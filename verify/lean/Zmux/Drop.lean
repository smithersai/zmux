import Std

/-!
Pane loss accounting in src/server/conn_queue.zig. Events are newest first,
so recursion processes the older events before the newest. A zero summary
represents an empty history for arithmetic only. Presence and FIFO order
are checked separately by the Zig test. Nat models non-overflowing u64 sums.
-/

namespace Zmux.Drop

structure Loss where
  generation : Nat
  bytes : Nat
  offset : Nat

def record (s e : Loss) : Loss :=
  if e.generation < s.generation then s
  else if s.generation < e.generation then e
  else ⟨s.generation, s.bytes + e.bytes, max s.offset e.offset⟩

def pending : List Loss → Loss
  | [] => ⟨0, 0, 0⟩
  | e :: es => record (pending es) e

def peak : List Loss → Nat
  | [] => 0
  | e :: es => max e.generation (peak es)

/-- Independent scan for the sum of bytes and greatest end offset at g. -/
def totals (g : Nat) : List Loss → Nat × Nat
  | [] => (0, 0)
  | e :: es =>
    if e.generation = g then
      ((totals g es).1 + e.bytes, max (totals g es).2 e.offset)
    else totals g es

private theorem above_peak (g : Nat) (es : List Loss) (h : peak es < g) :
    totals g es = (0, 0) := by
  induction es with
  | nil => rfl
  | cons e es ih =>
    rw [peak] at h
    have he : e.generation < g := Nat.lt_of_le_of_lt (Nat.le_max_left _ _) h
    have hs : peak es < g := Nat.lt_of_le_of_lt (Nat.le_max_right _ _) h
    simp [totals, Nat.ne_of_lt he, ih hs]

theorem exact_notice (es : List Loss) :
    pending es = ⟨peak es, (totals (peak es) es).1, (totals (peak es) es).2⟩ := by
  induction es with
  | nil => rfl
  | cons e es ih =>
    rw [pending, ih, peak]
    by_cases stale : e.generation < peak es
    · rw [Nat.max_eq_right (Nat.le_of_lt stale)]
      simp [record, totals, stale, Nat.ne_of_lt stale]
    by_cases newer : peak es < e.generation
    · rw [Nat.max_eq_left (Nat.le_of_lt newer)]
      simp [record, totals, stale, newer, above_peak _ _ newer]
    have same : e.generation = peak es := by omega
    simp [record, totals, same]

abbrev Events := List (String × Loss)

def history (pane : String) : Events → List Loss
  | [] => []
  | (p, e) :: es => if p = pane then e :: history pane es else history pane es

/-- Removing the oldest pending pane clears exactly its own history. -/
theorem pop_history (removed pane : String) (es : Events) :
    history pane (es.filter fun e => e.1 != removed) =
      if pane = removed then [] else history pane es := by
  induction es with
  | nil => simp [history]
  | cons e es ih =>
    obtain ⟨p, loss⟩ := e
    by_cases hr : p = removed
    · subst p
      by_cases hp : pane = removed
      · subst pane
        simp [ih]
      · simp [history, ih, hp, Ne.symm hp]
    · by_cases hp : pane = removed
      · subst pane
        simp [history, ih, hr]
      · simp [history, ih, hr, hp]

end Zmux.Drop

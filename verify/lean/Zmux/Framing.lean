namespace Zmux.Framing

/-- The two short-circuited length checks in LineReader.nextBufferedLineAlloc. -/
def accepts (pending chunk limit : Nat) : Prop :=
  pending ≤ limit ∧ chunk ≤ limit - pending

theorem accepts_exactly (pending chunk limit : Nat) :
    accepts pending chunk limit ↔ pending + chunk ≤ limit := by
  unfold accepts
  omega

example : accepts 4095 1 4096 := by constructor <;> decide
example : ¬ accepts 4096 1 4096 := by
  rw [accepts_exactly]
  decide

end Zmux.Framing

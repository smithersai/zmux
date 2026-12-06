namespace Zmux.Reap

/-- Outer option records collection. Inner option holds the optional wait status. -/
abbrev State := Option (Option UInt32)

def refresh (state observed : State) : State :=
  match state with
  | none => observed
  | some status => some status

theorem status_stable (status : Option UInt32) (observations : List State) :
    observations.foldl refresh (some status) = some status := by
  induction observations with
  | nil => rfl
  | cons _ _ ih => exact ih

example : [none, some none, some (some 7)].foldl refresh none = some none := by decide

end Zmux.Reap

namespace Zmux.Reap

/-- Under wait_mutex an absent descriptor models the -1 sentinel in Pty.close. -/
structure Descriptors where
  master : Option Nat
  pidfd : Option Nat

def close (fds : Descriptors) : Descriptors × List Nat :=
  (⟨none, none⟩, fds.master.toList ++ fds.pidfd.toList)

theorem repeated_close_emits_nothing (fds : Descriptors) :
    (close (close fds).1).2 = [] := rfl

example : (close ⟨some 0, some 5⟩).2 = [0, 5] := rfl

end Zmux.Reap

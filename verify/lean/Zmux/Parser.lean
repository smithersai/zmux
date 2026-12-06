namespace Zmux.Parser

/-- CSI parameter storage in Parser.pushParam and the reset at CSI entry. -/
inductive Event where
  | reset | push

def step (count : Nat) : Event → Nat
  | .reset => 0
  | .push => if count < 16 then count + 1 else count

theorem trace_bounded (events : List Event) (count : Nat) (h : count ≤ 16) :
    events.foldl step count ≤ 16 := by
  induction events generalizing count with
  | nil => exact h
  | cons e es ih =>
    apply ih
    cases e with
    | reset => simp [step]
    | push =>
      simp only [step]
      split <;> omega

example : [Event.push, .push, .reset, .push].foldl step 15 = 1 := by decide

end Zmux.Parser

namespace Zmux.Parser

inductive Recovery where
  | ground | escape | ignoring
  deriving DecidableEq

/-- CSI ignore recovery in Parser.step, including the global CAN, SUB and ESC cases. -/
def recover (byte : Nat) : Recovery :=
  if byte = 0x18 ∨ byte = 0x1a then .ground
  else if byte = 0x1b then .escape
  else if 0x40 ≤ byte ∧ byte ≤ 0x7e then .ground
  else .ignoring

theorem ground_iff (byte : Nat) :
    recover byte = .ground ↔ byte = 0x18 ∨ byte = 0x1a ∨ (0x40 ≤ byte ∧ byte ≤ 0x7e) := by
  unfold recover
  split <;> rename_i h
  · rcases h with rfl | rfl <;> decide
  · split <;> rename_i esc
    · subst byte
      decide
    · split <;> simp_all

example : recover 0x30 = .ignoring ∧ recover 0x40 = .ground := by decide

end Zmux.Parser

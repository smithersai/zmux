import Zmux.Layout
open Zmux.Layout

def render : Tree → String
  | .leaf p => toString p
  | .split i a f s => s!"({i}/{a} {render f} {render s})"

/-- Apply `kind target` pairs. Kinds 0 and 1 split on that axis and kind 2 removes. -/
def run (t : Tree) (step : Nat) (results : String) : List Nat → String
  | kind :: target :: rest =>
    let next := if kind < 2 then t.replace target kind step step else
      match t.remove target with
      | .notFound => none
      | .selfIsTarget => some t
      | .removed t' => some t'
    run (next.getD t) (step + 1) (results ++ if next.isSome then "1" else "0") rest
  | _ => s!"{results} {render t}"

def main : IO Unit := do
  let stdin ← IO.getStdin
  repeat
    let line ← stdin.getLine
    if line.isEmpty then break
    let some ops := (line.trimAscii.toString.splitOn " ").mapM String.toNat?
      | throw (IO.userError "invalid layout trace")
    IO.println (run (.leaf 0) 1 "" ops)

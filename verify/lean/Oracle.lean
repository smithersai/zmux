import ZmuxFormal

/-- Input lines contain a capacity followed by append lengths. -/
def main : IO Unit := do
  let stdin ← IO.getStdin
  let stdout ← IO.getStdout
  repeat
    let line ← stdin.getLine
    if line.isEmpty then break
    let values := (line.trimAscii.toString.splitOn " ").mapM String.toNat?
    let some (cap :: chunks) := values | throw (IO.userError "invalid ring trace")
    let state := (ZmuxFormal.RingState.init cap).appendMany chunks
    stdout.putStrLn s!"{state.start} {state.len} {state.startOffset} {state.endOffset}"

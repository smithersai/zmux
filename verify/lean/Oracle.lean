import Zmux.Spans

/-- Input lines contain the capacity, tail byte limit, byte pattern and append lengths.
Replay writes and report each tail byte and its physical source. -/
def main : IO Unit := do
  let stdin ← IO.getStdin
  let stdout ← IO.getStdout
  repeat
    let line ← stdin.getLine
    if line.isEmpty then break
    let values := (line.trimAscii.toString.splitOn " ").mapM String.toNat?
    let some (cap :: limit :: seed :: stride :: chunks) := values | throw (IO.userError "invalid ring trace")
    let stream := fun (i : Nat) => (seed + stride * i).toUInt8
    let data := Zmux.RingData.replay (ZmuxFormal.RingState.init cap) (fun _ => 0) stream chunks
    let r := (ZmuxFormal.RingState.init cap).appendMany chunks
    let n := min r.len limit
    let p := Zmux.Spans.spans r (r.len - n)
    let indices := (List.range n).map p.index
    let bytes := indices.map fun i => toString (data i)
    stdout.putStrLn <| String.intercalate " "
      ([toString r.start, toString r.len, toString r.startOffset, toString r.endOffset,
        toString (r.endOffset - n), toString r.endOffset, toString p.firstLen, toString p.secondLen] ++ indices.map toString ++ bytes)

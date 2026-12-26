/** Numbered pseudo-random log lines, or a short repeating pattern. */
export function workload(bytes, seed, period = 0) {
  if (period > 0) return Buffer.alloc(bytes, "x".repeat(period - 1) + "\n")
  const lines = []
  let state = (seed >>> 0) || 1
  for (let size = 0, n = 0; size < bytes; n += 1) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    const line = `${n} \x1b[32mok\x1b[0m step-${(state >>> 0).toString(36)} caf\u00e9 ${"#".repeat(n % 40)}\n`
    lines.push(line)
    size += Buffer.byteLength(line)
  }
  return Buffer.from(lines.join("")).subarray(0, bytes)
}

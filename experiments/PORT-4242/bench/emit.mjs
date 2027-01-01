// Deterministic pane workload: node emit.mjs <bytes> <bytesPerSecond> <seed> [period]
import { workload } from "./workload.mjs"

const [bytes, rate, seed, period] = process.argv.slice(2).map(Number)
const data = workload(bytes, seed, period)
const step = rate > 0 ? Math.max(1, Math.floor(rate / 100)) : 64 * 1024
const began = Date.now()
for (let sent = 0; sent < data.length; ) {
  const due = rate > 0 ? ((Date.now() - began) / 1000) * rate : Infinity
  if (sent < due) {
    const part = data.subarray(sent, sent + step)
    await new Promise((done) => process.stdout.write(part, done))
    sent += part.length
  } else await new Promise((done) => setTimeout(done, 5))
}

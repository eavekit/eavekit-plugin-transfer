// 传输计时：已用时间、速度（平滑过，不会一秒一跳）、平均速度、预计剩余时间。
// 用法：const stop = meter(obj)；obj 要有 done（已传字节）和 total（总字节，可选）；结束时调用 stop()。
// 每秒更新 obj.elapsed（秒）、obj.speed（字节/秒）、obj.avg、obj.eta（秒，算不出来时为 0）。
export function meter(obj, totalKey = 'total') {
  const start = Date.now()
  let last = obj.done || 0
  const base = last // 续传时从已有的字节开始，平均速度只算这一轮传的
  let t = start
  let ema = 0
  obj.startedAt = start
  obj.elapsed = 0
  obj.speed = 0
  obj.avg = 0
  obj.eta = 0
  const tick = () => {
    const now = Date.now()
    const inst = ((obj.done - last) * 1000) / Math.max(1, now - t)
    ema = ema ? ema * 0.7 + inst * 0.3 : inst
    last = obj.done
    t = now
    obj.elapsed = (now - start) / 1000
    obj.speed = ema
    obj.avg = obj.elapsed > 0 ? (obj.done - base) / obj.elapsed : 0
    const total = obj[totalKey] || 0
    // 剩余时间：近期速度和平均速度取中间，抖动小一些
    const rate = ema && obj.avg ? (ema + obj.avg) / 2 : ema || obj.avg
    obj.eta = total && rate > 0 && obj.done < total ? (total - obj.done) / rate : 0
  }
  const timer = setInterval(tick, 1000)
  return () => {
    clearInterval(timer)
    obj.elapsed = (Date.now() - start) / 1000
    obj.avg = obj.elapsed > 0 ? (obj.done - base) / obj.elapsed : 0
    obj.speed = 0
    obj.eta = 0
  }
}

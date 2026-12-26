// 站点的钟。写给人看的日期按站点的时区，不跟着各台设备走
let offset = null // 比 UTC 早多少分钟，报到时后端给。没给就用设备自己的

export const setOffset = minutes => { offset = Number.isFinite(minutes) ? minutes : null }

const two = n => String(n).padStart(2, '0')
/** 毫秒 → 「2026-12-26 08:05」 */
export const stamp = t => {
  const d = new Date(t + (offset ?? -new Date(t).getTimezoneOffset()) * 6e4)
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`
}

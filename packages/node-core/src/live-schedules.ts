import type { ProviderEvent } from '@abele/provider-contract'

export type Schedule = {
  call: string
  id?: string
  /** When a one-shot schedule fires; absent for a recurring one, which only a deletion ends. */
  due?: number
  /** The turn it started is running. */
  fired?: true
}
/** What a session's own schedules keep of it: they hold its process while one may still fire. */
export interface Scheduling {
  turn?: { trigger: string }
  crons: number
  /** What is known of the schedules in `crons`; one without an entry counts until it is deleted. */
  schedules?: Schedule[]
  /** Deletions asked for and not answered yet: the call and the schedule it names. */
  unscheduling?: { call: string; id: string }[]
  wakeUntil: number
}
/** The CLI may fire a one-shot schedule up to this much before its time. */
const CRON_EARLY_MS = 90_000
/** Values one cron field allows, or undefined when it is not understood. */
const cronField = (field: string, min: number, max: number) => {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const m = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (!m) return
    const from = m[1] === undefined ? min : Number(m[1])
    const to = m[2] !== undefined ? Number(m[2]) : m[1] === undefined || m[3] ? max : from
    const step = Number(m[3] ?? 1)
    if (from < min || to > max || from > to || !step) return
    for (let v = from; v <= to; v += step) values.add(v)
  }
  return values
}
/** The first local minute after `now` a cron expression names, within a year. */
const cronNext = (expression: unknown, now: number) => {
  const fields = typeof expression === 'string' ? expression.trim().split(/\s+/) : []
  if (fields.length !== 5) return
  const [minutes, hours, days, months, weekdays] = [
    cronField(fields[0]!, 0, 59),
    cronField(fields[1]!, 0, 23),
    cronField(fields[2]!, 1, 31),
    cronField(fields[3]!, 1, 12),
    cronField(fields[4]!, 0, 7),
  ]
  if (!minutes || !hours || !days || !months || !weekdays) return
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  for (let n = 0; n <= 366; n++, day.setDate(day.getDate() + 1)) {
    const inMonth = days.has(day.getDate())
    const inWeek = weekdays.has(day.getDay()) || (day.getDay() === 0 && weekdays.has(7))
    // Cron takes either day when both are restricted.
    const either = fields[2] !== '*' && fields[4] !== '*'
    if (!months.has(day.getMonth() + 1) || !(either ? inMonth || inWeek : inMonth && inWeek))
      continue
    for (const hour of [...hours].sort((a, b) => a - b))
      for (const minute of [...minutes].sort((a, b) => a - b)) {
        const at = new Date(day)
        at.setHours(hour, minute)
        if (at.getTime() > now) return at.getTime()
      }
  }
  return
}
/** A schedule counts from the call on, so that nothing ends the process before the answer. */
export function scheduleAsked(slot: Scheduling, d: ProviderEvent['data']) {
  const call = typeof d.tool_use_id === 'string' ? d.tool_use_id : undefined
  const input = (d.input ?? {}) as Record<string, unknown>
  if (d.name === 'CronCreate') {
    slot.crons++
    const due = input.recurring === false ? cronNext(input.cron, Date.now()) : undefined
    if (call) (slot.schedules ??= []).push({ call, ...(due === undefined ? {} : { due }) })
  }
  if (d.name === 'CronDelete' && call)
    (slot.unscheduling ??= []).push({ call, id: String(input.id ?? '') })
}
export function scheduleAnswered(slot: Scheduling, d: ProviderEvent['data']) {
  const schedule = slot.schedules?.find((s) => s.call === d.tool_use_id)
  if (schedule) {
    if (d.is_error) unschedule(slot, schedule)
    else {
      const text = typeof d.content === 'string' ? d.content : JSON.stringify(d.content ?? '')
      schedule.id = /\b[0-9a-f]{8}\b/.exec(text)?.[0]
    }
    return true
  }
  const deletion = slot.unscheduling?.find((u) => u.call === d.tool_use_id)
  if (!deletion) return false
  slot.unscheduling = slot.unscheduling!.filter((u) => u !== deletion)
  // One already counted out, as fired, is not subtracted twice.
  if (!d.is_error) {
    const known = slot.schedules?.find((s) => s.id === deletion.id)
    if (known || slot.crons > (slot.schedules?.length ?? 0)) unschedule(slot, known)
  }
  return true
}
/** A turn nobody asked for, at or after its time, is a one-shot schedule firing: it is over.
 * Without such a turn it still counts, since a machine that slept fires it later. */
export function scheduleFired(slot: Scheduling) {
  if (!['command', 'unknown'].includes(slot.turn!.trigger)) return
  const now = Date.now()
  const due = (slot.schedules ?? [])
    .filter((s) => s.due !== undefined && now >= s.due - CRON_EARLY_MS)
    .sort((a, b) => a.due! - b.due!)[0]
  if (due) due.fired = true
}
export function scheduleEnded(slot: Scheduling) {
  const fired = slot.schedules?.find((s) => s.fired)
  if (!fired) return
  unschedule(slot, fired)
  // Had the turn been something else, the schedule would fire within moments of its end.
  slot.wakeUntil = Math.max(slot.wakeUntil, Date.now() + 60_000)
}
function unschedule(slot: Scheduling, schedule?: Schedule) {
  slot.crons = Math.max(0, slot.crons - 1)
  if (schedule) slot.schedules = slot.schedules!.filter((s) => s !== schedule)
}

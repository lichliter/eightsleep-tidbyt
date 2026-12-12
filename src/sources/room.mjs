// Both sources use explicit units. Bed levels and overnight averages are never
// proxies for a current room reading.
export function roomDegrees(reading) {
  if (!reading || typeof reading !== 'object' || Object.keys(reading).length !== 1) return null;
  const { temperatureC, temperatureF } = reading;
  if ((temperatureC === undefined) === (temperatureF === undefined)) return null;
  const value = temperatureC ?? temperatureF;
  if (!Number.isFinite(value)) return null;
  const f = temperatureC === undefined ? value : value * 9 / 5 + 32;
  return f >= 32 && f <= 122 ? Math.round(f) : null;
}

export function freshRoom(sample, now, maxAgeMs) {
  if (!sample) return null;
  const age = now - sample.time;
  return age >= 0 && age < maxAgeMs ? sample.tempF : null;
}

export function latestRoom(trends, now) {
  let latest = null;
  for (const day of trends.days ?? []) {
    for (const session of day?.sessions ?? []) {
      for (const point of session?.timeseries?.tempRoomC ?? []) {
        if (!Array.isArray(point)) continue;
        const [timestamp, value] = point;
        if (typeof timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:?\d\d)$/.test(timestamp)) continue;
        const time = Date.parse(timestamp);
        if (!Number.isFinite(time) || time > now || (latest && time <= latest.time)) continue;
        const temperatureC = typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
        const tempF = roomDegrees({ temperatureC });
        if (tempF != null) latest = { time, tempF };
      }
    }
  }
  return latest;
}

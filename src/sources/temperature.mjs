// Calibration breakpoints from pyEight's RAW_TO_FAHRENHEIT_MAP, capped at 110°F.
// See THIRD_PARTY_NOTICES.md.
const calibration = [
  [-100,55], [-99,56], [-97,57], [-95,58], [-94,59], [-92,60], [-90,61],
  [-86,62], [-81,63], [-77,64], [-72,65], [-68,66], [-63,67], [-58,68],
  [-54,69], [-49,70], [-44,71], [-40,72], [-35,73], [-31,74], [-26,75],
  [-21,76], [-18,77], [-17,77], [-12,78], [-7,79], [-3,80], [1,81],
  [4,82], [7,83], [10,84], [14,85], [16,86], [17,86], [20,87], [23,88],
  [26,89], [29,90], [32,91], [35,92], [38,93], [41,94], [44,95],
  [48,96], [51,97], [54,98], [57,99], [60,100], [63,101], [66,102],
  [69,103], [72,104], [75,105], [78,106], [80,107], [81,107], [85,108],
  [88,109], [92,110], [100,110],
];

function number(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function level(...values) {
  for (const value of values) {
    const n = number(value);
    if (n !== null && n >= -100 && n <= 100) return n;
  }
  return null;
}

function interpolate(value, from, to) {
  for (const [i, point] of calibration.entries()) {
    if (point[from] === value) return point[to];
    if (point[from] > value && i > 0) {
      const prev = calibration[i - 1];
      return prev[to] + (point[to] - prev[to]) * (value - prev[from]) / (point[from] - prev[from]);
    }
  }
  return null;
}

export function levelToF(value) {
  const raw = level(value);
  return raw === null ? null : interpolate(raw, 0, 1);
}

export function fahrenheitToLevel(value) {
  const f = number(value);
  if (f === null || f < 55 || f > 110) return null;
  return f === 110 ? 100 : interpolate(f, 1, 0);
}

export function levelToStep(value) {
  const raw = level(value);
  return raw === null ? null : Math.sign(raw) * Math.round(Math.abs(raw) / 10) || 0;
}

function degrees(f, c) {
  if (f !== null && f >= 0 && f < 200) return f;
  if (c === null) return null;
  const converted = c * 9 / 5 + 32;
  return converted >= 0 && converted < 200 ? converted : null;
}

function explicitDegrees(fields, target) {
  const stems = target ? ['targetTemp', 'targetTemperature', 'setPoint']
    : ['currentTemp', 'currentTemperature', 'bedTemp', 'bedTemperature', 'sensorTemp', 'temperature'];
  for (const obj of fields) {
    const nested = target ? obj?.targetTemperature ?? obj?.target : obj?.currentTemperature ?? obj?.current;
    const fNested = number(nested?.fahrenheit ?? nested?.temperatureF ?? nested?.tempF);
    const cNested = number(nested?.celsius ?? nested?.temperatureC ?? nested?.tempC);
    const nestedDegrees = degrees(fNested, cNested);
    if (nestedDegrees !== null) return nestedDegrees;
    for (const stem of stems) {
      const f = number(obj?.[stem + 'F']) ?? number(obj?.[stem + 'Fahrenheit']);
      const c = number(obj?.[stem + 'C']) ?? number(obj?.[stem + 'Celsius']);
      const value = degrees(f, c);
      if (value !== null) return value;
    }
  }
  return null;
}

const onStates = ['on', 'smart', 'manual', 'active', 'heating', 'cooling', 'neutral', 'warming', 'preheating'];
const offStates = ['off', 'standby', 'away', 'disabled'];
const stages = new Set(['awake', 'bedtime', 'initial', 'final', 'initialsleep', 'finalsleep',
  'bedtimelevel', 'initialsleeplevel', 'finalsleeplevel', 'deep', 'light', 'rem',
  'asleep', 'wake', 'wakeup', 'early', 'late', 'preheat']);

function flag(value) {
  if ([true, 1, 'true', 'on'].includes(value)) return true;
  if ([false, 0, 'false', 'off'].includes(value)) return false;
  return null;
}

function sideFields(device, side) {
  const flat = {};
  for (const [key, value] of Object.entries(device)) {
    if (key.startsWith(side) && /^[A-Z]/.test(key.slice(side.length))) {
      const tail = key.slice(side.length);
      flat[tail[0].toLowerCase() + tail.slice(1)] = value;
    }
  }
  return { ...flat, ...device.status?.[side], ...device.sides?.[side], ...device[side] };
}

export function normalizeSide(device, side, response, { requirePower = false, shared = false } = {}) {
  const fields = sideFields(device, side);
  const data = response?.result ?? response ?? {};
  const temp = data.temperature && typeof data.temperature === 'object' ? { ...data, ...data.temperature } : data;
  // A shared user has one temperature response. Prefer the two physical sensors in that case.
  const deviceLevel = level(fields.heatingLevel, fields.currentDeviceLevel, fields.kelvin?.level);
  const userLevel = level(temp.currentDeviceLevel, temp.heatingLevel);
  const rawLevel = shared ? level(deviceLevel, userLevel) : level(userLevel, deviceLevel);
  const deviceTarget = level(fields.targetHeatingLevel, fields.targetLevel, fields.kelvin?.currentTargetLevel)
    ?? (shared ? fahrenheitToLevel(explicitDegrees([fields], true)) : null);
  const userTarget = level(temp.targetLevel, temp.currentLevel);
  const targetRawLevel = shared ? level(deviceTarget, userTarget) : level(userTarget, deviceTarget);
  function temperature(target, physicalLevel, raw) {
    if (shared) {
      const physical = explicitDegrees([fields], target) ?? levelToF(physicalLevel);
      if (physical !== null) return physical;
    }
    return explicitDegrees([temp, fields], target) ?? levelToF(raw);
  }
  const currentTempF = temperature(false, deviceLevel, rawLevel);
  const targetTempF = temperature(true, deviceTarget, targetRawLevel);
  const heatingDuration = shared ? number(fields.heatingDuration) ?? number(temp.heatingDuration)
    : number(temp.heatingDuration) ?? number(fields.heatingDuration);
  const state = temp.currentState?.type ?? temp.currentState ?? temp.mode
    ?? fields.currentState?.type ?? fields.currentState ?? fields.mode;
  const type = typeof state === 'string' ? state.toLowerCase() : '';
  const compound = /^(?:smart|manual|on):(.+)$/.exec(type);
  const devicePower = flag(fields.active) ?? flag(fields.isOn) ?? flag(fields.kelvin?.active);
  const userPower = onStates.includes(type) || compound ? true : offStates.includes(type) ? false
    : flag(temp.active) ?? flag(temp.isOn);
  // A shared account can be off while one physical zone is still running.
  const running = flag(fields.nowHeating) === true || number(fields.heatingDuration) > 0;
  let active = shared ? devicePower ?? (running ? true : userPower) : userPower ?? devicePower;
  if (active === null) {
    if (running || heatingDuration > 0) active = true;
    else if (heatingDuration === 0 || !requirePower) active = false;
  }
  if (active === null) throw new Error('Eight Sleep did not report power for the ' + side + ' side');

  const step = levelToStep(rawLevel ?? fahrenheitToLevel(currentTempF));
  const targetStep = levelToStep(targetRawLevel ?? fahrenheitToLevel(targetTempF));
  let mode = 'off';
  if (active) {
    const delta = currentTempF !== null && targetTempF !== null
      ? Math.round(targetTempF) - Math.round(currentTempF) : null;
    const stateDirection = type === 'cooling' ? -1 : type === 'heating' ? 1 : 0;
    const direction = targetRawLevel ?? delta ?? targetStep ?? rawLevel ?? stateDirection;
    mode = direction > 0 ? 'heating' : direction < 0 ? 'cooling' : 'neutral';
  }
  const reportedStage = temp.currentState?.stage ?? temp.currentState?.sleepStage ?? temp.currentStage ?? temp.stage ?? fields.currentStage ?? fields.stage;
  const explicitStage = reportedStage?.type ?? reportedStage;
  const stage = typeof explicitStage === 'string' && stages.has(explicitStage.toLowerCase())
    ? explicitStage : compound?.[1];
  return {
    active, mode, rawLevel, targetRawLevel, step, targetStep, currentTempF, targetTempF,
    heatingDuration, stage: typeof stage === 'string' && stages.has(stage.toLowerCase()) ? stage : null,
    presence: flag(temp.presence ?? fields.presence),
  };
}

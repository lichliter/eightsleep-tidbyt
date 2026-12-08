// Show recognized telemetry. Account metadata and unknown branches can contain private values at any depth.
const schema = new Set((
  'user users me device devices currentDevice result left right sides temperature temperatures status ' +
  'currentState type mode state active isOn nowHeating settings schedules schedule smart manual ' +
  'level currentLevel targetLevel currentDeviceLevel targetHeatingLevel heatingLevel heatingDuration ' +
  'current target celsius fahrenheit tempF tempC temperatureF temperatureC sleepStage presence presenceStart presenceEnd stage currentStage side awaySides kelvin currentActivity instance alarms features ' +
  'bedTimeLevel initialSleepLevel finalSleepLevel id deviceId userId ownerId email password ' +
  'token access_token refresh_token client_secret name firstName lastName address city zip phone ' +
  'timezone serialNumber firmwareVersion model sensors lastSeen wifi ssid ip mac ' +
  'currentTemp currentTemperature bedTemp bedTemperature sensorTemp targetTemp targetTemperature setPoint'
).split(' '));
const telemetry = /^(?:celsius|fahrenheit|tempF|tempC)$|^(?:(?:current|target|bed|sensor)?(?:Temp|Temperature)|temperature|setPoint)(?:F|C|Fahrenheit|Celsius)$|^(?:currentDeviceLevel|currentLevel|currentTargetLevel|targetLevel|targetHeatingLevel|heatingLevel|heatingDuration|level|bedTimeLevel|initialSleepLevel|finalSleepLevel|nowHeating|presence|active|isOn)$/i;
const words = new Set(('left right solo both off standby on away disabled smart manual active heating cooling neutral warming ' +
  'preheating awake bedtime initial final initialsleep finalsleep bedtimelevel initialsleeplevel finalsleeplevel ' +
  'light deep rem asleep wake wakeup early late preheat').split(' '));

const privateFields = new Set(('id deviceId userId ownerId email password token access_token refresh_token client_secret ' +
  'name firstName lastName address city zip phone timezone serialNumber firmwareVersion model lastSeen wifi ssid ip mac').split(' '));
const thermalStates = /^(?:smart|manual|on):(?:bedtime|initial|final)$/i;
const activities = new Set(['schedule', 'manual', 'off', 'standby', 'idle']);

function fieldName(key) {
  const base = key.replace(/^(?:left|right)(?=[A-Z])/, '');
  return base.charAt(0).toLowerCase() + base.slice(1);
}

export function sanitizeProbe(value, key = '', depth = 0) {
  if (depth >= 32) return '[redacted]';
  if (value === null) return null;
  if (Array.isArray(value)) return value.map(item => sanitizeProbe(item, key, depth + 1));
  if (typeof value === 'object') {
    let hidden = 0;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => {
      const field = fieldName(name);
      const known = schema.has(field) || telemetry.test(field);
      const safeValue = known && !privateFields.has(field)
        ? sanitizeProbe(item, field, depth + 1) : '[redacted]';
      // Map keys can themselves be user IDs, email addresses or network names.
      return [known ? name : '[field ' + ++hidden + ']', safeValue];
    }));
  }
  if (telemetry.test(key)) {
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string' && /^(?:-?\d{1,4}(?:\.\d{1,8})?|true|false)$/.test(value)) return value;
  }
  if (key === 'type' && typeof value === 'string' && thermalStates.test(value)) return value;
  if (key === 'currentActivity' && typeof value === 'string' && activities.has(value.toLowerCase())) return value;
  if (['type', 'mode', 'state', 'currentState', 'side', 'stage', 'currentStage', 'sleepStage'].includes(key)
      && typeof value === 'string' && words.has(value.toLowerCase())) return value;
  return '[redacted]';
}

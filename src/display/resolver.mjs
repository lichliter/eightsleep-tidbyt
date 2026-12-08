export function resolveDisplayState({ left, right }) {
  if (typeof left?.active !== 'boolean' || typeof right?.active !== 'boolean') {
    throw new Error('Missing Pod side power');
  }
  if (!left.active && !right.active) return { power: 'standby' };
  const haveDegrees = left.targetTempF != null && right.targetTempF != null;
  const haveSteps = left.targetStep != null && right.targetStep != null;
  const sameDegrees = haveDegrees && Math.round(left.targetTempF) === Math.round(right.targetTempF);
  const sameSteps = haveSteps && left.targetStep === right.targetStep;
  const differentLevels = left.targetRawLevel != null && right.targetRawLevel != null
    && left.targetRawLevel !== right.targetRawLevel;
  const unified = left.active && right.active && !differentLevels && (haveDegrees || haveSteps)
    && (!haveDegrees || sameDegrees) && (!haveSteps || sameSteps);
  return { power: 'on', layout: unified ? 'unified' : 'split', left, right };
}

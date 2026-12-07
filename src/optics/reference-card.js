import { dayNumber, levelsAt, programWeek, validateClock } from '../calendar/week.js';
import { lightPath } from './beams.js';

// 参考卡重估：用“录下的亮度档 + 当时光路 + 卡面实测照度”反推被换泡灯路的
// 满亮源端照度候选值。候选值是灯路自身的源端参数，与参考卡当时的光路快照
// 解耦；接受后由既有光学引擎按当前遮光片位置和试灯时刻重新计算。

const EPS = 1e-9;
export const CARD_LUX_MAX = 10000; // 与 normalizePlan 的 lamp.lux 上限一致
export const CARD_RECORDS_MAX = 200;

function round(value, digits = 3) {
  return Math.round(value * 10 ** digits) / 10 ** digits;
}

function timeText(minute) {
  return String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
}

function asText(value, maximum, label, required = true) {
  if (typeof value !== 'string') throw new RangeError(label + '须为文字。');
  const text = value.trim();
  if (text.length > maximum || /[\u0000-\u001f]/.test(text)) {
    throw new RangeError(label + '应为最多 ' + maximum + ' 字的单行文字。');
  }
  if (required && !text) throw new RangeError(label + '不能为空。');
  return text;
}

function asNumber(value, minimum, maximum, label) {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError(label + '须在 ' + minimum + ' 至 ' + maximum + ' 之间。');
  }
  return value;
}

// 接受“12:00”形式的时刻，也接受已经解析好的分钟数。
function asMinute(raw) {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw >= 1440) throw new RangeError('试灯时刻须为当天的 00:00–23:59。');
    return raw;
  }
  if (typeof raw === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.trim())) {
    const [hour, minute] = raw.trim().split(':').map(Number);
    return hour * 60 + minute;
  }
  throw new RangeError('试灯时刻须为 HH:MM 或当天分钟数。');
}

function pick(raw, keys) {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null && raw[key] !== '') return raw[key];
  }
  return undefined;
}

// 规整一次参考卡读数（表单或直接 API 调用均可）。业务上的“拒绝”不在这里抛出，
// 而由 evaluateCardReading 返回 rejected 判定；只有字段本身非法才抛 RangeError。
export function normalizeCardReading(raw, plan) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RangeError('参考卡读数须为对象。');
  }
  const lamps = new Map(plan.lamps.map(lamp => [lamp.id, lamp]));
  const lampId = asText(pick(raw, ['lampId', 'lamp', 'target']), 30, '重估灯路编号');
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(lampId) || !lamps.has(lampId)) {
    throw new RangeError('参考卡重估须选择当前平面上存在的灯路。');
  }
  const card = asText(pick(raw, ['card', 'cardLabel', 'cardName', 'cardId']), 60, '参考卡名称或编号');
  const date = pick(raw, ['date', 'day']);
  dayNumber(date);
  const minute = asMinute(pick(raw, ['minute', 'time', 'clock']));
  validateClock(date, minute);

  const x = asNumber(pick(raw, ['x', 'cardX']) , 0, plan.room.width, '参考卡横坐标');
  const y = asNumber(pick(raw, ['y', 'cardY']), 0, plan.room.height, '参考卡纵坐标');
  const measuredLux = asNumber(pick(raw, ['measuredLux', 'measured', 'reading', 'lux']),
    0, 1_000_000, '卡面实测照度');

  let level = pick(raw, ['level', 'brightness', 'gear', 'levelValue']);
  if (level === undefined) {
    level = null; // 缺省时用该时刻排灯档位
  } else if (raw.levelPercent !== undefined && raw.levelPercent !== null && raw.level === undefined) {
    level = asNumber(raw.levelPercent, 0, 100, '亮度档百分比') / 100;
  } else {
    level = asNumber(level, 0, 1, '录下的亮度档（0–1）');
  }
  const noteValue = pick(raw, ['note', 'remark']);
  const note = noteValue === undefined ? '' : asText(noteValue, 115, '备注', false);
  return { card, lampId, date, minute, level, x, y, measuredLux, note };
}

function pathSnapshot(lamp, point, path, screens) {
  if (!path) return null;
  const distance = Math.hypot(point.x - lamp.x, point.y - lamp.y);
  const labels = new Map(screens.map(screen => [screen.id, screen.label]));
  return {
    distance: round(distance, 6),
    reach: lamp.reach,
    distanceFactor: round(1 - distance / lamp.reach, 9),
    transmission: round(path.transmission, 12),
    screens: path.screens.map((id, index) => {
      const crossing = path.crossings?.[index];
      return {
        id,
        label: labels.get(id) ?? id,
        t: crossing ? round(crossing.t, 6) : null,
        transmission: crossing ? crossing.transmission : (screens.find(screen => screen.id === id)?.transmission ?? 1),
      };
    }),
    blockedBy: path.screens
      .map((id, index) => ({ id, label: labels.get(id) ?? id, transmission: path.crossings?.[index]?.transmission ?? 0 }))
      .filter(item => item.transmission <= EPS),
  };
}

// 计算一次参考卡读数的可信判定与该路候选值。
// 返回 status='rejected' 时 candidateLux 恒为 null——拒绝不是“灯暗”。
export function evaluateCardReading(plan, raw) {
  const reading = normalizeCardReading(raw, plan);
  const lamp = plan.lamps.find(item => item.id === reading.lampId);
  const week = programWeek(plan.rules);
  const levels = levelsAt(week, reading.date, reading.minute);
  const scheduledLevel = levels.has(lamp.id) ? levels.get(lamp.id) : null;
  const scheduledOn = scheduledLevel !== null && scheduledLevel > EPS;

  const point = { x: reading.x, y: reading.y };
  const path = lightPath(lamp, point, plan.screens);
  const snapshot = pathSnapshot(lamp, point, path, plan.screens);
  const pathOpen = path !== null && path.transmission > EPS;

  const base = {
    card: reading.card,
    note: reading.note,
    lamp: { id: lamp.id, label: lamp.label },
    clock: { date: reading.date, minute: reading.minute, time: timeText(reading.minute) },
    recordedLevel: reading.level,
    scheduledLevel,
    point,
    measuredLux: reading.measuredLux,
    path: snapshot,
    gates: { lampOn: scheduledOn, pathOpen },
  };

  // 闸门一：录卡的那一刻该路必须亮着（排灯规则命中且档位为正）。
  if (!scheduledOn || (reading.level !== null && reading.level <= EPS)) {
    const recordedZero = reading.level !== null && reading.level <= EPS;
    const detail = recordedZero
      ? '录下的亮度档为 0'
      : scheduledLevel === null
        ? reading.date + ' ' + timeText(reading.minute) + ' 没有命中该灯路的排灯时段'
        : '该时刻排灯档位为 0';
    return {
      ...base,
      status: 'rejected', ok: false, credible: false, trust: 'rejected',
      reason: 'lamp-off', rejectReason: 'lamp-off', kind: 'lamp-off',
      reasonLabel: '该路此刻不亮',
      reasonText: detail,
      candidateLux: null, candidate: null, factor: null, ratio: null,
      warnings: [], canAccept: false,
      message: '明确拒绝：此刻该路不亮——' + reading.date + ' ' + timeText(reading.minute) +
        ' 参考卡所用灯路「' + lamp.label + '」' + detail + '。本次读数不能用于折算灯值，不能当成灯暗。',
    };
  }

  // 闸门二：卡到灯的光路必须连通且未被完全挡住（含束外/超距和透射率 0 的片）。
  if (!pathOpen) {
    const blockers = snapshot?.blockedBy ?? [];
    const detail = path === null
      ? '参考卡位置不在该灯路的灯束覆盖或照射距离内，光路未连通'
      : blockers.length
        ? '横穿光路的遮光片「' + blockers.map(item => item.label).join('、') + '」透射率为 0'
        : '光路总透射率为 0';
    return {
      ...base,
      status: 'rejected', ok: false, credible: false, trust: 'rejected',
      reason: 'card-blocked', rejectReason: 'card-blocked', kind: 'card-blocked',
      reasonLabel: '参考卡完全挡住',
      reasonText: detail,
      candidateLux: null, candidate: null, factor: null, ratio: null,
      warnings: [], canAccept: false,
      message: '明确拒绝：参考卡「' + reading.card + '」到灯路「' + lamp.label + '」的光路被完全挡住（' +
        detail + '）。零/低读数是遮挡造成的，不能当成灯暗，也不折候选值。',
    };
  }

  const gear = reading.level ?? scheduledLevel;
  const distanceFactor = snapshot.distanceFactor;
  const transmission = snapshot.transmission;
  const factor = distanceFactor * transmission * gear;
  const candidateLux = reading.measuredLux / factor;
  const ratio = lamp.lux > EPS ? candidateLux / lamp.lux : null;

  const warnings = [];
  if (reading.level !== null && scheduledLevel !== null && Math.abs(reading.level - scheduledLevel) > 1e-6) {
    warnings.push({
      code: 'level-mismatch',
      message: '录下的亮度档 ' + round(reading.level * 100, 1) + '% 与该时刻排灯档位 ' +
        round(scheduledLevel * 100, 1) + '% 不一致；候选值按录下档位折算，请确认实际调光。',
    });
  }
  if (reading.measuredLux <= EPS) {
    warnings.push({
      code: 'zero-reading',
      message: '实测照度为 0，但排灯与光路均正常：可能新泡未点亮或测量异常，请复查后再接受。',
    });
  }
  if (!Number.isFinite(candidateLux) || candidateLux < 0 || candidateLux > CARD_LUX_MAX) {
    warnings.push({
      code: 'candidate-range',
      message: '折得候选 ' + (Number.isFinite(candidateLux) ? round(candidateLux, 3) : '∞') +
        ' lx 超出灯路源端照度允许范围 0–' + CARD_LUX_MAX + ' lx，通常是实测值或光路因子记录有误，不能直接接受。',
    });
  }
  if (ratio !== null && (ratio < 0.5 || ratio > 2)) {
    warnings.push({
      code: 'large-shift',
      message: '候选值约为计划原源端值 ' + round(lamp.lux, 2) + ' lx 的 ' + round(ratio, 2) +
        ' 倍，换泡后偏差较大，建议用同一张卡复测确认。',
    });
  }

  const canAccept = Number.isFinite(candidateLux) && candidateLux >= 0 && candidateLux <= CARD_LUX_MAX;
  const trust = warnings.some(item => item.code === 'candidate-range' || item.code === 'zero-reading')
    ? 'caution'
    : warnings.length ? 'caution' : 'good';
  const candidateDisplay = round(candidateLux, 3);

  return {
    ...base,
    status: 'candidate', ok: true, credible: trust === 'good', trust,
    reason: null, rejectReason: null, kind: 'candidate', reasonLabel: null, reasonText: null,
    recordedGearUsed: gear,
    distanceFactor, transmission, factor,
    candidateLux, candidate: candidateLux, candidateDisplay,
    planLux: lamp.lux, ratio,
    warnings, canAccept,
    message: '参考卡「' + reading.card + '」对灯路「' + lamp.label + '」的候选值为 ' +
      candidateDisplay + ' lx（满亮源端照度）= 实测 ' + round(reading.measuredLux, 3) +
      ' ÷（距离因子 ' + round(distanceFactor, 4) + ' × 光路透射 ' + round(transmission, 4) +
      ' × 亮度档 ' + round(gear, 2) + '）。' +
      (trust === 'good' ? '三道条件齐备，卡面读数可信，可接受该候选。' : '存在需核对的条件，见下方提示。'),
  };
}

// 直接取候选数值；遇到两种明确拒绝时抛出带判定的错误，方便脚本/接口以外的调用方。
export function cardCandidateLux(plan, raw) {
  const verdict = evaluateCardReading(plan, raw);
  if (verdict.status === 'rejected') {
    const error = new RangeError(verdict.message);
    error.code = 'CARD_READING_REJECTED';
    error.reason = verdict.reason;
    error.verdict = verdict;
    throw error;
  }
  return verdict.candidateLux;
}

// 把已接受的候选值写成灯路源端参数，返回新计划（不修改入参）。
// 之后所有既有计算（平面光路、曝光剂量、照度平面）都按当前几何与时刻走标准引擎。
export function applyCardCandidate(plan, lampId, candidateLux) {
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(lampId)) throw new RangeError('灯路编号不合法。');
  if (!Number.isFinite(candidateLux) || candidateLux < 0 || candidateLux > CARD_LUX_MAX) {
    throw new RangeError('候选值须在 0 至 ' + CARD_LUX_MAX + ' lx 之间才能写入灯路。');
  }
  if (!plan.lamps.some(lamp => lamp.id === lampId)) throw new RangeError('当前平面找不到该灯路。');
  return {
    ...plan,
    lamps: plan.lamps.map(lamp => lamp.id === lampId ? { ...lamp, lux: candidateLux } : lamp),
  };
}

function signature(path) {
  if (!path) return 'disconnected';
  return JSON.stringify({
    d: path.distance, t: path.transmission,
    s: path.screens.map(item => [item.id, item.transmission, item.t]),
  });
}

// 接受候选之后的复算：一律用“当前计划”的遮光片位置/透射率和“新试灯时刻”的
// 排灯档位重走 lightPath，绝不回放参考卡当时冻结的光路。
export function forecastAccepted(plan, record, clock) {
  if (!record || typeof record !== 'object') throw new RangeError('缺少已接受的参考卡记录。');
  const lamp = plan.lamps.find(item => item.id === record.lampId);
  if (!lamp) return { recordId: record.id ?? null, status: 'missing-lamp', expectedLux: null,
    message: '当前平面已找不到灯路「' + record.lampId + '」，请先核对图样。' };
  const candidateLux = Number(record.candidateLux);
  if (!Number.isFinite(candidateLux)) return { recordId: record.id ?? null, status: 'bad-candidate',
    expectedLux: null, message: '该记录没有有效的折得候选值。' };

  const useClock = clock ?? { date: record.date, minute: record.minute };
  validateClock(useClock.date, useClock.minute);
  const week = programWeek(plan.rules);
  const levels = levelsAt(week, useClock.date, useClock.minute);
  const level = levels.has(lamp.id) ? levels.get(lamp.id) : null;

  const point = { x: Number(record.x), y: Number(record.y) };
  const targetLamp = { ...lamp, lux: candidateLux };
  const path = lightPath(targetLamp, point, plan.screens);
  const snapshot = pathSnapshot(targetLamp, point, path, plan.screens);
  const lampOn = level !== null && level > EPS;
  const pathOpen = path !== null && path.transmission > EPS;

  const changes = [];
  const oldPath = record.path ?? null;
  if (oldPath) {
    if (oldPath.distance != null && snapshot && Math.abs(oldPath.distance - snapshot.distance) > 1e-6) {
      changes.push('灯位/卡位距离由 ' + round(oldPath.distance, 2) + ' m 变为 ' + round(snapshot.distance, 2) + ' m');
    }
    const oldScreens = new Map((oldPath.screens ?? []).map(item => [item.id, item]));
    const newScreens = new Map((snapshot?.screens ?? []).map(item => [item.id, item]));
    for (const [id, old] of oldScreens) {
      const now = newScreens.get(id);
      if (!now) { changes.push('遮光片「' + old.label + '」已不在该光路上'); continue; }
      if (Math.abs((old.transmission ?? 1) - now.transmission) > 1e-9) {
        changes.push('遮光片「' + now.label + '」透射率由 ' + round(old.transmission, 2) +
          ' 变为 ' + round(now.transmission, 2));
      }
      if (old.t != null && now.t != null && Math.abs(old.t - now.t) > 1e-4) {
        changes.push('遮光片「' + now.label + '」横穿位置变化（片已移动）');
      }
    }
    for (const [id, now] of newScreens) {
      if (!oldScreens.has(id)) changes.push('光路新增遮光片「' + now.label + '」');
    }
    if (oldPath.transmission != null && snapshot && Math.abs(oldPath.transmission - snapshot.transmission) > 1e-9) {
      changes.push('光路总透射由 ' + round(oldPath.transmission, 4) + ' 变为 ' + round(snapshot.transmission, 4));
    }
  }
  const pathChanged = changes.length > 0 || signature(oldPath) !== signature(snapshot);

  let status = 'forecast';
  let expectedLux = 0;
  let message;
  if (!lampOn) {
    status = 'off';
    message = '复算时刻 ' + useClock.date + ' ' + timeText(useClock.minute) + ' 该路不亮（无有效排灯时段），' +
      '复算卡面照度为 0；已接受的候选值仍保留，不视为灯暗。';
  } else if (!pathOpen) {
    status = 'blocked';
    message = '按新位置，参考卡光路被完全挡住或已不连通，复算卡面照度为 0；这是当前光路状态，不是候选值失效。';
  } else {
    expectedLux = candidateLux * snapshot.distanceFactor * snapshot.transmission * level;
    message = '按当前位置与 ' + round(level * 100, 1) + '% 档位复算，卡面预期照度 ' +
      round(expectedLux, 3) + ' lx。';
  }

  return {
    recordId: record.id ?? null,
    card: record.card ?? null,
    lampId: lamp.id, lampLabel: lamp.label,
    candidateLux,
    clock: { date: useClock.date, minute: useClock.minute, time: timeText(useClock.minute) },
    level: lampOn ? level : null,
    lampOn, pathOpen,
    path: snapshot,
    expectedLux: round(expectedLux, 3),
    pathChanged, changes,
    status, message,
  };
}

function defaultProbe(plan) {
  const lamp = plan.lamps[0];
  const date = plan.period.start;
  const minute = 720;
  const levels = levelsAt(programWeek(plan.rules), date, minute);
  const level = levels.has(lamp.id) ? levels.get(lamp.id) : 1;
  let point = plan.works[0] ? { x: plan.works[0].x, y: plan.works[0].y } :
    { x: plan.room.width / 2, y: plan.room.height / 2 };
  let path = lightPath(lamp, point, plan.screens);
  if (!path) {
    for (const work of plan.works ?? []) {
      const candidate = lightPath(lamp, { x: work.x, y: work.y }, plan.screens);
      if (candidate) { point = { x: work.x, y: work.y }; path = candidate; break; }
    }
  }
  const measuredLux = path ? round(path.rawLux * path.transmission * level, 3) : null;
  return { lampId: lamp.id, date, minute, level, x: point.x, y: point.y, measuredLux };
}

// 现场工具“参考卡”页的初始工单数据：用河岸手稿展 12:00 的既有光路给一个
// 可直接往返验证的示例读数（24 lx ↔ 候选 100 lx）。
export function cardDefaults(plan) {
  const probe = defaultProbe(plan);
  return {
    card: '标准参考卡 A',
    note: '换泡后现场比对用卡',
    ...probe,
    reclockDate: probe.date,
    reclockMinute: probe.minute,
    records: [],
  };
}

export const seedCard = cardDefaults;

function publicRecord(record) {
  return { ...record };
}

// 现场工具核算：当前表单读数出判定，台账中已接受的记录按当前计划/复算时刻
// 给出“新位置复算”。表单与裸读数两种入参都支持。
export function evaluateCardDesk(plan, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RangeError('参考卡重估单无效。');
  const current = evaluateCardReading(plan, raw);

  const records = Array.isArray(raw.records) ? raw.records.slice(0, CARD_RECORDS_MAX) : [];
  const reclockDate = typeof raw.reclockDate === 'string' && raw.reclockDate ? raw.reclockDate : current.clock.date;
  const reclockMinute = Number.isInteger(raw.reclockMinute) ? raw.reclockMinute : current.clock.minute;
  const reclock = { date: reclockDate, minute: reclockMinute };

  const forecasts = [];
  for (const record of records) {
    if (record && record.status === 'candidate' && record.accepted === true && Number.isFinite(record.candidateLux)) {
      forecasts.push(forecastAccepted(plan, record, reclock));
    }
  }

  const rejected = records.filter(record => record?.status === 'rejected').length;
  const accepted = records.filter(record => record?.accepted === true).length;
  const pendingAccept = records.filter(record => record?.status === 'candidate' && record.accepted !== true).length;
  const cardNames = [...new Set([current.card, ...records.map(record => record?.card)].filter(Boolean))];

  return {
    title: plan.title + ' · 参考卡重估',
    current,
    // 便于只看顶层的调用方
    status: current.status,
    reason: current.reason,
    candidateLux: current.candidateLux,
    candidate: current.candidateLux,
    trust: current.trust,
    credible: current.credible,
    message: current.message,
    records: records.map(publicRecord),
    forecasts,
    reclock,
    cardNames,
    stats: { records: records.length, accepted, rejected, pendingAccept, attention: rejected + pendingAccept },
  };
}

export const cardReport = evaluateCardDesk;
export const assessReferenceCard = evaluateCardReading;
export const evaluateReferenceCard = evaluateCardReading;
export const recomputeAcceptedCard = forecastAccepted;

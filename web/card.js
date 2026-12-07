import { banner, button, card, caption, call, clock, el, fix, formField, group, input, metric, minutes, select, table } from './field-controls.js';

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = value => String(value).padStart(2, '0');
  return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function recordFromVerdict(v, data, accepted) {
  const now = new Date().toISOString();
  const id = 'rc-' + (globalThis.crypto?.randomUUID?.() ?? (Date.now().toString(36) + Math.random().toString(36).slice(2, 8)));
  return {
    id,
    recordedAt: now,
    card: v.card,
    note: data.note ?? '',
    lampId: v.lamp.id,
    lampLabel: v.lamp.label,
    date: v.clock.date,
    minute: v.clock.minute,
    time: v.clock.time,
    level: v.recordedLevel ?? v.scheduledLevel,
    scheduledLevel: v.scheduledLevel,
    x: v.point.x,
    y: v.point.y,
    measuredLux: v.measuredLux,
    status: v.status,
    reason: v.reason,
    reasonLabel: v.reasonLabel,
    reasonText: v.reasonText,
    candidateLux: v.candidateLux,
    trust: v.trust,
    warnings: v.warnings,
    canAccept: v.canAccept,
    factor: v.factor,
    path: v.path,
    accepted: accepted && v.status === 'candidate',
    acceptedAt: accepted && v.status === 'candidate' ? now : null,
  };
}

export function cardDesk(root, plan, data, context) {
  if (!Array.isArray(data.records)) data.records = [];
  data.level = Number.isFinite(data.level) ? data.level : 1;
  data.reclockMinute = Number.isInteger(data.reclockMinute) ? data.reclockMinute : (data.minute ?? 720);

  const ledgerHolder = el('div');

  const cardField = formField(data, 'card', '参考卡名称或编号', { limit: 60 });
  const noteField = formField(data, 'note', '备注（卡况、测点说明）', { limit: 115 });
  const dateField = formField(data, 'date', '录卡试灯日期', { type: 'date' });
  const xField = formField(data, 'x', '卡位置横坐标 m', { type: 'number', min: 0, max: plan.room.width, step: 0.1 });
  const yField = formField(data, 'y', '卡位置纵坐标 m', { type: 'number', min: 0, max: plan.room.height, step: 0.1 });
  const measuredField = formField(data, 'measuredLux', '卡面实测照度 lx（该路贡献）', { type: 'number', min: 0, max: 1000000, step: 0.01 });
  const reclockDateField = formField(data, 'reclockDate', '接受后复算日期', { type: 'date' });

  const lampChoice = select(plan.lamps.map(lamp => [lamp.id, lamp.label]), data.lampId);
  lampChoice.setAttribute('aria-label', '重估灯路');
  lampChoice.addEventListener('change', () => { data.lampId = lampChoice.value; });

  const timeInput = input('time', clock(data.minute), { 'aria-label': '录卡试灯时刻' });
  timeInput.addEventListener('input', () => {
    const minute = minutes(timeInput.value);
    if (minute != null) data.minute = minute;
  });
  const levelInput = input('number', Math.round(data.level * 100), {
    'aria-label': '录下的亮度档百分比', min: 0, max: 100, step: 'any',
  });
  levelInput.addEventListener('input', () => {
    data.level = Number.isFinite(levelInput.valueAsNumber) ? levelInput.valueAsNumber / 100 : null;
  });
  const reclockTimeInput = input('time', clock(data.reclockMinute), { 'aria-label': '接受后复算时刻' });
  reclockTimeInput.addEventListener('input', () => {
    const minute = minutes(reclockTimeInput.value);
    if (minute != null) data.reclockMinute = minute;
  });

  const formCard = card('参考卡读数（亮度档 · 光路 · 实测照度）',
    el('p', '选择换泡后的灯路，录入参考卡编号、录卡时刻的亮度档、卡所在坐标和该路在卡面的实测照度。核算只折算这一路；' +
      '卡被完全挡住或该路此刻不亮时会明确拒绝，不会当成灯暗。'),
    group(caption('被重估的灯路', lampChoice), cardField, dateField,
      caption('录卡试灯时刻', timeInput), caption('录下的亮度档（%）', levelInput)),
    group(xField, yField, measuredField, noteField),
    group(reclockDateField, caption('接受后复算时刻（换时间按新档位算）', reclockTimeInput)),
    el('p', '坐标使用展厅平面图同一坐标系（米，左上原点）。复算时刻用于接受候选后按当前排灯规则重算。'));

  function ledgerActions(record) {
    const actions = group();
    if (record.status === 'candidate') {
      if (record.accepted) {
        actions.append(el('span', '已接受', { class: 'card-tag card-tag-ok' }));
        actions.append(button('撤销接受', () => {
          record.accepted = false;
          record.acceptedAt = null;
          drawLedger();
          syncAfterChange()
            .then(() => context.report?.('已撤销该条记录的接受标记并保存台账；草稿里的灯路源值如需回退，请在计划编辑中调整。'))
            .catch(error => context.report?.(error.message, true));
        }));
      } else {
        actions.append(button('接受', () => acceptRecord(record)));
      }
    } else {
      actions.append(el('span', '拒绝留痕', { class: 'card-tag card-tag-reject' }));
    }
    actions.append(button('删除', () => {
      const index = data.records.indexOf(record);
      if (index >= 0) data.records.splice(index, 1);
      drawLedger();
      syncAfterChange()
        .then(() => context.report?.('该条参考卡台账记录已删除并保存。'))
        .catch(error => context.report?.(error.message, true));
    }));
    return actions;
  }

  function drawLedger() {
    const rows = data.records.map(record => [
      formatTime(record.recordedAt),
      record.card ?? '—',
      record.lampLabel ?? record.lampId ?? '—',
      (record.date ?? '—') + ' ' + (record.minute != null ? clock(record.minute) : ''),
      record.level == null ? '—' : Math.round(record.level * 100) + '%',
      record.x == null ? '—' : fix(record.x) + ', ' + fix(record.y),
      record.measuredLux == null ? '—' : fix(record.measuredLux),
      record.status === 'rejected'
        ? '拒绝·' + (record.reason === 'lamp-off' ? '该路不亮' : '完全挡住')
        : fix(record.candidateLux),
      ledgerActions(record),
    ]);
    ledgerHolder.replaceChildren(table(
      ['记录时间', '参考卡', '灯路', '录卡时刻', '亮度档', '卡坐标 m', '实测 lx', '候选 lx / 判定', '操作'],
      rows, '暂无台账记录：核算后用结果区按钮把候选或拒绝留痕，保存工单后可随时查到用的是哪张卡、什么条件折得。'));
  }

  const ledgerCard = card('参考卡台账（哪张卡 · 什么条件 · 折得数值）', ledgerHolder);
  root.append(formCard, ledgerCard);
  drawLedger();

  const resultBox = el('div');

  function verdictNode(v) {
    const wrap = el('section', null, {
      class: 'card-verdict ' + (v.status === 'rejected' ? 'is-reject' : v.trust === 'good' ? 'is-good' : 'is-warn'),
      role: 'region', 'aria-label': '参考卡核算结论',
    });
    wrap.append(el('h3', v.status === 'rejected' ? '核算结论：明确拒绝折算' : '核算结论：该路候选值'));
    wrap.append(el('p', v.message, { class: 'card-verdict-message', role: 'status' }));

    if (v.status === 'rejected') {
      wrap.append(el('p', '原因代码 ' + v.reason + '（' + v.reasonLabel + '）：' + (v.reasonText ?? '') +
        '。候选值保持为空；请排除遮挡或改到该路点亮的时刻重测，不能把这次读数当成灯暗。'));
      wrap.append(group(button('把拒绝记录记入台账', () => store(v, false), 'primary')));
      return wrap;
    }

    const metrics = group(
      metric('候选值', fix(v.candidateLux, 3) + ' lx'),
      metric('可信判定', v.trust === 'good' ? '可信' : '存疑'),
      metric('灯卡距离', fix(v.path.distance, 2) + ' m'),
      metric('距离因子', fix(v.distanceFactor, 4)),
      metric('光路透射', fix(v.transmission, 4)),
      metric('亮度档', Math.round(v.recordedGearUsed * 100) + '%'),
    );
    wrap.append(metrics);

    const pathRows = (v.path?.screens ?? []).map((item, index) => [
      String(index + 1), item.label + '（' + item.id + '）',
      item.t == null ? '—' : fix(item.t, 3), fix(item.transmission, 3),
    ]);
    wrap.append(card('折算所用光路（灯 → 卡，按横穿顺序）',
      pathRows.length ? table(['顺序', '遮光片', '横穿参数 t', '透射率'], pathRows)
        : el('p', '光路直通，没有遮光片横穿。')));

    if (v.warnings.length) {
      const list = el('ul', null, { class: 'card-warnings' });
      for (const warning of v.warnings) list.append(el('li', warning.message));
      wrap.append(list);
    }

    const actions = group();
    actions.append(button('记入台账（暂不接受）', () => store(v, false)));
    if (v.canAccept) {
      actions.prepend(button('接受候选并记入台账', () => store(v, true), 'primary'));
    } else {
      const blocked = button('候选超出可写入范围，不能接受', () => {}, 'primary');
      blocked.disabled = true;
      actions.append(blocked);
    }
    wrap.append(actions);
    wrap.append(el('p', '接受后候选值作为该灯路的源端参数写入草稿；以后移动遮光片或更换试灯时间，都按新位置与新档位重新计算，' +
      '不会继续套用参考卡当时的光路。'));
    return wrap;
  }

  function forecastNode(view) {
    const node = card('接受后 · 按当前位置与复算时刻重算');
    if (!view.forecasts.length) {
      node.append(el('p', '还没有已接受的台账记录。接受候选后，这里会用当前遮光片位置和上方「复算日期/时刻」重走光路；' +
        '遮光片移动或试灯时间改变都会即时反映，不沿用录卡当时的路径。'));
      return node;
    }
    const rows = view.forecasts.map(row => [
      row.card ?? '—',
      row.lampLabel ?? row.lampId,
      row.clock.date + ' ' + row.clock.time,
      row.level == null ? '该路不亮' : Math.round(row.level * 100) + '%',
      row.path ? fix(row.path.transmission, 4) : '—',
      fix(row.expectedLux),
      row.status === 'forecast'
        ? (row.pathChanged ? (row.changes.join('；') || '光路位置已变化') : '与台账冻结路径一致')
        : row.message,
    ]);
    node.append(table(['参考卡', '灯路', '复算时刻', '新档位', '当前透射', '预期卡面 lx', '新光路状态'], rows));
    return node;
  }

  function paint(view) {
    resultBox.replaceChildren(verdictNode(view.current), forecastNode(view));
  }

  async function refresh() {
    const body = {
      revision: context.selection.version,
      data,
      ...(context.selection.dirty ? { plan: context.selection.plan } : {}),
    };
    const measured = await call('/api/field/card', 'POST', body);
    if (!context.alive()) return;
    paint(measured.view);
  }

  // 先按最新数据重算结论与接受后复算，再把台账写入版本化工单文件；
  // context.persistWorkOrder 由现场工具框架提供，未提供时（如独立测试）仅刷新。
  async function syncAfterChange() {
    await refresh();
    if (typeof context.persistWorkOrder === 'function') await context.persistWorkOrder();
  }

  let storing = false;
  async function store(v, accepted) {
    if (storing) return;
    storing = true;
    try {
      const record = recordFromVerdict(v, data, accepted);
      data.records.push(record);
      if (accepted && typeof context.selection?.applyCardCandidate === 'function') {
        context.selection.applyCardCandidate(v.lamp.id, v.candidateLux, record.id);
      }
      drawLedger();
      await syncAfterChange();
      const saved = typeof context.persistWorkOrder === 'function';
      context.report?.(accepted
        ? '候选 ' + fix(v.candidateLux, 3) + ' lx 已接受，灯路值已写入当前草稿；' +
          (saved ? '台账已自动保存，以后可按参考卡与条件回查。' : '已记入台账，请点「保存参考卡工单」留存。') +
          '移动遮光片或改复算时刻后会按新位置、新档位重算。'
        : '本次结果已记入参考卡台账；' +
          (saved ? '工单已自动保存，可随时查阅用的是哪张卡、什么条件折得。'
            : '点击「保存参考卡工单」后可随时查阅所用卡与条件。'));
    } catch (error) {
      context.report?.(error.message, true);
    } finally {
      storing = false;
    }
  }

  async function acceptRecord(record) {
    if (storing) return;
    storing = true;
    try {
      record.accepted = true;
      record.acceptedAt = new Date().toISOString();
      if (typeof context.selection?.applyCardCandidate === 'function') {
        context.selection.applyCardCandidate(record.lampId, record.candidateLux, record.id);
      }
      drawLedger();
      await syncAfterChange();
      context.report?.('台账候选 ' + fix(record.candidateLux, 3) + ' lx 已接受并写入当前草稿灯路，接受状态与台账已保存。');
    } catch (error) {
      context.report?.(error.message, true);
    } finally {
      storing = false;
    }
  }

  return {
    get: () => data,
    render(view) {
      paint(view);
      return resultBox;
    },
  };
}

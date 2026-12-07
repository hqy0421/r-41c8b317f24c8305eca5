import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createProjectServer } from '../src/server.js';
import { normalizePlan } from '../src/plan/plan.js';
import { groundSample } from '../src/optics/ground.js';
import {
  evaluateCardReading,
  cardDefaults,
  evaluateCardDesk,
  forecastAccepted,
  applyCardCandidate,
  cardCandidateLux,
} from '../src/optics/reference-card.js';

const seed = JSON.parse(await readFile(new URL('../fixtures/river-room.json', import.meta.url), 'utf8'));
const plan = normalizePlan(seed);
const mondayNoon = { date: '2026-12-07', minute: 720 };
// 西墙洗墙灯 (2,3) → 河岸手稿 (6,3)：距离 4 m（距离因子 .6），横穿西墙遮光片
// (x=4，透射 .4，t=.5)，12:00 排灯档位 1，故卡面该路贡献 = 100*.6*.4 = 24 lx。
const reading = (over = {}) => ({
  card: '标准参考卡 A', lampId: 'wash-east', ...mondayNoon, level: 1, x: 6, y: 3, measuredLux: 24, ...over,
});
const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-8, value + ' ≠ ' + expected);

test('参考卡按亮度档、光路和实测照度反推该路候选值', () => {
  const verdict = evaluateCardReading(plan, reading());
  assert.equal(verdict.status, 'candidate');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.trust, 'good');
  near(verdict.factor, 0.24);
  near(verdict.candidateLux, 100);
  near(verdict.candidate, 100);
  assert.deepEqual(verdict.path.screens.map(item => item.id), ['screen-west']);
  near(verdict.path.screens[0].t, 0.5);
  near(verdict.path.transmission, 0.4);
  near(verdict.distanceFactor, 0.6);
  assert.equal(verdict.canAccept, true);
  assert.match(verdict.message, /候选值为 100/);
  near(cardCandidateLux(plan, reading()), 100);
});

test('反算复用多片排序相乘与录下档位', () => {
  const room = normalizePlan({
    title: '最小卡房', room: { width: 12, height: 8 }, period: { start: '2026-12-07', end: '2026-12-08' },
    ambient: 0,
    lamps: [{ id: 'lamp-a', label: '测试灯', x: 0, y: 4, aim: 0, angle: 90, reach: 10, lux: 100 }],
    works: [{ id: 'w1', label: '测点', x: 5, y: 4, limit: 1, prior: 0 }],
    screens: [
      { id: 'near', label: '近片', a: { x: 2, y: 3 }, b: { x: 2, y: 5 }, transmission: 0.8 },
      { id: 'far', label: '远片', a: { x: 3, y: 3 }, b: { x: 3, y: 5 }, transmission: 0.2 },
    ],
    rules: [{ id: 'on', target: 'lamp-a', days: [1], start: 600, end: 960, level: 1 }],
  });
  const verdict = evaluateCardReading(room, {
    card: '灰卡 18%', lampId: 'lamp-a', date: '2026-12-07', minute: 720,
    level: 0.5, x: 5, y: 4, measuredLux: 4,
  });
  assert.equal(verdict.status, 'candidate');
  assert.deepEqual(verdict.path.screens.map(item => item.id), ['near', 'far']);
  near(verdict.path.transmission, 0.16);
  near(verdict.distanceFactor, 0.5);
  near(verdict.factor, 0.04);
  near(verdict.candidateLux, 100);
});

test('卡被完全挡住时明确拒绝，候选为空且不能当成灯暗', () => {
  const blocked = structuredClone(plan);
  blocked.screens[0].transmission = 0;
  const verdict = evaluateCardReading(blocked, reading({ measuredLux: 0 }));
  assert.equal(verdict.status, 'rejected');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'card-blocked');
  assert.equal(verdict.candidateLux, null);
  assert.equal(verdict.candidate, null);
  assert.equal(verdict.canAccept, false);
  assert.match(verdict.message, /完全挡住/);
  assert.match(verdict.message, /不能当成灯暗/);
  assert.throws(() => cardCandidateLux(blocked, reading()), error => error.code === 'CARD_READING_REJECTED' && error.reason === 'card-blocked');

  // 卡位在灯束之外：光路未连通，同样按完全遮挡拒绝。
  const outside = evaluateCardReading(plan, reading({ x: 0.5, y: 7.5 }));
  assert.equal(outside.status, 'rejected');
  assert.equal(outside.reason, 'card-blocked');
  assert.equal(outside.candidateLux, null);
});

test('此刻该路不亮时明确拒绝，而不是折出一个偏暗候选', () => {
  const saturday = evaluateCardReading(plan, reading({ date: '2026-12-12' }));
  assert.equal(saturday.status, 'rejected');
  assert.equal(saturday.reason, 'lamp-off');
  assert.equal(saturday.candidateLux, null);
  assert.match(saturday.message, /该路不亮/);

  const beforeWindow = evaluateCardReading(plan, reading({ minute: 300 }));
  assert.equal(beforeWindow.reason, 'lamp-off');

  // 命中规则但档位为 0，也视为该路不亮。
  const zeroRule = structuredClone(plan);
  zeroRule.rules = [{ id: 'east-zero', target: 'wash-east', days: [1], start: 600, end: 960, level: 0 }];
  const zero = evaluateCardReading(zeroRule, reading());
  assert.equal(zero.status, 'rejected');
  assert.equal(zero.reason, 'lamp-off');
  assert.equal(zero.candidateLux, null);
});

test('录下档位与排灯档位不一致只给存疑提示，仍按录下档位折算', () => {
  const verdict = evaluateCardReading(plan, reading({ level: 0.5, measuredLux: 12 }));
  assert.equal(verdict.status, 'candidate');
  assert.equal(verdict.trust, 'caution');
  assert.ok(verdict.warnings.some(warning => warning.code === 'level-mismatch'));
  near(verdict.candidateLux, 100);
  assert.equal(verdict.canAccept, true);
});

test('折得值超出灯路源端范围时标记不可接受', () => {
  const verdict = evaluateCardReading(plan, reading({ measuredLux: 1_000_000 }));
  assert.equal(verdict.status, 'candidate');
  assert.equal(verdict.canAccept, false);
  assert.ok(verdict.warnings.some(warning => warning.code === 'candidate-range'));
});

test('接受候选后移动遮光片或换试灯时间都按新位置重算', () => {
  const verdict = evaluateCardReading(plan, reading());
  const record = {
    id: 'rc-unit-1', card: reading().card, lampId: 'wash-east', lampLabel: '西墙洗墙灯',
    date: mondayNoon.date, minute: mondayNoon.minute, x: 6, y: 3,
    candidateLux: verdict.candidateLux, path: verdict.path, accepted: true,
  };

  const same = forecastAccepted(plan, record);
  assert.equal(same.status, 'forecast');
  near(same.expectedLux, 24);
  assert.equal(same.pathChanged, false);

  // 遮光片透射率改为 100%：新光路不再衰减，预期 60 lx。
  const opened = structuredClone(plan);
  opened.screens[0].transmission = 1;
  const forecastOpen = forecastAccepted(opened, record);
  near(forecastOpen.expectedLux, 60);
  assert.equal(forecastOpen.pathChanged, true);
  assert.ok(forecastOpen.changes.some(change => /透射率由 0\.4 变为 1/.test(change)));
  // 关键：复算使用的是当前 plan 的光路，而不是记录里冻结的 0.4 透射。
  near(forecastOpen.path.transmission, 1);

  // 把遮光片端点移离灯→卡射线：片不再横穿该光路。
  const movedAway = structuredClone(plan);
  movedAway.screens[0].a = { x: 4, y: 5 };
  movedAway.screens[0].b = { x: 4, y: 6.3 };
  const forecastMoved = forecastAccepted(movedAway, record);
  near(forecastMoved.expectedLux, 60);
  assert.ok(forecastMoved.changes.some(change => /已不在该光路上|横穿位置变化/.test(change)));

  // 换到该路无排灯的时刻：复算为 0 且状态是 off，候选值仍然保留。
  const saturday = forecastAccepted(plan, record, { date: '2026-12-12', minute: 720 });
  assert.equal(saturday.status, 'off');
  assert.equal(saturday.level, null);
  near(saturday.expectedLux, 0);
  near(record.candidateLux, 100);

  // 时段边界 960 左闭右开，east-open 在 960 已结束。
  const boundary = forecastAccepted(plan, record, { date: '2026-12-07', minute: 960 });
  assert.equal(boundary.status, 'off');
});

test('接受候选写入灯路后，标准照度采样按新源值与当前几何计算', () => {
  const updated = applyCardCandidate(plan, 'wash-east', 120);
  assert.equal(plan.lamps[0].lux, 100, 'applyCardCandidate 不得修改入参计划');
  assert.equal(updated.lamps[0].lux, 120);
  const sample = groundSample(updated, { ...mondayNoon, x: 6, y: 3 });
  const east = sample.sources.find(source => source.id === 'wash-east');
  near(east.lux, 120 * 0.6 * 0.4); // 28.8

  const opened = applyCardCandidate(structuredClone(plan), 'wash-east', 120);
  opened.screens[0].transmission = 1;
  const sampleOpen = groundSample(opened, { ...mondayNoon, x: 6, y: 3 });
  const eastOpen = sampleOpen.sources.find(source => source.id === 'wash-east');
  near(eastOpen.lux, 120 * 0.6); // 72 —— 新片位/透射生效
});

test('工单默认数据给出可往返的示例读数', () => {
  const data = cardDefaults(plan);
  assert.equal(data.lampId, 'wash-east');
  assert.equal(data.measuredLux, 24);
  const view = evaluateCardDesk(plan, data);
  near(view.current.candidateLux, 100);
  assert.deepEqual(view.stats, { records: 0, accepted: 0, rejected: 0, pendingAccept: 0, attention: 0 });
});

async function withCardServer(run) {
  const home = await mkdtemp(join(tmpdir(), 'lightdose-card-'));
  const file = join(home, 'project.json');
  const server = await createProjectServer(file);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = 'http://127.0.0.1:' + server.address().port;
  async function call(route, method = 'GET', body) {
    const response = await fetch(root + '/api/' + route, {
      method,
      body: body ? JSON.stringify(body) : undefined,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
    });
    const mime = response.headers.get('content-type');
    return { status: response.status, data: mime?.startsWith('application/json') ? await response.json() : await response.text() };
  }
  try { await run(call, file, root); }
  finally {
    await new Promise(done => server.close(done));
    await rm(home, { recursive: true, force: true });
  }
}

test('HTTP 参考卡核算、两类拒绝、台账持久化与总览/打印/别名', async () => {
  await withCardServer(async (call, file, root) => {
    const got = await call('field/card');
    assert.equal(got.status, 200);
    assert.equal(got.data.version, 0);
    const seedData = got.data.data;
    assert.equal(seedData.measuredLux, 24);

    const normal = await call('field/card', 'POST', { revision: 0, data: seedData });
    assert.equal(normal.status, 200);
    assert.equal(normal.data.view.status, 'candidate');
    near(normal.data.view.candidateLux, 100);
    near(normal.data.view.current.candidateLux, 100);

    const project = (await call('project')).data;
    const blockedPlan = structuredClone(project.plan);
    blockedPlan.screens[0].transmission = 0;
    const blocked = await call('field/card', 'POST', {
      revision: 0, plan: blockedPlan, data: { ...seedData, measuredLux: 5 },
    });
    assert.equal(blocked.status, 200, '业务拒绝仍返回 200 判定体');
    assert.equal(blocked.data.view.current.status, 'rejected');
    assert.equal(blocked.data.view.current.reason, 'card-blocked');
    assert.equal(blocked.data.view.current.candidateLux, null);

    const off = await call('field/card', 'POST', {
      revision: 0, data: { ...seedData, date: '2026-12-12' },
    });
    assert.equal(off.data.view.current.reason, 'lamp-off');

    const bad = await call('field/card', 'POST', { revision: 0, data: { ...seedData, lampId: 'ghost' } });
    assert.equal(bad.status, 400);

    // 别名路由与主路由同一份台账。
    const alias = await call('field/reference');
    assert.equal(alias.status, 200);
    assert.equal(alias.data.data.lampId, 'wash-east');

    // 模拟前端“接受候选并记入台账”后的文档保存。
    const verdict = normal.data.view.current;
    const doc = structuredClone(seedData);
    doc.records.push({
      id: 'rc-http-1', recordedAt: '2026-12-07T04:00:00.000Z', card: '标准参考卡 B',
      lampId: 'wash-east', lampLabel: '西墙洗墙灯', date: '2026-12-07', minute: 720, level: 1,
      scheduledLevel: 1, x: 6, y: 3, measuredLux: 24, status: 'candidate', reason: null,
      candidateLux: verdict.candidateLux, trust: 'good', warnings: [], canAccept: true,
      factor: verdict.factor, path: verdict.path, accepted: true, acceptedAt: '2026-12-07T04:01:00.000Z',
    });
    const saved = await call('field/card', 'PUT', { revision: 0, version: 0, data: doc });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.version, 1);
    const conflict = await call('field/card', 'PUT', { revision: 0, version: 0, data: doc });
    assert.equal(conflict.status, 409);

    const records = await call('field/card/records');
    assert.equal(records.status, 200);
    assert.equal(records.data.records.length, 1);
    const stored = records.data.records[0];
    assert.equal(stored.card, '标准参考卡 B');
    assert.equal(stored.lampId, 'wash-east');
    assert.equal(stored.date, '2026-12-07');
    assert.equal(stored.minute, 720);
    near(stored.candidateLux, 100);
    assert.ok(stored.path.screens[0].id === 'screen-west');
    assert.equal(stored.accepted, true);

    const board = await call('field/board');
    const room = board.data.rooms.find(row => row.category === 'card');
    assert.ok(room);
    assert.equal(room.title, '参考卡重估');
    assert.equal(room.recorded, true);
    assert.equal(room.status, '已核算');

    const paper = await call('field/card/print', 'POST', { revision: 0, data: doc });
    assert.equal(paper.status, 200);
    assert.match(paper.data, /参考卡台账/);
    assert.match(paper.data, /标准参考卡 B/);
    assert.match(paper.data, /候选值为/);

    // 带移动后的草稿计划复算已接受记录：新透射 1 → 60 lx。
    const openedPlan = structuredClone(project.plan);
    openedPlan.screens[0].transmission = 1;
    const recompute = await call('field/card', 'POST', { revision: 0, plan: openedPlan, data: doc });
    assert.equal(recompute.status, 200);
    const forecast = recompute.data.view.forecasts[0];
    assert.ok(forecast);
    near(forecast.expectedLux, 60);
    assert.equal(forecast.pathChanged, true);

    // 复算时刻换到周六 → off。
    const docSaturday = structuredClone(doc);
    docSaturday.reclockDate = '2026-12-12';
    docSaturday.reclockMinute = 720;
    const recomputeTime = await call('field/card', 'POST', { revision: 0, data: docSaturday });
    assert.equal(recomputeTime.data.view.forecasts[0].status, 'off');

    // 静态前端资源可加载。
    const cardAsset = await fetch(root + '/card.js');
    assert.equal(cardAsset.status, 200);
    assert.match(await cardAsset.text(), /cardDesk/);
    const fieldAsset = await fetch(root + '/field.js');
    assert.equal(fieldAsset.status, 200);
    assert.match(await fieldAsset.text(), /cardDesk/);
  });
});

test('参考卡台账在服务重启后读回', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lightdose-card-restart-'));
  const file = join(home, 'project.json');
  let server = await createProjectServer(file);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const api = async (route, method = 'GET', body) => {
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + route, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
    });
    return { status: response.status, data: await response.json() };
  };
  const seedData = (await api('field/card')).data.data;
  seedData.records.push({ id: 'rc-restart', card: '重启验证卡', lampId: 'wash-east', lampLabel: '西墙洗墙灯',
    date: '2026-12-07', minute: 720, level: 1, x: 6, y: 3, measuredLux: 24, status: 'candidate',
    candidateLux: 100, path: { transmission: 0.4, screens: [] }, accepted: true });
  assert.equal((await api('field/card', 'PUT', { revision: 0, version: 0, data: seedData })).status, 200);
  await new Promise(done => server.close(done));

  server = await createProjectServer(file);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port2 = server.address().port;
  const records = await (await fetch('http://127.0.0.1:' + port2 + '/api/field/card/records')).json();
  assert.equal(records.records.length, 1);
  assert.equal(records.records[0].card, '重启验证卡');
  await new Promise(done => server.close(done));
  await rm(home, { recursive: true, force: true });
});

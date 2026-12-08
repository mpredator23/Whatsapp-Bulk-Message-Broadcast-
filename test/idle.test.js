const test = require('node:test');
const assert = require('node:assert');
const { isPassiveRequest, findIdleSessions, countActive } = require('../idle');

const MIN = 60000, IDLE = 15 * MIN;
const mk = (userId, lastActivity, over = {}) => ({ userId, lastActivity, client: {}, reconnectTimer: null, ...over });
const run = (sessions, jobs, now) => findIdleSessions({ sessions: new Map(sessions.map(s => [s.userId, s])), jobs: new Map(jobs), now, idleMs: IDLE }).map(s => s.userId);

test('newly connected user keeps full 15 min grace', () => {
  assert.deepEqual(run([mk('a', 0)], [], 14 * MIN), []);
  assert.deepEqual(run([mk('a', 0)], [], 15 * MIN), ['a']);
});
test('running job: never idle, however long', () => {
  const jobs = [['j1', { userId: 'a', status: 'running' }]];
  assert.deepEqual(run([mk('a', 0)], jobs, 10 * 60 * MIN), []);
});
test('after job finishes, counts 15 min from the finish', () => {
  const jobs = [['j1', { userId: 'a', status: 'done' }]];
  assert.deepEqual(run([mk('a', 100 * MIN)], jobs, 114 * MIN), []);
  assert.deepEqual(run([mk('a', 100 * MIN)], jobs, 115 * MIN), ['a']);
});
test('other users job does not protect me', () => {
  const jobs = [['j1', { userId: 'b', status: 'running' }]];
  assert.deepEqual(run([mk('a', 0), mk('b', 0)], jobs, 20 * MIN), ['a']);
});
test('sessions without a browser are ignored; reconnect timer counts as holding one', () => {
  assert.deepEqual(run([mk('a', 0, { client: null })], [], 99 * MIN), []);
  assert.deepEqual(run([mk('a', 0, { client: null, reconnectTimer: 1 })], [], 99 * MIN), ['a']);
  assert.equal(countActive(new Map([['a', mk('a', 0)], ['b', mk('b', 0, { client: null })]])), 1);
});
test('polling is passive, real actions are not', () => {
  assert.ok(isPassiveRequest('GET', '/status'));
  assert.ok(isPassiveRequest('GET', '/jobs/job_1'));
  assert.ok(isPassiveRequest('GET', '/auth/me'));
  assert.ok(!isPassiveRequest('POST', '/send'));
  assert.ok(!isPassiveRequest('POST', '/connect'));
  assert.ok(!isPassiveRequest('PUT', '/draft'));
  assert.ok(!isPassiveRequest('GET', '/sheet/fetch'));
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createPage, plain, deferred, persistedQueue } = require('./helpers/practicePage');

const root = path.resolve(__dirname, '../miniprogram');
const componentName = 'student-binding-reminder';
const source = () => fs.readFileSync(path.join(root, 'components', componentName, componentName + '.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness({ storage = {}, getOwner = () => null, restore = async () => null, knownUnbound = () => false } = {}) {
  const calls = { restore: [], events: [], navigation: [], forms: 0 };
  const wx = {
    getStorageSync: key => storage[key],
    setStorageSync: (key, value) => { storage[key] = value; },
    navigateTo: ({ url }) => calls.navigation.push(url),
    showToast() {}
  };
  const preferences = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'utils/practicePreferences.js'), 'utf8'), { wx, module: preferences });
  const utils = {
    'practiceAuth.js': {
      getOwner, hasCachedUnboundBinding: knownUnbound,
      async restoreDataBinding(account, current) {
        calls.restore.push(account);
        return restore(account, current);
      }
    },
    'practicePreferences.js': preferences.exports,
    'studentBindingEntry.js': { openBindingForm() { calls.forms++; } }
  };
  let definition;
  vm.runInNewContext(source(), {
    wx, console, getApp: () => ({}),
    require: name => { const util = utils[path.basename(name)]; assert.ok(util, name); return util; },
    Component: value => { definition = value; }
  });
  function mount(properties = {}, onEvent = () => {}) {
    const data = { ...structuredClone(definition.data),
      ...Object.fromEntries(Object.entries(definition.properties).map(([name, property]) => [name, property.value])),
      ...properties };
    const component = { ...definition.methods, properties: data, data,
      setData(patch) { Object.assign(data, patch); },
      triggerEvent(name, detail) { calls.events.push(name); onEvent(name, detail); }
    };
    return {
      component, data,
      ready: () => definition.lifetimes.ready.call(component),
      show: () => definition.pageLifetimes.show.call(component),
      hide: () => definition.pageLifetimes.hide.call(component),
      detach: () => definition.lifetimes.detached.call(component),
      update(name, value) { data[name] = value; definition.observers[name]?.call(component, value); },
      dismiss(action = 'later') { component.dismiss({ currentTarget: { dataset: { action } } }); },
      optOut() { component.selectOptOut({ detail: { value: ['hide'] } }); }
    };
  }
  return { mount, storage, calls };
}

test('each registered page, including subpackages, mounts the globally registered reminder exactly once', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));
  assert.equal(config.usingComponents[componentName], '/components/student-binding-reminder/student-binding-reminder');
  const routes = [...config.pages, ...config.subPackages.flatMap(pkg => pkg.pages.map(page => pkg.root + '/' + page))];
  for (const route of routes) {
    const template = fs.readFileSync(path.join(root, route + '.wxml'), 'utf8');
    assert.equal((template.match(/<student-binding-reminder\b/g) || []).length, 1, route);
  }
});

test('temporary dismissal lasts one visit and deliberate opt-out persists across pages only for that account', async () => {
  const h = harness({ storage: { userOpenId: 'oz-first' } });
  const page = h.mount();
  page.show(); page.ready();
  await settle();
  assert.equal(h.calls.restore.length, 1, 'show and ready start one visit');
  assert.equal(page.data.visible, true);
  page.dismiss();
  page.update('verify', true);
  await settle();
  assert.equal(page.data.visible, false);
  page.hide(); page.show();
  await settle();
  assert.equal(page.data.visible, true);
  page.optOut(); page.dismiss(); page.detach();
  const next = h.mount();
  next.ready();
  await settle();
  assert.equal(next.data.visible, false);
  next.hide();
  h.storage.userOpenId = 'oz-other';
  next.show();
  await settle();
  assert.equal(next.data.visible, true);
  next.detach();
});

test('forced verification handles a remotely unbound cached owner once per visit despite simultaneous refresh errors', async () => {
  let owner = { openid: 'oz-stale', studentNumber: 'BJ001', bindingVersion: 'v1' };
  const pending = deferred();
  const h = harness({ storage: { userOpenId: owner.openid }, getOwner: () => owner,
    restore: async () => { await pending.promise; owner = null; return null; } });
  const page = h.mount();
  page.ready();
  assert.equal(page.data.visible, false);
  page.update('verify', true);
  page.update('verify', true);
  assert.equal(h.calls.restore.length, 1);
  pending.resolve();
  await settle();
  assert.equal(page.data.visible, true);
  assert.deepEqual(h.calls.events, ['bindingchange']);
  page.dismiss();
  page.update('verify', true);
  await settle();
  assert.equal(page.data.visible, false);
  assert.equal(h.calls.restore.length, 1);
  page.detach();
});

test('offline accounts see a binding reminder only with explicit same-account unbound data and no opt-out', async () => {
  for (const known of [false, true]) {
    const h = harness({ storage: { userOpenId: 'oz-offline' }, restore: async () => { throw Error('离线'); },
      knownUnbound: account => known && account === 'oz-offline' });
    const page = h.mount();
    page.ready();
    await settle();
    assert.equal(page.data.visible, known);
    page.hide();
    h.storage['student_binding_reminder_hidden:account:oz-offline'] = true;
    page.show();
    await settle();
    assert.equal(page.data.visible, false);
    page.detach();
  }
});

test('late binding responses for a hidden page, detached component or different account never trigger reminders', async () => {
  for (const transition of ['hide', 'detach', 'switch']) {
    const pending = deferred();
    const h = harness({ storage: { userOpenId: 'oz-student' }, restore: () => pending.promise });
    const page = h.mount();
    page.ready();
    assert.equal(page.data.visible, false);
    if (transition === 'switch') h.storage.userOpenId = 'oz-other';
    else page[transition]();
    pending.resolve(null);
    await settle();
    assert.equal(page.data.visible, false, transition);
    assert.deepEqual(h.calls.events, [], transition);
    if (transition !== 'detach') page.detach();
  }
});

test('an opt-out tap from a stale dialog cannot save a preference or open a form for a new account', async () => {
  const h = harness({ storage: { userOpenId: 'oz-first' } });
  const page = h.mount();
  page.ready();
  await settle();
  page.optOut();
  h.storage.userOpenId = 'oz-next';
  page.dismiss('bind');
  assert.deepEqual(h.storage, { userOpenId: 'oz-next' });
  assert.equal(h.calls.forms, 0);
  assert.deepEqual(h.calls.navigation, []);
  page.detach();
});

test('binding action routes guests to login and signed-in users to Me, while those pages handle the action in place', async () => {
  for (const [account, host, expected] of [
    ['', '', 'login'], ['local_123', 'profile', 'requestlogin'],
    ['oz-numberless', '', 'form'], ['oz-numberless', 'me', 'requestbind']
  ]) {
    const h = harness({ storage: { userOpenId: account }, knownUnbound: () => true });
    const page = h.mount({ host });
    page.ready();
    await settle();
    assert.equal(page.data.visible, true, host || account);
    const eventsBeforeTap = h.calls.events.length;
    page.dismiss('bind');
    assert.deepEqual(h.calls.navigation, expected === 'login' ? ['/pages/profile/profile?from=studentBinding'] : []);
    assert.equal(h.calls.forms, Number(expected === 'form'));
    assert.deepEqual(h.calls.events.slice(eventsBeforeTap), expected.startsWith('request') ? [expected] : []);
    if (host === 'me') assert.equal(h.calls.restore.length, 0);
    page.detach();
  }
});

test('login and binding destinations can defer the reminder during the user’s active binding flow', async () => {
  const template = fs.readFileSync(path.join(root, 'components', componentName, componentName + '.wxml'), 'utf8');
  assert.match(template, /wx:if="\{\{\s*visible\s*&&\s*!deferred\s*\}\}"/);
  const me = fs.readFileSync(path.join(root, 'pages/me/me.wxml'), 'utf8');
  assert.match(me, /<student-binding-reminder\b[^>]*\bdeferred="[^"]*bijingShowBindInput[^"]*"/);
  const profile = fs.readFileSync(path.join(root, 'pages/profile/profile.wxml'), 'utf8');
  assert.match(profile, /<student-binding-reminder\b[^>]*\bwx:if="[^"]*!openBindingAfterLogin[^"]*"/);
  for (const host of ['me', 'profile']) {
    const h = harness({ storage: { userOpenId: host === 'me' ? 'oz-current' : '' }, knownUnbound: () => true });
    const page = h.mount({ host, deferred: true });
    page.ready(); page.show();
    await settle();
    assert.equal(page.data.visible && !page.data.deferred, false, host);
    page.detach();
  }
});

test('restoring the same account binding preserves and saves a practice draft opened from the home shortcut', async () => {
  const pending = deferred(), writes = [];
  const owner = { openid: 'oz-returning', studentNumber: 'BJ008', bindingVersion: 'v1' };
  const records = createPage({ screen: 'home',
    queueFactory: persistedQueue({ create: async (type, payload, requestId, savedOwner) => {
      writes.push({ type, content: payload.content, owner: plain(savedOwner) });
      return { id: 1 };
    } })
  });
  records.changeOwner(null);
  records.storage.userOpenId = owner.openid;
  records.storage.practiceRecordEntry = 'observation';
  const h = harness({ storage: records.storage, getOwner: () => records.customApi.getOwner(), restore: async () => {
    await pending.promise;
    records.changeOwner(owner);
    return owner;
  } });
  const reminder = h.mount({}, (name, detail) => {
    if (name === 'bindingchange') records.page.onBindingChange({ detail });
  });
  records.page.onShow();
  reminder.ready();
  assert.equal(records.page.data.showForm, true);
  assert.equal(records.page.data.formType, 'observation');
  records.page.onFormContent({ detail: { value: '恢复绑定之前的草稿' } });
  pending.resolve();
  await settle();
  assert.deepEqual(h.calls.events, ['bindingchange']);
  assert.equal(reminder.data.visible, false);
  assert.equal(records.page.data.showForm, true);
  assert.equal(records.page.data.formContent, '恢复绑定之前的草稿');
  await records.page.saveForm();
  assert.deepEqual(writes, [{ type: 'observation', content: '恢复绑定之前的草稿', owner }]);
  assert.equal(records.page.data.showForm, false);
  reminder.detach();
  records.page.onHide();
});

test('pulling down on Records retries an unknown offline binding and reads the recovered student’s records', async () => {
  const pending = deferred();
  const read = () => {
    if (!records.customApi.getOwner()) throw Object.assign(new Error('请先绑定'), { code: 'AUTH_REQUIRED' });
    return {};
  };
  const records = createPage({ screen: 'home', feed: read, summary: read });
  records.changeOwner(null);
  records.storage.userOpenId = 'oz-returning';
  const h = harness({ storage: records.storage, getOwner: () => records.customApi.getOwner(), restore: async account => {
    if (h.calls.restore.length === 1) throw Error('离线');
    await pending.promise;
    const owner = { openid: account, studentNumber: 'BJ008', bindingVersion: 'v1' };
    records.changeOwner(owner);
    return owner;
  } });
  const reminder = h.mount({}, (name, detail) => {
    if (name === 'bindingchange') records.page.onBindingChange({ detail });
  });
  records.page.selectComponent = selector => selector === '#binding-reminder' ? reminder.component : null;
  records.page.onShow();
  reminder.ready();
  await settle();
  assert.equal(h.calls.restore.length, 1);
  assert.equal(reminder.data.visible, false);
  const refresh = records.page.onPullDownRefresh();
  await settle();
  assert.equal(h.calls.restore.length, 2);
  pending.resolve();
  await refresh;
  await settle();
  assert.equal(h.calls.restore.length, 2);
  assert.deepEqual(h.calls.events, ['bindingchange']);
  assert.equal(records.page.data.homeLoaded, true);
  assert.equal(records.page.data.todayLoaded, true);
  assert.equal(reminder.data.visible, false);
  records.page.onHide();
  reminder.detach();
});

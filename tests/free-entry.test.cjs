/**
 * Free-entry / door-access unit tests.
 *
 * Same trick as the other suites — transpile the TypeScript source
 * in-memory and run it in a VM, so there is no build step and no browser.
 * The matrix under test is the pure decision behind POST /api/auth
 * (src/lib/access.ts): host key, party password, free entry, closed room
 * and an unconfigured server.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function transpileTs(code, filename = 'module.ts') {
  try {
    const ts = require('typescript');
    return ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
  } catch {
    const babel = require('/usr/share/nodejs/@babel/core');
    return babel.transformSync(code, {
      filename,
      presets: [
        '/usr/share/nodejs/@babel/preset-typescript',
        ...(filename.endsWith('.tsx') ? ['/usr/share/nodejs/@babel/preset-react'] : []),
      ],
      plugins: ['/usr/share/nodejs/@babel/plugin-transform-modules-commonjs'],
    }).code;
  }
}

function load(filePath, globals = {}) {
  const exports = {};
  const moduleObj = { exports };
  const dir = path.dirname(path.resolve(filePath));
  const customRequire = (id) => {
    if (id.startsWith('.')) {
      const resolved = path.resolve(dir, id + (id.endsWith('.ts') ? '' : '.ts'));
      if (fs.existsSync(resolved)) return load(resolved, globals);
    }
    if (id.startsWith('@/')) {
      const resolved = path.resolve('src', id.slice(2) + '.ts');
      if (fs.existsSync(resolved)) return load(resolved, globals);
    }
    return require(id);
  };
  const compiled = transpileTs(fs.readFileSync(filePath, 'utf8'), filePath);
  vm.runInNewContext(compiled, {
    exports,
    module: moduleObj,
    require: customRequire,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    Math,
    Date,
    JSON,
    Number,
    Infinity,
    Set,
    Map,
    Promise,
    AbortController,
    Error,
    ...globals,
  });
  return moduleObj.exports;
}

const { decideJoin } = load('src/lib/access.ts');

/** Sensible defaults: configured server, doors open, password mode. */
const base = {
  asAdmin: false,
  freeEntry: false,
  isOpen: true,
  authConfigured: true,
  partyPasswordOk: true,
};

test('free entry lets a password-less guest straight in', () => {
  const verdict = decideJoin({ ...base, freeEntry: true, partyPasswordOk: false });
  assert.equal(verdict.allowed, true);
  // No password was checked, so the route must not rate-limit the join.
  assert.equal(verdict.passwordWasChecked, false);
});

test('free entry does not resurrect a closed room', () => {
  const verdict = decideJoin({ ...base, freeEntry: true, isOpen: false, partyPasswordOk: false });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.denial, 'closed');
});

test('free entry works even if the party password was never set', () => {
  // Turning free entry on required the host password at toggle time, so
  // honouring it afterwards must not depend on PARTY_PASSWORD still existing.
  const verdict = decideJoin({
    ...base,
    freeEntry: true,
    authConfigured: false,
    partyPasswordOk: false,
  });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.passwordWasChecked, false);
});

test('password mode still requires the right vibe code', () => {
  assert.equal(decideJoin(base).allowed, true);
  assert.equal(decideJoin(base).passwordWasChecked, true);

  const wrong = decideJoin({ ...base, partyPasswordOk: false });
  assert.equal(wrong.allowed, false);
  assert.equal(wrong.denial, 'wrong-password');
});

test('password mode fails closed when the server is not configured', () => {
  const verdict = decideJoin({ ...base, authConfigured: false, partyPasswordOk: false });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.denial, 'not-configured');
});

test('denial precedence: config, then password, then closed', () => {
  // An unconfigured room reports configuration before anything else…
  assert.equal(
    decideJoin({ ...base, authConfigured: false, isOpen: false, partyPasswordOk: false }).denial,
    'not-configured'
  );
  // …a wrong password is reported before the closed door (matches the
  // long-standing /api/auth behaviour)…
  assert.equal(
    decideJoin({ ...base, isOpen: false, partyPasswordOk: false }).denial,
    'wrong-password'
  );
  // …and the right password into a closed room is simply "closed".
  assert.equal(
    decideJoin({ ...base, isOpen: false, partyPasswordOk: true }).denial,
    'closed'
  );
});

test('the host key bypasses passwords, the closed door and configuration', () => {
  const verdict = decideJoin({
    asAdmin: true,
    freeEntry: false,
    isOpen: false,
    authConfigured: false,
    partyPasswordOk: false,
  });
  assert.equal(verdict.allowed, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadWlConfig } from '../lib/config.js';

const cli = fileURLToPath(new URL('../bin/wl-skills-test.js', import.meta.url));
function project(t, config) {
  const cwd = mkdtempSync(join(tmpdir(), 'wl-profile-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file, data) => writeFileSync(join(cwd, file), typeof data === 'string' ? data : JSON.stringify(data));
  write('wl-test.config.json', config);
  write('intercept.mjs', "import {writeFileSync} from 'node:fs';globalThis.fetch=async url=>{writeFileSync('requested',String(url));throw new Error('unexpected request')}");
  const invoke = (...args) => spawnSync(process.execPath, ['--import', './intercept.mjs', cli, ...args], { cwd, encoding: 'utf8' });
  return { cwd, write, invoke };
}

test('CLI rejects invalid destinations and missing credentials before any request or report', t => {
  const { cwd, write, invoke } = project(t, {profiles:{default:{baseUrl:'https://default.invalid', token:'secret-value'}, sit:{baseUrl:'https://sit.invalid'}}});
  const rejected = (message, ...args) => {
    const result = invoke(...args);
    assert.equal(existsSync(join(cwd, 'requested')), false, args.join(' '));
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr + result.stdout, /secret-value|default\.invalid/);
    assert.ok(!existsSync(join(cwd, 'test-reports')));
  };
  rejected(/档案/, 'dict-sync', '--profile', 'sti');
  rejected(/档案/, 'run-api', '--profile', 'constructor', '--contract', 'input.json');
  rejected(/--profile/, 'dict-sync', '--profile=');
  rejected(/--config/, 'run-api', '--config', 'missing.json', '--contract', 'input.json');
  rejected(/--base-url/, 'dict-sync', '--base-url', 'https://wrong.invalid');
  rejected(/--base-url/, 'dict-sync', '--base-url');
  write('wl-test.config.json', '{"token":"secret-value", oops}');
  rejected(/JSON/, 'dict-sync', '--base-url', 'https://target.invalid');
  write('wl-test.config.json', { profiles:{sit:{token:'$WL_TEST_MISSING_XYZ', baseUrl:'https://sit.invalid'}} });
  rejected(/WL_TEST_MISSING_XYZ/, 'dict-sync', '--profile', 'sit');
  write('wl-test.config.json', { profiles:{sit:{}} });
  rejected(/baseUrl/, 'run-api', '--profile', 'sit', '--contract', 'input.json');
});

test('loading projects in sequence keeps credentials local and honors shell overrides', t => {
  const config = { baseUrl: 'https://local.invalid', token: '$WL_PROJECT_LOCAL_TOKEN', auth: {passwordEnv:'WL_PROJECT_LOCAL_TOKEN'} };
  const key = 'WL_PROJECT_LOCAL_TOKEN';
  const previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  delete process.env[key];
  for (const value of ['first', 'second']) {
    const { cwd, write } = project(t, config);
    write('.env', key + '=' + value);
    const found = loadWlConfig({cwd}).config;
    assert.equal(found.token, value);
    assert.equal(found.auth.password, value);
    assert.equal(process.env[key], undefined);
    process.env[key] = 'shell';
    assert.equal(loadWlConfig({cwd}).config.token, 'shell');
    delete process.env[key];
  }
});

test('named environments inherit shared options but never credentials for a different origin', t => {
  const { cwd, write } = project(t, {});
  write('custom.json', {dictFile:'dict.json', profiles:{
    default:{baseUrl:'https://a.invalid', token:'$WL_UNSET_DEFAULT_KEY', noPermToken:'other', auth:{username:'old'}},
    sit:{baseUrl:'https://b.invalid', token:'new'},
  }});
  const result = loadWlConfig({cwd, config:'custom.json', profile:'sit'});
  assert.deepEqual(result.config, {baseUrl:'https://b.invalid', token:'new', dictFile:'dict.json'});
  write('custom.json', {baseUrl:'https://a.invalid', token:'keep', profiles:{sit:{baseUrl:'https://a.invalid/v1'}}});
  assert.equal(loadWlConfig({cwd, config:'custom.json', profile:'sit'}).config.token, 'keep');
});

test('setup 旧骨架只提供 token 也可用，不需要配置可选的登录账号', t => {
  const { cwd, write } = project(t, { profiles:{ default:{baseUrl:'http://localhost:8080'}, sit:{baseUrl:'https://qa.invalid',token:'$WL_TEST_SIT_MOCK_TOKEN'}},
    auth:{usernameEnv:'WL_TEST_USER_NOT_SET',passwordEnv:'WL_TEST_PASS_NOT_SET'} });
  write('.env', 'WL_TEST_SIT_MOCK_TOKEN=mock');
  const result = loadWlConfig({cwd,profile:'sit'});
  assert.equal(result.config.token, 'mock');
  assert.equal(result.config.auth, undefined);
  write('.env','');
  const cli = loadWlConfig({cwd,profile:'sit',cli:{token:'explicit'}});
  assert.deepEqual(cli.config, {baseUrl:'https://qa.invalid'});
});

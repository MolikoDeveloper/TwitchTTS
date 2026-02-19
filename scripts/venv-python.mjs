#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('Pass arguments to run inside the virtualenv, e.g. "-m pip install -r requirements.txt".');
  process.exit(1);
}

const venvPython = join(
  'python',
  '.venv',
  process.platform === 'win32' ? 'Scripts' : 'bin',
  process.platform === 'win32' ? 'python.exe' : 'python'
);

if (!existsSync(venvPython)) {
  console.error('Virtualenv not found. Run "bun run py:venv" first.');
  process.exit(1);
}

const res = spawnSync(venvPython, args, {stdio: 'inherit'});
if (res.error) {
  console.error(res.error.message);
}

process.exit(res.status ?? 1);

#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

const venvDir = join('python', '.venv');
const candidates = [
  ['/opt/homebrew/bin/python3.11'],
  ['python3.11'],
  ['python3'],
  ['python'],
  ['py', '-3'],
];

function findPython() {
  for (const parts of candidates) {
    const [cmd, ...args] = parts;
    const res = spawnSync(cmd, [...args, '--version'], {stdio: 'inherit'});
    if (res.status === 0) {
      return {cmd, args};
    }
  }
  return null;
}

const python = findPython();
if (!python) {
  console.error('Python 3 not found. Install Python 3 and ensure it is on PATH.');
  process.exit(1);
}

const venvPython = join(
  venvDir,
  process.platform === 'win32' ? 'Scripts' : 'bin',
  process.platform === 'win32' ? 'python.exe' : 'python'
);

console.log(`Using python: ${python.cmd} ${python.args.join(' ')}`.trim());
if (existsSync(venvPython)) {
  console.log(`Virtual environment already exists at ${venvDir}, skipping creation.`);
} else {
  const create = spawnSync(python.cmd, [...python.args, '-m', 'venv', '--without-pip', venvDir], {stdio: 'inherit'});
  if (create.status !== 0) {
    process.exit(create.status ?? 1);
  }
}

if (!existsSync(venvPython)) {
  console.error(`Virtualenv created but python not found at ${venvPython}`);
  process.exit(1);
}

const ensurePip = spawnSync(venvPython, ['-m', 'pip', '--version'], {stdio: 'inherit'});
if (ensurePip.status !== 0) {
  console.log('Installing pip into virtualenv via ensurepip...');
  const installPip = spawnSync(venvPython, ['-m', 'ensurepip', '--upgrade'], {stdio: 'inherit'});
  if (installPip.status !== 0) {
    process.exit(installPip.status ?? 1);
  }
}

console.log(`Virtual environment ready at ${venvDir}`);

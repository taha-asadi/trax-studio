import { spawn } from 'node:child_process';
const build = spawn('npm', ['run', 'build'], { stdio: 'inherit' });
build.on('exit', (code) => {
  if (code) process.exit(code);
  const app = spawn('node_modules/.bin/electron', ['.'], { stdio: 'inherit' });
  app.on('exit', (c) => process.exit(c ?? 0));
});

import { startApp } from './server.mjs';
import { DEFAULT_PORT, PROJECT_ROOT } from './config.mjs';

const rawPort = process.env.PORT ? Number(process.env.PORT) : DEFAULT_PORT;
const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;

try {
  await startApp({ root: PROJECT_ROOT, port, exitOnShutdown: true });
} catch (err) {
  if (err?.code === 'EADDRINUSE') {
    console.error(`启动失败：端口 ${port} 已经被其他程序占用。`);
    console.error('请关闭占用该端口的程序，或确认本程序是否已经在运行。');
  } else {
    console.error(`启动失败：${err?.message || err}`);
  }
  process.exit(1);
}

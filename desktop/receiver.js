'use strict';

// Run the protocol stack and native Node dependencies in the bundled Node
// runtime. Losing the desktop parent's IPC channel also releases its receiver.
const { createAppServer } = require('../src/server');
const startup = createAppServer();
process.on('message', async message => {
  if (message?.type !== 'music:import' || !Number.isSafeInteger(message.id) || !Array.isArray(message.filePaths)) return;
  let data;
  try {
    const { count, skipped, firstId } = await (await startup).music.addLocal(message.filePaths);
    data = { count, skipped, firstId };
  } catch (error) {
    // Filesystem errors can contain private paths. Never send them to the page.
    data = { error: error.status ? error.message : '导入失败，请检查音乐文件及读取权限' };
  }
  if (process.connected) process.send({ type: 'music:imported', id: message.id, data }, () => {});
});
process.once('disconnect', async () => {
  const deadline = setTimeout(() => process.exit(1), 8000);
  try { await (await startup).close(); }
  finally { clearTimeout(deadline); process.exit(0); }
});
startup.then(() => {
  if (process.connected) process.send('ready');
}).catch(error => {
  console.error(error);
  process.exit(1);
});

'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { audioMime } = require('./music-source');

function stream(music, req, res, next) {
  const item = music.active;
  if (!item || req.path !== item.path) return res.sendStatus(404);
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  if (item.online) return require('./lx/audio').stream(music, item, req, res);
  if (item.file) {
    res.type(item.info.mimeType || audioMime(item.file));
    return res.sendFile(item.file, { cacheControl: false, acceptRanges: true, dotfiles: 'allow' }, error => {
      if (!error || res.headersSent) return;
      if (error.status === 416) {
        if (error.headers?.['Content-Range']) res.set('Content-Range', error.headers['Content-Range']);
        return res.status(416).end();
      }
      res.sendStatus(404);
    });
  }
  // Preserve range requests, HLS rewriting and site-specific headers. Only the
  // active track's opaque path is put into playback state and diagnostic logs.
  req.query = { url: item.url };
  if (item.context) req.query.headerContext = item.context;
  if (/mpegurl/i.test(item.info.mimeType)) req.query.hls = '1';
  else req.observeAudio = upstream => music.observe(item, upstream);
  req.url = '/api/proxy?' + new URLSearchParams(req.query);
  next();
}

function musicRouter(music) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.headers.origin && URL.parse(req.headers.origin)?.host !== req.headers.host)
      return res.status(403).json({ error: '请从 MobileTV 页面操作' });
    next();
  });
  const task = (fn, incremental = false) => async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    const stream = incremental && req.get('accept') === 'application/x-ndjson';
    const send = event => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
      res.write(JSON.stringify(event) + '\n');
    };
    try {
      const result = await fn(req.body || {}, controller.signal, req, stream ? queue => send({ queue }) : undefined);
      if (stream) { send({ queue: result, done: true }); res.end(); }
      else res.json(result);
    } catch (err) {
      if (res.destroyed) return;
      const code = err.name === 'TimeoutError' ? 504 : err.name === 'AbortError' ? 409 :
        Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 400;
      const message = code === 504 ? '音乐源响应超时，请稍后重试' :
        err.name === 'AbortError' ? '已切换到新的播放请求' : err.message || '音乐加载失败';
      const error = message.replace(/https?:\/\/\S+/g, '源站').slice(0, 180);
      if (res.headersSent) { send({ error, done: true }); res.end(); }
      else res.status(code).json({ error });
    }
  };

  let upload;
  router.post('/upload', (req, res, next) => {
    if (!upload) {
      const multer = require('multer');
      const storage = multer.diskStorage({
        destination: music.copies,
        filename(request, file, done) {
          done(null, randomUUID() + path.extname(file.originalname).toLowerCase());
        },
      });
      upload = multer({
        storage, limits: { files: 1, fields: 0, fileSize: 512 * 1024 * 1024 },
        // Skip rejected files so Multer drains the body before the socket is reused.
        fileFilter(request, file, done) {
          const extension = path.extname(file.originalname);
          done(null, /^\.[a-z0-9]+$/i.test(extension) && Boolean(audioMime(extension)));
        },
      }).single('file');
    }
    upload(req, res, error => {
      if (!error && req.file) return next();
      const tooLarge = error?.code === 'LIMIT_FILE_SIZE';
      res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? '单首音乐不能超过 512 MB' : '无法保存，请选择有效音频文件' });
    });
  }, task((body, signal, req) => music.upload(req.file)));
  router.get('/', task(() => music.summary()));
  router.post('/lx/search', task((body, signal, req, preview) => music.searchOnline(body, signal, preview), true));
  router.post('/lx/settings', task(body => music.configureOnline(body)));
  router.post('/source', task((body, signal) => music.addSource(body, signal)));
  router.post('/station', task((body, signal) => music.loadStation(body.id, signal)));
  router.post('/verify', task(body => music.verify(body.id)));
  router.post('/remove', task(body => music.remove(body)));
  router.post('/play', task((body, signal) => music.play(body, signal)));
  router.post('/step', task((body, signal) => music.step(body.sessionId, body.direction, false, signal)));
  router.post('/mode', task(body => music.setMode(body.mode)));
  return router;
}

module.exports = { musicRouter, stream };

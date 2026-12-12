const castState = require('./castState');
const dlna = require('../protocols/dlna-controller');
const { OutputMedia } = require('./output-media');
const { formatDlnaTime, parseDlnaTime } = require('../utils/network');

function fail(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

function publicDevice({ id, name, ip, rendering }) {
  return { id, name, ip, volumeControl: Boolean(rendering) };
}

function seekArgs(position) {
  return { Unit: 'REL_TIME', Target: formatDlnaTime(position) };
}

class OutputService {
  constructor({ network, broadcast, controller = dlna }) {
    this.network = network;
    this.broadcast = broadcast;
    this.controller = controller;
    this.media = new OutputMedia();
    this.active = null;
    this.stopping = Promise.resolve();
    this.onState = snap => this.follow(snap);
    this.onCommand = cmd => {
      if (cmd.type === 'seek' && this.active?.source.seekable) {
        this.enqueue(this.active, 'Seek', seekArgs(cmd.position));
      }
    };
    castState.on('stateChange', this.onState);
    castState.on('command', this.onCommand);
  }

  notice(message) {
    this.broadcast({ type: 'output-notice', data: { message } });
  }

  async discover() {
    const network = this.network();
    if (!network.address) throw fail('没有可用的局域网连接，请检查网卡', 503);
    if (this.scan?.address === network.address) return this.scan.promise;
    this.scan?.abort.abort();
    const abort = new AbortController();
    const scan = { address: network.address, abort };
    this.scan = scan;
    scan.promise = this.controller.discover({ ...network, signal: abort.signal })
      .then(devices => {
        if (this.scan !== scan) throw fail('网络已变更，请重新搜索');
        this.found = { address: network.address, devices, expires: Date.now() + 90000 };
        return devices.map(publicDevice);
      }).finally(() => { if (this.scan === scan) this.scan = null; });
    return scan.promise;
  }

  async connect({ id, sessionId }) {
    const snap = castState.getSnapshot();
    if (sessionId !== snap.sessionId || !snap.url || snap.mediaType !== 'video') {
      throw fail('请先播放要投屏的视频，再选择设备');
    }
    if (this.active) throw fail('已有投屏连接，请先切回本机');
    const network = this.network();
    const device = this.found?.devices.find(item => item.id === id);
    if (!device || this.found.address !== network.address || this.found.expires < Date.now()) {
      throw fail('设备列表已更新，请重新搜索并选择设备');
    }
    return this.start(device, snap, network);
  }

  setStatus(job, status, settings = {}, publish = true) {
    const { id, name, rendering } = job.device;
    job.status = status;
    job.last = { ...castState.getSnapshot(), ...settings };
    castState.setOutput({
      id, name, status, volumeControl: Boolean(rendering), seekable: job.source.seekable,
    }, settings, publish);
  }

  async send(job, action, args) {
    const signal = job.abort.signal;
    signal.throwIfAborted();
    const result = await this.controller.command(job.device, action, args, signal);
    signal.throwIfAborted();
    return result;
  }

  async readVolume(job) {
    if (!job.device.rendering) return {};
    // Optional rendering actions must not delay playback on a slow receiver.
    const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(900)]);
    const [level, mute] = await Promise.all([
      this.controller.command(job.device, 'GetVolume', {}, signal).catch(() => null),
      this.controller.command(job.device, 'GetMute', {}, signal).catch(() => null),
    ]);
    const result = {};
    const volume = Number(level?.CurrentVolume);
    if (Number.isFinite(volume) && volume >= 0 && volume <= 100) result.volume = volume;
    if (mute?.CurrentMute != null) result.muted = /^(true|1)$/i.test(mute.CurrentMute);
    return result;
  }

  async start(device, snap, network, replacing = false) {
    const source = this.media.open(snap, { ...network, ip: device.ip });
    const job = {
      device, source, sessionId: snap.sessionId, protocol: snap.protocol, address: network.address,
      abort: new AbortController(), queue: new Map(), revision: 0, failures: 0, polls: 0,
    };
    this.active = job;
    // During a channel/episode change, extend the existing state event before
    // the server broadcasts it. There must be no intermediate local playback.
    this.setStatus(job, 'connecting', {}, !replacing);
    if (replacing) Object.assign(snap, castState.getSnapshot());
    try {
      await this.stopping;
      job.abort.signal.throwIfAborted();
      const { url, mime, offset = 0 } = source;
      const duration = snap.metadata.isLive ? 0 : Math.max(0, snap.duration - offset);
      await this.send(job, 'SetAVTransportURI', {
        CurrentURI: url, CurrentURIMetaData: dlna.metadata(snap.metadata.title, url, mime, duration, snap.metadata.isLive),
      });
      job.started = true;
      await this.send(job, 'Play');
      if (source.seekable && snap.position >= 1) {
        try {
          await this.send(job, 'Seek', seekArgs(snap.position));
        } catch (err) {
          job.abort.signal.throwIfAborted();
          source.seekable = false;
          this.notice('设备暂不支持跳转，将从头播放');
        }
      }
      if (castState.state.status === 'PAUSED') await this.send(job, 'Pause');
      const volume = await this.readVolume(job);
      job.abort.signal.throwIfAborted();
      this.setStatus(job, 'connected', volume);
      this.schedule(job, 300);
      return castState.getSnapshot();
    } catch (error) {
      if (this.active !== job || job.abort.signal.aborted) throw fail('投屏已取消或播放内容已切换');
      await this.disconnect({ sessionId: job.sessionId });
      throw error;
    }
  }

  follow(snap) {
    const job = this.active;
    if (!job) return;
    if (snap.sessionId !== job.sessionId || !snap.url || ['IDLE', 'STOPPED'].includes(snap.status)) {
      this.active = null;
      this.retire(job);
      const network = this.network();
      if (snap.url && snap.mediaType === 'video' && snap.protocol === job.protocol &&
          ['Live', 'Library'].includes(snap.protocol) && job.status !== 'returning' && network.address === job.address) {
        this.start(job.device, snap, network, true).catch(error => {
          if (castState.state.sessionId === snap.sessionId && !this.active) this.notice(error.message);
        });
      }
      return;
    }
    if (job.status !== 'connected') return;
    const prev = job.last;
    job.last = snap;
    if (prev.status !== snap.status && ['PAUSED', 'PLAYING'].includes(snap.status)) {
      this.enqueue(job, snap.status === 'PAUSED' ? 'Pause' : 'Play');
    }
    if (job.device.rendering) {
      if (prev.volume !== snap.volume) this.enqueue(job, 'SetVolume', { DesiredVolume: snap.volume });
      if (prev.muted !== snap.muted) this.enqueue(job, 'SetMute', { DesiredMute: snap.muted });
    }
  }

  // Serialize transport changes and coalesce bursts from dragging a slider.
  async enqueue(job, action, args) {
    if (job.status !== 'connected') return;
    job.revision++;
    job.queue.set(['Pause', 'Play'].includes(action) ? 'playback' : action, { action, args });
    if (job.sending) return;
    job.sending = true;
    while (job.queue.size && !job.abort.signal.aborted) {
      const [key, command] = job.queue.entries().next().value;
      job.queue.delete(key);
      try {
        await this.send(job, command.action, command.args);
      } catch (error) {
        if (!job.abort.signal.aborted) {
          this.notice(error.message);
          if (command.action === 'Seek') {
            job.source.seekable = false;
            this.setStatus(job, 'connected');
          }
        }
      }
    }
    job.sending = false;
    this.schedule(job, 250);
  }

  schedule(job, delay) {
    if (job.abort.signal.aborted) return;
    clearTimeout(job.timer);
    job.timer = setTimeout(() => this.poll(job), delay);
    job.timer.unref();
  }

  async poll(job) {
    if (job.abort.signal.aborted || job.polling) return;
    if (job.sending) return this.schedule(job, 500);
    job.polling = true;
    const revision = job.revision;
    try {
      const [transport, info, volume] = await Promise.all([
        this.send(job, 'GetTransportInfo'),
        this.send(job, 'GetPositionInfo').catch(() => ({})),
        job.polls++ % 4 === 0 ? this.readVolume(job) : {},
      ]);
      if (job.abort.signal.aborted || job.revision !== revision) return;
      const state = transport.CurrentTransportState;
      if (!state) throw new Error('未收到设备播放状态');
      job.failures = 0;
      const { url, offset = 0 } = job.source;
      // HLS renderers may report the current variant or segment instead of the master URL.
      if (/^https?:/i.test(info.TrackURI) && !info.TrackURI.startsWith(new URL('.', url).href)) {
        this.lost(job, '设备已在播放其他内容，已切回本机并暂停');
        return;
      }
      const snap = castState.getSnapshot();
      const live = snap.metadata.isLive;
      const duration = live ? 0 : (parseDlnaTime(info.TrackDuration) || 0);
      const position = !live && info.RelTime && info.RelTime !== 'NOT_IMPLEMENTED'
        ? parseDlnaTime(info.RelTime) + offset : snap.position;
      const total = duration > 0 ? duration + offset : snap.duration;
      const stopped = ['STOPPED', 'NO_MEDIA_PRESENT'].includes(state);
      const paused = state === 'PAUSED_PLAYBACK';
      const ended = !live && total > 0 && (stopped || paused) && position >= total - 1;
      if (stopped && !ended) {
        // Some renderers briefly report STOPPED while probing a new URL.
        if (job.polls > 2) this.lost(job, '设备已停止播放，已切回本机并暂停');
        return;
      }
      const status = stopped || paused ? 'PAUSED' : state === 'PLAYING' ? 'PLAYING' : snap.status;
      if (Object.keys(volume).some(key => volume[key] !== snap[key])) this.setStatus(job, 'connected', volume);
      job.last.status = status; // Feedback from the TV must not echo as a new command.
      castState.syncFromPlayer({ sessionId: job.sessionId, position, duration: total, status, ended });
      if (ended && !job.ended) {
        this.broadcast({ type: 'output-ended', data: { sessionId: job.sessionId } });
      }
      job.ended = ended;
    } catch {
      if (!job.abort.signal.aborted && ++job.failures >= 3) {
        this.lost(job, '投屏设备失去连接，已切回本机并暂停');
      }
    } finally {
      job.polling = false;
      this.schedule(job, 1500);
    }
  }

  lost(job, message) {
    if (this.active !== job) return;
    this.active = null;
    this.retire(job, false);
    castState.setOutput(null, { status: 'PAUSED' });
    this.notice(message);
  }

  retire(job, stop = true) {
    if (job.abort.signal.aborted) return this.stopping;
    job.abort.abort();
    clearTimeout(job.timer);
    this.media.close();
    if (stop && job.started) {
      this.stopping = this.controller.command(job.device, 'Stop', {}, AbortSignal.timeout(2000))
        .catch(() => this.notice('未能确认设备已停止播放，请在设备上检查'));
    }
    return this.stopping;
  }

  async disconnect({ sessionId }) {
    const job = this.active;
    if (!job || sessionId !== job.sessionId) throw fail('投屏已结束或播放内容已切换');
    this.setStatus(job, 'returning');
    await this.retire(job);
    if (this.active === job) {
      this.active = null;
      castState.setOutput(null);
    }
    return castState.getSnapshot();
  }

  async close() {
    this.scan?.abort.abort();
    castState.off('stateChange', this.onState);
    castState.off('command', this.onCommand);
    if (this.active) {
      this.retire(this.active);
      this.active = null;
      castState.setOutput(null, {}, false);
    }
    await this.stopping;
  }
}

module.exports = { OutputService };

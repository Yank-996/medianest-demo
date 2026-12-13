#!/usr/bin/env node
'use strict';

const path = require('path');

const root = process.cwd();
const media = (...parts) => path.join(root, 'demo', 'media', ...parts);

function library(id, name, type, folder) {
  const dir = media(folder);
  return {
    id,
    name,
    type,
    path: dir,
    paths: [dir],
    kind: 'local',
    enabled: true,
    scanOnStart: true
  };
}

const config = {
  serverName: 'MediaNest Demo',
  port: 8099,
  bind: '0.0.0.0',
  dataDir: 'data',
  cacheDir: 'cache',
  logLevel: 'info',
  ffmpegPath: 'auto',
  ffprobePath: 'auto',
  libraries: [
    library('demo-movies', 'Movies', 'movies', 'Movies'),
    library('demo-tv', 'TV Shows', 'tvshows', 'TV'),
    library('demo-music', 'Music', 'music', 'Music'),
    library('demo-family', 'Family', 'homevideos', 'Family'),
    library('demo-mixed', 'Mixed Inbox', 'mixed', 'Mixed')
  ],
  scan: {
    concurrency: 3,
    schedule: {
      onStart: true,
      mode: 'off',
      intervalMinutes: 360,
      dailyTime: '03:00'
    }
  },
  playback: {
    preferDirectPlay: true,
    maxTranscodeHeight: 1080,
    videoBitrate: '6M',
    audioBitrate: '160k'
  },
  network: {
    proxy: '',
    proxyEnabled: false,
    useSystemProxy: false,
    timeoutMs: 15000,
    retries: 1
  },
  scrape: {
    enabled: false,
    provider: 'auto',
    douban: false,
    tmdbApiKey: '',
    scanAuto: false
  },
  auth: {
    enabled: false,
    token: '',
    usersEnabled: false
  },
  subtitles: {
    enabled: false,
    autoSearch: false,
    language: 'zh-CN',
    libraryDir: '',
    maxResults: 20
  },
  ui: {
    language: 'zh-CN',
    posterSize: 'w342',
    backdropQuality: 70
  }
};

process.stdout.write(JSON.stringify(config, null, 2) + '\n');
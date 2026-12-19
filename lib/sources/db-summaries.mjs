// lib/sources/db-summaries.mjs — SQLite / IndexedDB 会话摘要读取器映射表（discovery-host 与 node-host 共用）
//
// 键集合须与发现层描述符的 sessionsFromHost 一致（由 test/discovery-registry.test.mjs 对账）。

import { readOpencodeDbSummaries } from './opencode.mjs'
import { readOpencoworkSessions } from './opencowork.mjs'
import { readMimocodeDbSummaries } from './mimocode.mjs'
import { readKilocodeDbSummaries } from './kilocode.mjs'
import { readZcodeDbSummaries } from './zcode.mjs'
import { readHermesDbSummaries } from './hermes.mjs'
import { readClineDb } from './cline.mjs'
import { readGooseSessions } from './goose.mjs'
import { readZedThreads } from './zed.mjs'
import { readCrushSessions } from './crush.mjs'
import { readTraeDbSummaries } from './trae.mjs'
import { readTraeCnDbSummaries } from './trae-cn.mjs'
import { readDoubaoSessionSummaries } from './doubao.mjs'

function mapRows(rows, fn) {
  return rows === null ? null : rows.map(fn)
}

function pickSummary(s, overrides) {
  return {
    id: s.id,
    title: s.title,
    directory: s.directory !== undefined ? s.directory : s.cwd,
    createdAt: s.createdAt,
    lastActiveAt: s.lastActiveAt,
    ...overrides,
  }
}

export const DB_SUMMARY_READERS = {
  opencode: (dbPath) => readOpencodeDbSummaries(dbPath).map((s) => pickSummary(s)),
  opencowork: (dbPath) => mapRows(readOpencoworkSessions(dbPath), (s) => pickSummary(s)),
  teleagent: (dbPath) => readOpencodeDbSummaries(dbPath).map((s) => pickSummary(s)),
  mimocode: (dbPath) => readMimocodeDbSummaries(dbPath).map((s) => pickSummary(s)),
  kilocode: (dbPath) => readKilocodeDbSummaries(dbPath).map((s) => pickSummary(s)),
  zcode: (dbPath) => readZcodeDbSummaries(dbPath).map((s) => pickSummary(s)),
  hermes: (dbPath) => mapRows(readHermesDbSummaries(dbPath), (s) => pickSummary(s, { directory: s.cwd })),
  cline: (dbPath) => mapRows(readClineDb(dbPath), (s) => pickSummary(s, {
    prompt: s.prompt,
    directory: s.cwd,
    cwd: s.cwd,
    messagesPath: s.messagesPath,
  })),
  goose: (dbPath) => mapRows(readGooseSessions(dbPath), (s) => pickSummary(s, {
    directory: s.cwd,
    createdAt: s.createdAt ?? undefined,
    lastActiveAt: s.updatedAt ?? undefined,
  })),
  zed: (dbPath) => mapRows(readZedThreads(dbPath), (s) => pickSummary(s, {
    directory: s.cwd,
    createdAt: s.createdAt ? (Date.parse(s.createdAt) || undefined) : undefined,
    lastActiveAt: s.updatedAt ? (Date.parse(s.updatedAt) || undefined) : undefined,
  })),
  crush: (dbPath) => mapRows(readCrushSessions(dbPath), (s) => pickSummary(s, {
    directory: null,
    createdAt: s.createdAt ?? undefined,
    lastActiveAt: s.updatedAt ?? undefined,
  })),
  trae: (dbPath) => readTraeDbSummaries(dbPath).map((s) => pickSummary(s)),
  'trae-cn': (dbPath) => readTraeCnDbSummaries(dbPath),
  doubao: (dbPath) => mapRows(readDoubaoSessionSummaries(dbPath), (s) => pickSummary(s, { directory: null })),
}

export const DB_SUMMARY_FORMATS = Object.freeze(Object.keys(DB_SUMMARY_READERS))

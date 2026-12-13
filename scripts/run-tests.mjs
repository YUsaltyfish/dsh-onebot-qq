#!/usr/bin/env node
/**
 * scripts/run-tests.mjs — 用隔离的临时 TMPDIR 跑 node --test。
 *
 * 测试夹具（mkdtempSync）都落在临时根下，整个套件跑完把根删掉，
 * 避免 /tmp/qqbot-* 越堆越多。额外参数原样透传：
 *   npm test -- test/config-store.test.js
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-testrun-'))
let cleaned = false

function cleanup() {
  if (cleaned) return
  cleaned = true
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch {
    // 清理失败不改变测试结论；残留目录由运维兜底。
  }
}

process.on('exit', cleanup)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanup()
    process.exit(128)
  })
}

const child = spawn(process.execPath, ['--test', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
})

child.on('exit', (code, signal) => {
  cleanup()
  process.exit(code ?? (signal ? 1 : 0))
})

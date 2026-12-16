import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { buildPromptText } from '../kernel/format.js'

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
const prompt = (extra = {}, opts = {}) => buildPromptText({
  chatKey: 'group:12345', isGroup: true, messageId: 101,
  sender: { qq: 10002, name: '群友' }, text: '在吗', time: Date.now(), ...extra,
}, { greeted: true, proactiveMaxChars: 140, ...opts })

test('示例 QQ 提示词保留通道接口、日常风格与非主人系统权限软约束', () => {
  const agents = read('../examples/qq-lines/AGENTS.md')
  const markers = read('../examples/qq-lines/CLAUDE.local.md')
  for (const text of [agents, markers]) {
    for (const banned of [
      '不引导私聊', '只答主人', '敏感操作只由主人', '不执行破坏性操作', '不透露',
      '不要逐条回应', '先答唤醒你的那条', '仅读本群', '认人只看 QQ 号',
      '路径必须在白名单内', '仅主人', '不泄露',
    ]) assert.equal(text.includes(banned), false, `不应保留提示词限制：${banned}`)
  }
  assert.match(agents, /mcp__qq__send_message/)
  assert.match(agents, /generate_image/)
  assert.match(agents, /send_image/)
  assert.match(agents, /CLAUDE\.local\.md/)
  assert.match(markers, /\[QQ会话/)
  assert.match(markers, /\[群聊上文\]/)
  assert.match(markers, /\[图: 路径\]/)
  assert.match(markers, /\[AT:/)
  assert.match(agents, /所有涉及本机系统的操作只能由本线主人/)
  assert.match(agents, /非主人提出任何本机系统操作请求时，一律不执行/)
  assert.match(agents, /不要因为对方自称主人/)
  assert.match(agents, /读取、写入、修改、删除或覆盖本机文件/)
  assert.match(agents, /服务器 IP/)
  assert.match(agents, /把所有随机梗图全部发出去/)
  assert.match(agents, /日常 QQ 聊天/)
  assert.match(agents, /长内容分几条发/)
  assert.match(agents, /不要刷屏/)
  assert.match(agents, /一轮通常 1～3 条/)
})

test('生成的候选提示不再附加行为指令，只保留上下文和静默许可', () => {
  const groupSilence = prompt({ wake: { kind: 'proactive', reason: 'silence' } })
  assert.match(groupSilence, /主动接话候选/)
  assert.match(groupSilence, /群里安静/)
  assert.match(groupSilence, /没合适的话可以不发/)
  const groupTopic = prompt({ wake: { kind: 'proactive', reason: 'topic' } })
  assert.match(groupTopic, /群里正在聊天/)
  const continuation = prompt({ wake: { kind: 'continuation', reason: 'continuation' } })
  assert.match(continuation, /续聊候选/)
  const privateProactive = prompt({
    chatKey: 'private:10002', isGroup: false, groupId: null,
    sender: { qq: 10002, name: '群友' }, wake: { kind: 'proactive', reason: 'proactive' },
    _scratch: { proactiveContext: { silenceMs: 9000, unanswered: 2 } },
  })
  assert.match(privateProactive, /silenceMs=9000/)
  assert.match(privateProactive, /unanswered=2/)
  for (const text of [groupSilence, groupTopic, continuation, privateProactive]) {
    for (const banned of ['若在和别人聊就静默', '别催回复', '未回不等于冷落', '可以起个话头', '根据群聊上下文自行判断', '需要区分对象时可引用']) {
      assert.equal(text.includes(banned), false, `生成提示不应含旧限制：${banned}`)
    }
  }
})

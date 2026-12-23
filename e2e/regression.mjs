import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import net from 'node:net'

const BASE = process.env.BASE_URL || 'http://localhost:8080'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const getState = (page) => page.evaluate(() => window.__avalonState)

async function waitFn(page, desc, fn, arg = undefined, timeout = 15000) {
  try {
    await page.waitForFunction(fn, arg, { timeout })
  } catch {
    const st = await getState(page).catch(() => null)
    throw new Error(`等待超时 [${desc}]：phase=${st?.game?.phase} status=${st?.room?.status} players=${st?.room?.players?.length} room=${st?.room?.code}`)
  }
  return getState(page)
}

const waitPhase = (p, phase, timeout = 15000) =>
  waitFn(p.page, `phase=${phase}`, (ph) => window.__avalonState?.game?.phase === ph, phase, timeout)

async function newPlayer(browser, baseUrl, label) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' })
  context.setDefaultTimeout(12000)
  const r = await context.request.post(`${baseUrl}/api/session`, { data: { nickname: label, avatar: '🦉' } })
  assert.equal(r.status(), 200, `创建会话失败：${await r.text()}`)
  const { user } = await r.json()
  const page = await context.newPage()
  await page.goto(baseUrl)
  await page.waitForFunction(() => window.__avalonState?.me, null, { timeout: 15000 })
  return { label, baseUrl, context, page, userId: user.id }
}

async function createRoomHttp(p) {
  const r = await p.context.request.post(`${p.baseUrl}/api/rooms`, { data: { password: '' } })
  assert.equal(r.status(), 200, `HTTP 建房失败：${await r.text()}`)
  return (await r.json()).code
}

async function joinRoomHttp(p, code) {
  const r = await p.context.request.post(`${p.baseUrl}/api/rooms/${code}/join`, { data: { password: '' } })
  assert.equal(r.status(), 200, `HTTP 进房失败：${await r.text()}`)
}

async function newRoom(browser, n, tag, urlsByIdx) {
  const players = await Promise.all(
    Array.from({ length: n }, (_, i) => newPlayer(browser, urlsByIdx?.[i] || BASE, `${tag}${i + 1}号`)),
  )
  const code = await createRoomHttp(players[0])
  await Promise.all(players.slice(1).map((p) => joinRoomHttp(p, code)))
  await Promise.all(players.map((p) => waitFn(
    p.page,
    '全员进房',
    (arg) => window.__avalonState?.room?.code === arg.code && window.__avalonState?.room?.players?.length === arg.n,
    { code, n },
  )))
  return { players, code, close: () => closeAll(players) }
}

async function closeAll(players) {
  await Promise.allSettled(players.map((p) => p.context.close().catch(() => {})))
}

async function startAndConfirm(players) {
  await players[0].page.getByTestId('start-game-btn').click()
  await Promise.all(players.map((p) => waitPhase(p, 'role_reveal')))
  await Promise.all(players.map((p) => p.page.getByTestId('confirm-role-btn').click()))
  await Promise.all(players.map((p) => waitPhase(p, 'propose')))
}

async function proposeTeam(players, teamIds) {
  const st = await getState(players[0].page)
  const leader = players.find((p) => p.userId === st.game.leader_id)
  await Promise.all(players.map((p) => waitPhase(p, 'propose')))
  for (const id of teamIds) await leader.page.getByTestId(`propose-pick-${id}`).click()
  await leader.page.getByTestId('propose-submit-btn').click()
  await Promise.all(players.map((p) => waitPhase(p, 'vote')))
}

async function rejectRound(players) {
  const st = await getState(players[0].page)
  await proposeTeam(players, st.game.players.slice(0, st.game.team_size).map((x) => x.id))
  await Promise.all(players.map((p) => p.page.getByTestId('vote-reject-btn').click()))
}

// 进程内 TCP 代理：支持冻结（已有连接丢字节、新连接拒绝）和双向延迟
async function startTcpProxy(targetBase, delayMs = 0) {
  const u = new URL(targetBase)
  const state = { frozen: false, delayMs }
  const sockets = new Set()
  const server = net.createServer((client) => {
    client.on('error', () => {})
    if (state.frozen) {
      client.destroy()
      return
    }
    const upstream = net.connect(Number(u.port || 80), u.hostname)
    sockets.add(client)
    sockets.add(upstream)
    const cleanup = () => {
      sockets.delete(client)
      sockets.delete(upstream)
      client.destroy()
      upstream.destroy()
    }
    client.on('close', cleanup)
    upstream.on('close', cleanup)
    upstream.on('error', () => {})
    const forward = (to, chunk) => {
      if (state.frozen) return
      if (state.delayMs > 0) {
        setTimeout(() => { if (!to.destroyed) to.write(chunk) }, state.delayMs)
      } else {
        to.write(chunk)
      }
    }
    client.on('data', (chunk) => forward(upstream, chunk))
    upstream.on('data', (chunk) => forward(client, chunk))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    setFrozen: (v) => { state.frozen = v },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

// a. 末位投票人连点赞成，切换阶段后的 500ms 锁定内不应误出任务牌或误确认
async function scenarioA(browser) {
  const room = await newRoom(browser, 5, '连点')
  const { players } = room
  try {
    await startAndConfirm(players)
    const st = await getState(players[0].page)
    const voter = players[2]
    const others = players.filter((p) => p !== voter)
    const team = [voter.userId, ...others.map((p) => p.userId)].slice(0, st.game.team_size)
    await proposeTeam(players, team)
    await Promise.all(others.map((p) => p.page.getByTestId('vote-approve-btn').click()))
    await waitFn(voter.page, '只剩末位投票人未投', (uid) => {
      const pr = window.__avalonState?.game?.proposal
      return pr && pr.pending_ids.length === 1 && pr.pending_ids[0] === uid
    }, voter.userId)
    await voter.page.waitForFunction(() => {
      const b = document.querySelector('[data-testid="vote-approve-btn"]')
      return b && !b.disabled
    })

    const box = await voter.page.getByTestId('vote-approve-btn').boundingBox()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    const t0 = Date.now()
    for (const ms of [0, 80, 150, 250]) {
      const waitMs = t0 + ms - Date.now()
      if (waitMs > 0) await sleep(waitMs)
      await voter.page.mouse.click(x, y)
    }

    await Promise.all(players.map((p) => waitPhase(p, 'quest')))
    const after = await getState(voter.page)
    assert.equal(after.game.my_quest_submitted, false, '末位连点后不应自动出任务牌')
    assert(after.game.players.every((p) => !p.quest_played), '不应有任何人任务牌已出')
    await voter.page.getByTestId('quest-confirm-btn').waitFor({ state: 'visible' })
    assert.equal(await voter.page.getByTestId('quest-confirm-btn').isDisabled(), true, '未选牌时确认按钮应不可用')
    assert.equal(await voter.page.getByTestId('quest-success-btn').getAttribute('aria-pressed'), 'false')
    assert.equal(await voter.page.getByTestId('quest-fail-btn').getAttribute('aria-pressed'), 'false')
    assert.equal(await voter.page.getByTestId('quest-waiting').count(), 0, '末位不应进入已出牌等待')
  } finally {
    await room.close()
  }
}

// b. 大厅离线玩家禁止开局 + 两步移除（含离线与被踢在线者回首页）+ 5 人开局确认身份
async function scenarioB(browser) {
  const room = await newRoom(browser, 7, '踢人')
  const { players } = room
  try {
    const host = players[0]
    // 先踢一名在线玩家，验证其回到首页、座位紧凑
    const onlineTarget = players[6]
    await host.page.getByTestId(`seat-item-${onlineTarget.userId}`).click()
    await host.page.getByTestId(`kick-${onlineTarget.userId}`).click()
    await host.page.getByTestId(`kick-confirm-${onlineTarget.userId}`).click()
    await onlineTarget.page.getByTestId('create-room-btn').waitFor({ state: 'visible' })
    await waitFn(onlineTarget.page, '被踢后 room=null', () => window.__avalonState?.room === null)
    await waitFn(host.page, '在线玩家被移除后剩 6 人', (n) => window.__avalonState?.room?.players?.length === n, 6)
    const seats = (await getState(host.page)).room.players.map((p) => p.seat)
    assert.deepEqual(seats, [1, 2, 3, 4, 5, 6], '移除后座位应紧凑重排')

    // 一名玩家断线离线 -> 提示与禁用开局 -> 两步移除
    const offlineTarget = players[5]
    await offlineTarget.context.close()
    await host.page.getByTestId('offline-start-warning').waitFor({ state: 'visible' })
    assert.match(await host.page.getByTestId('offline-start-warning').textContent(), new RegExp(offlineTarget.label))
    assert.equal(await host.page.getByTestId('start-game-btn').isDisabled(), true, '有离线玩家时开始按钮应禁用')

    await host.page.getByTestId(`seat-item-${offlineTarget.userId}`).click()
    await host.page.getByTestId(`kick-${offlineTarget.userId}`).click()
    await host.page.getByTestId(`kick-confirm-${offlineTarget.userId}`).waitFor({ state: 'visible' })
    await host.page.getByTestId(`kick-confirm-${offlineTarget.userId}`).click()
    await waitFn(host.page, '离线玩家被移除后剩 5 人', (n) => window.__avalonState?.room?.players?.length === n, 5)
    assert.equal(await host.page.getByTestId('offline-start-warning').count(), 0, '移除离线玩家后警告应消失')
    assert.equal(await host.page.getByTestId('start-game-btn').isEnabled(), true, '移除后应可开局')

    const five = players.slice(0, 5)
    await startAndConfirm(five)
    for (const p of five) assert.equal((await getState(p.page)).game.players.length, 5)
  } finally {
    await room.close()
  }
}

// c. 结算后非房主离开、另开新房邀请/加入他房，剩余玩家仍看结果，房主回大厅
async function scenarioC(browser) {
  const room = await newRoom(browser, 5, '结算')
  const { players } = room
  try {
    await startAndConfirm(players)
    for (let i = 1; i <= 5; i++) {
      await rejectRound(players)
      if (i < 5) await Promise.all(players.map((p) => waitPhase(p, 'propose')))
      else await Promise.all(players.map((p) => waitPhase(p, 'game_over')))
    }
    await players[0].page.getByTestId('game-winner').waitFor()
    assert.equal((await players[0].page.getByTestId('game-winner').textContent()).trim(), '邪恶阵营获胜')

    // 非房主点结算页离开按钮
    await players[1].page.getByTestId('leave-finished-btn').click()
    await players[1].page.getByTestId('create-room-btn').waitFor({ state: 'visible' })
    await waitFn(players[1].page, '离开后回首页', () => window.__avalonState?.room === null)

    // 另一名非房主 HTTP 另开新房（拿到新邀请链接），再由一名非房主 HTTP 加入该不同房间
    const newCode = await createRoomHttp(players[2])
    assert.match(newCode, /^\d{4}$/)
    assert.notEqual(newCode, room.code, '新房号应与原房间不同')
    await waitFn(players[2].page, '建房者页面同步到新房', (c) => window.__avalonState?.room?.code === c, newCode)
    await players[2].page.getByRole('button', { name: '复制邀请链接' }).click()
    await players[2].page.getByTestId('invite-link').waitFor()
    assert.ok((await players[2].page.getByLabel('邀请链接').inputValue()).endsWith(`/?room=${newCode}`), '邀请链接应指向新房')

    await joinRoomHttp(players[3], newCode)
    await waitFn(players[3].page, '另一名玩家换房成功', (c) => window.__avalonState?.room?.code === c, newCode)

    // 留在原房的房主与 1 名非房主仍看到结算结果
    for (const p of [players[0], players[4]]) {
      await waitFn(p.page, '剩余玩家仍在原局结算', (n) => window.__avalonState?.game?.phase === 'game_over'
        && window.__avalonState?.room?.players?.length === n, 2)
      assert.equal((await p.page.getByTestId('game-winner').textContent()).trim(), '邪恶阵营获胜')
      assert(await p.page.getByTestId('game-over-panel').isVisible())
    }

    await players[0].page.getByTestId('back-lobby-btn').click()
    for (const p of [players[0], players[4]]) {
      await waitFn(p.page, '房主带大家回大厅', () => window.__avalonState?.room?.status === 'lobby')
    }
    await players[0].page.getByTestId('start-game-btn').waitFor({ state: 'visible' })
  } finally {
    await room.close()
  }
}

// d. 冻结链路：投票后约 7s 内报错并显示离线横幅，解冻后状态恢复且可投票
async function scenarioD(browser) {
  const proxy = await startTcpProxy(BASE)
  const urls = Array.from({ length: 5 }, (_, i) => (i === 2 ? proxy.url : BASE))
  const room = await newRoom(browser, 5, '断网', urls)
  const { players } = room
  const voter = players[2]
  try {
    await startAndConfirm(players)
    const st = await getState(players[0].page)
    await proposeTeam(players, st.game.players.slice(0, st.game.team_size).map((x) => x.id))
    await voter.page.waitForFunction(() => {
      const b = document.querySelector('[data-testid="vote-approve-btn"]')
      return b && !b.disabled
    })

    proxy.setFrozen(true)
    const t0 = Date.now()
    await voter.page.getByTestId('vote-approve-btn').click()
    await voter.page.getByTestId('error-banner').waitFor({ state: 'visible', timeout: 7000 })
    const elapsed = Date.now() - t0
    assert(elapsed < 7000, `报错耗时 ${elapsed}ms 超过约 7s`)
    await voter.page.getByTestId('offline-banner').waitFor({ state: 'visible', timeout: Math.max(500, 7000 - elapsed) })

    proxy.setFrozen(false)
    await voter.page.getByTestId('offline-banner').waitFor({ state: 'detached', timeout: 12000 })
    await waitFn(voter.page, '解冻重连后仍处于投票阶段且本人未投', (uid) => {
      const s = window.__avalonState
      return s?.game?.phase === 'vote' && s.game.can_vote === true && s.game.proposal?.pending_ids?.includes(uid)
    }, voter.userId)

    await voter.page.getByTestId('vote-approve-btn').click()
    await voter.page.getByTestId('vote-waiting').waitFor({ state: 'visible' })
    await waitFn(players[0].page, '服务器确认收到解冻后的票', (uid) => {
      const pr = window.__avalonState?.game?.proposal
      return pr && !pr.pending_ids.includes(uid)
    }, voter.userId)
  } finally {
    proxy.setFrozen(false)
    await room.close()
    await proxy.close()
  }
}

// e. 好人选失败并确认：中性提示、无 error-banner、不出牌、面板与坏人一致；随后成功可出
async function scenarioE(browser) {
  const room = await newRoom(browser, 5, '出牌')
  const { players } = room
  try {
    await startAndConfirm(players)
    const roleByUid = {}
    for (const p of players) roleByUid[p.userId] = (await getState(p.page)).game.my_role.team
    const st = await getState(players[0].page)
    const goodUid = players.find((p) => roleByUid[p.userId] === 'good').userId
    const evilUid = players.find((p) => roleByUid[p.userId] === 'evil').userId
    const team = [goodUid, evilUid, ...players.map((p) => p.userId)].slice(0, st.game.team_size)
    await proposeTeam(players, team)
    await Promise.all(players.map((p) => p.page.getByTestId('vote-approve-btn').click()))
    await Promise.all(players.map((p) => waitPhase(p, 'quest')))

    const goodP = players.find((p) => p.userId === goodUid)
    const evilP = players.find((p) => p.userId === evilUid)
    assert.equal((await getState(goodP.page)).game.can_play_quest, true)
    assert.equal((await getState(evilP.page)).game.can_play_quest, true)

    // 双方都选「失败」但尚未确认时，任务面板 DOM 必须完全一致
    await Promise.all([
      goodP.page.getByTestId('quest-fail-btn').click(),
      evilP.page.getByTestId('quest-fail-btn').click(),
    ])
    const [goodHtml, evilHtml] = await Promise.all([
      goodP.page.getByTestId('quest-panel').innerHTML(),
      evilP.page.getByTestId('quest-panel').innerHTML(),
    ])
    // 左右顺序每人每轮随机，与阵营无关，比较前先抹掉
    const plain = (html) => html.replace(' flipped', ' ')
    assert.equal(plain(goodHtml), plain(evilHtml), '确认前好人与坏人看到的任务面板标记必须一致')
    assert.equal(await goodP.page.getByTestId('error-banner').count(), 0, '仅选择失败未确认时不应出现 error-banner')

    await goodP.page.getByTestId('quest-confirm-btn').click()
    // 只清掉选择：除此之外面板与确认前一致，不冒出任何好人专属的提示
    await goodP.page.locator('[data-testid="quest-fail-btn"][aria-pressed="false"]').waitFor()
    assert.equal(await goodP.page.getByTestId('quest-rule').textContent(), await evilP.page.getByTestId('quest-rule').textContent())
    assert.equal(await goodP.page.getByTestId('error-banner').count(), 0, '好人确认失败不应出现 error-banner')
    const mid = await getState(goodP.page)
    assert.equal(mid.game.my_quest_submitted, false, '好人失败牌不应提交')
    assert.equal(mid.game.can_play_quest, true, '好人仍可继续选牌')
    assert.equal(await goodP.page.getByTestId('quest-waiting').count(), 0)

    await goodP.page.getByTestId('quest-success-btn').click()
    await goodP.page.getByTestId('quest-confirm-btn').click()
    await goodP.page.getByTestId('quest-waiting').waitFor({ state: 'visible' })
    assert.equal((await getState(goodP.page)).game.my_quest_submitted, true, '随后出成功应正常提交')
    assert.equal(await goodP.page.getByTestId('error-banner').count(), 0)
  } finally {
    await room.close()
  }
}

// f. 代理加延迟下快速连切莫德雷德、湖中仙女，两项都生效（增量更新不被旧状态覆盖）
async function scenarioF(browser) {
  const proxy = await startTcpProxy(BASE, 150)
  const urls = [proxy.url, proxy.url, BASE, BASE, BASE]
  const room = await newRoom(browser, 5, '连切', urls)
  const { players } = room
  try {
    const host = players[0]
    await host.page.getByRole('switch', { name: '莫德雷德' }).click()
    await host.page.getByRole('switch', { name: '湖中仙女' }).click()
    for (const p of [players[0], players[1], players[2]]) {
      await waitFn(p.page, '两项设置均为开', () => {
        const s = window.__avalonState?.room?.settings
        return s?.mordred === true && s?.lady === true
      }, undefined, 10000)
    }
    assert.equal(await host.page.getByRole('switch', { name: '莫德雷德' }).getAttribute('aria-checked'), 'true')
    assert.equal(await host.page.getByRole('switch', { name: '湖中仙女' }).getAttribute('aria-checked'), 'true')
  } finally {
    await room.close()
    await proxy.close()
  }
}

// g. 展开的投票历史记录，在下一次提案结算后仍是同一条记录（DOM 节点与文案均不变）
async function scenarioG(browser) {
  const room = await newRoom(browser, 5, '记录')
  const { players } = room
  try {
    await startAndConfirm(players)
    const viewer = players[1].page
    await rejectRound(players)
    await Promise.all(players.map((p) => waitPhase(p, 'propose')))
    await rejectRound(players)
    await Promise.all(players.map((p) => waitPhase(p, 'propose')))

    await waitFn(viewer, '已有 2 条提案记录', () => window.__avalonState?.game?.proposals_history?.length === 2)
    const first = viewer.locator('.proposal-detail').first()
    await first.locator('summary').click()
    const handle = await first.elementHandle()
    assert(handle, '应找到投票记录节点')
    const before = await handle.evaluate((el) => ({ open: el.open, summary: el.querySelector('summary').textContent }))
    assert.equal(before.open, true, '点击后详情应展开')
    assert.match(before.summary, /第 1 轮第 2 次提案/)

    await rejectRound(players)
    await Promise.all(players.map((p) => waitPhase(p, 'propose')))
    await waitFn(viewer, '已有 3 条提案记录且渲染 3 条', () => window.__avalonState?.game?.proposals_history?.length === 3
      && document.querySelectorAll('.proposal-detail').length === 3)

    const after = await handle.evaluate((el) => ({ open: el.open, summary: el.querySelector('summary').textContent }))
    assert.equal(after.open, true, '原展开节点应保持展开')
    assert.equal(after.summary, before.summary, '原展开记录不应变成新提案')
    const openDetails = viewer.locator('.proposal-detail[open]')
    assert.equal(await openDetails.count(), 1, '仍只展开原来那一条')
    assert.equal((await openDetails.locator('summary').textContent()), before.summary)
  } finally {
    await room.close()
  }
}

const SCENARIOS = [
  ['a', '末位投票连点不出牌不确认', scenarioA],
  ['b', '大厅离线禁开局与两步踢人', scenarioB],
  ['c', '结算后离开换房与房主回大厅', scenarioC],
  ['d', '冻结链路报错离线横幅与解冻恢复', scenarioD],
  ['e', '好人失败提示与面板防泄露及成功出牌', scenarioE],
  ['f', '延迟下连切莫德雷德与湖中仙女生效', scenarioF],
  ['g', '投票历史展开项跨提案保持不变', scenarioG],
]

async function main() {
  const health = await fetch(`${BASE}/api/health`)
  assert.equal(health.status, 200, `服务不可用：${BASE}`)
  const started = Date.now()
  let browser
  try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true })
  } catch {
    browser = await chromium.launch({ headless: true })
  }

  const results = await Promise.all(SCENARIOS.map(async ([key, title, fn]) => {
    const t0 = Date.now()
    try {
      await fn(browser)
      return { key, title, ok: true, ms: Date.now() - t0 }
    } catch (e) {
      return { key, title, ok: false, ms: Date.now() - t0, err: String(e?.message || e).replace(/\s+/g, ' ') }
    }
  }))
  await browser.close()

  for (const r of results) {
    console.log(`${r.ok ? '✓' : '✗'} ${r.key} ${r.title} (${(r.ms / 1000).toFixed(1)}s)${r.ok ? '' : ` — ${r.err}`}`)
  }
  const failed = results.filter((r) => !r.ok)
  console.log(`${failed.length ? '❌' : '✅'} 回归测试：${results.length - failed.length}/${results.length} 通过，总耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`)
  if (failed.length) process.exit(1)
}

main().catch((err) => {
  console.error('回归测试运行异常：', err)
  process.exit(1)
})

import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

const BASE = process.env.BASE_URL || 'http://localhost:8080'
const SHOT_DIR = path.resolve('screenshots')
await fs.mkdir(SHOT_DIR, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let browserSeq = 0
const liveBrowsers = new Set()
const pageErrors = []

async function launchOne() {
  let browser
  try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true })
  } catch {
    browser = await chromium.launch({ headless: true })
  }
  browserSeq++
  liveBrowsers.add(browser)
  return browser
}

async function createPlayer(label, storageState = undefined) {
  const browser = await launchOne()
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: 'zh-CN',
    storageState,
  })
  context.setDefaultTimeout(15000)
  const page = await context.newPage()
  page.on('pageerror', (err) => pageErrors.push(`${label}: ${err.message}`))
  const p = { label, browser, context, page, userId: null }
  await page.goto(BASE)
  await page.waitForLoadState('domcontentloaded')
  return p
}

async function closePlayer(p) {
  if (!p || !p.browser) return
  try {
    await p.browser.close()
    liveBrowsers.delete(p.browser)
  } catch {}
}

async function closeAllLive() {
  await Promise.allSettled([...liveBrowsers].map((b) => b.close()))
  liveBrowsers.clear()
}

process.on('SIGINT', async () => { await closeAllLive(); process.exit(130) })

async function enterIfNeeded(p) {
  // 等页面判断 session（或出现昵称框，或出现建房/房间界面）
  const nickInput = p.page.getByLabel('昵称', { exact: true })
  await p.page.waitForFunction(() => {
    const btn = document.querySelector('[data-testid="create-room-btn"]')
    const room = document.querySelector('[data-testid="room-code"]')
    const role = document.querySelector('[data-testid="role-card"]')
    const inputs = [...document.querySelectorAll('input')].some((el) => el.getAttribute('aria-label') === '昵称')
    return btn || room || role || inputs
  }, { timeout: 15000 })
  if (await nickInput.isVisible().catch(() => false)) {
    await nickInput.fill(p.label)
    await p.page.getByRole('button', { name: '进入阿瓦隆' }).click()
    await p.page.waitForSelector('[data-testid="create-room-btn"]', { timeout: 15000 })
  }
  // 等 WS 状态到达
  await p.page.waitForFunction(() => !!window.__avalonState?.me, null, { timeout: 15000 })
  const st = await getState(p.page)
  p.userId = st.me.id
  return st
}

function getState(page) {
  return page.evaluate(() => window.__avalonState)
}

async function waitFn(page, desc, fn, arg = undefined, timeout = 15000) {
  try {
    await page.waitForFunction(fn, arg, { timeout })
  } catch (e) {
    const st = await getState(page).catch(() => null)
    throw new Error(`waitFn timeout [${desc}]: phase=${st?.game?.phase} round=${st?.game?.round} status=${st?.room?.status} reject=${st?.game?.reject_count} err=${e.message}`)
  }
  return getState(page)
}

function waitPhase(p, phase, timeout = 15000) {
  return waitFn(p.page, `phase=${phase}`, (ph) => window.__avalonState?.game?.phase === ph, phase, timeout)
}

function waitRoomCode(p, code, timeout = 15000) {
  return waitFn(p.page, `room=${code}`, (c) => window.__avalonState?.room?.code === c, code, timeout)
}

async function createRoom(p, password = '') {
  await p.page.getByTestId('create-room-btn').click()
  await p.page.getByTestId('room-code').waitFor({ timeout: 15000 })
  const code = (await p.page.getByTestId('room-code').textContent()).trim()
  assert.match(code, /^\d{4}$/, '房间号必须是 4 位数字')
  return code
}

async function joinRoom(p, code, password = '') {
  await p.page.getByLabel('房间号', { exact: true }).fill(code)
  await p.page.getByLabel('进房密码', { exact: true }).fill(password)
  await p.page.getByTestId('join-room-btn').click()
}

function countOccurrences(str, sub) {
  return str.split(sub).length - 1
}

async function verifyHoldCard(p) {
  const card = p.page.getByTestId('role-card')
  const box = await card.boundingBox()
  assert(box && box.height > 50, '身份卡不可见')
  // 默认必须盖住
  assert.equal(await p.page.getByTestId('my-role-name').count(), 0, '身份默认应盖住')
  await p.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await p.page.mouse.down()
  await p.page.getByTestId('my-role-name').waitFor({ state: 'visible' })
  const roleName = (await p.page.getByTestId('my-role-name').textContent()).trim()
  assert(roleName.length >= 2, '按住后应显示角色名')
  await p.page.mouse.up()
  await p.page.getByTestId('my-role-name').waitFor({ state: 'detached' })
  return roleName
}

async function confirmAll(players) {
  await Promise.all(players.map((p) => p.page.getByTestId('confirm-role-btn').click()))
  await Promise.all(players.map((p) => waitPhase(p, 'propose')))
}

// 队长真实点击选人与提交，所有玩家真实点击投票按钮（支持按规则各投赞成/否决）
async function proposeAndVote(players, teamIds, approveFor) {
  const first = await getState(players[0].page)
  const leaderId = first.game.leader_id
  const leaderP = players.find((p) => p.userId === leaderId)
  assert(leaderP, '找到队长页面')
  await Promise.all(players.map((p) => waitPhase(p, 'propose')))
  for (const id of teamIds) {
    await leaderP.page.getByTestId(`propose-pick-${id}`).click()
  }
  await leaderP.page.getByTestId('propose-submit-btn').click()
  await Promise.all(players.map((p) => waitPhase(p, 'vote')))

  // 投票未结束前：客户端 state 里不允许出现票向 votes 映射，只显示未投名单
  const midState = await getState(players[0].page)
  assert(midState.game.proposal && !('votes' in midState.game.proposal), '投票中 proposal 泄露了 votes 字段')
  await players[0].page.getByTestId('pending-voters').waitFor()

  // 并行同时点击投票（真实多浏览器并发）
  await Promise.all(players.map((p) => {
    const approve = approveFor(p.userId)
    return approve ? p.page.getByTestId('vote-approve-btn').click() : p.page.getByTestId('vote-reject-btn').click()
  }))
}

async function playCards(players, cardFor) {
  const st = await getState(players[0].page)
  const memberIds = st.game.proposal.member_ids
  await Promise.all(players.map(async (p) => {
    if (!memberIds.includes(p.userId)) return
    const ok = cardFor(p.userId)
    const btn = ok ? p.page.getByTestId('quest-success-btn') : p.page.getByTestId('quest-fail-btn')
    await btn.click()
    await p.page.getByTestId('quest-confirm-btn').click()
  }))
}

function pickGoodTeam(state, roleByUid, count) {
  const goodIds = state.game.players.filter((p) => roleByUid[p.id] === 'good').map((p) => p.id)
  return goodIds.slice(0, count)
}

function pickTeamWithEvil(state, roleByUid, teamSize, evilWanted = 1) {
  const evils = state.game.players.filter((p) => roleByUid[p.id] === 'evil').map((p) => p.id)
  const goods = state.game.players.filter((p) => roleByUid[p.id] === 'good').map((p) => p.id)
  return [...evils.slice(0, evilWanted), ...goods].slice(0, teamSize)
}

async function rolesSnapshot(players) {
  const roleByUid = {}
  const uidByRole = {}
  for (const p of players) {
    const st = await getState(p.page)
    roleByUid[p.userId] = st.game.my_role.team
    const r = st.game.my_role.role
    uidByRole[r] = p.userId
    p.roleKey = r
  }
  return { roleByUid, uidByRole }
}

function startTimer(label) {
  const t0 = Date.now()
  return (extra = '') => console.log(`  ✓ ${label}${extra ? ' — ' + extra : ''} (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
}

// ---------------------------------------------------------------------------
// 第 1 局：5 人默认角色，密码房 + 排座 + 离开再进 + 刷新回座 + 好人三任务成功且刺杀不中梅林
// ---------------------------------------------------------------------------
async function gameOne() {
  const log = startTimer('第 1 局（5 人默认角色 · 好人刺杀未中胜）')
  const players = []
  try {
    for (let i = 0; i < 5; i++) {
      const p = await createPlayer(`小${i + 1}号`)
      await enterIfNeeded(p)
      players.push(p)
    }
    const host = players[0]

    // 房主先设密码建房
    await host.page.getByLabel('建房密码').fill('mima88')
    const code = await createRoom(host)
    log(`建房成功，房间号 ${code}`)

    // 第 2 个玩家故意输错密码 -> 报错；再用邀请链接预填房间号 + 正确密码进房
    const p1 = players[1]
    await joinRoom(p1, code, 'wrongpw')
    await p1.page.getByTestId('form-error').waitFor()
    assert.match(await p1.page.getByTestId('form-error').textContent(), /密码错误/, '密码错误应有提示')

    // 第 2 个玩家改走带 ?room= 的邀请链接（刷新预填房间号）并用正确密码
    await p1.page.goto(`${BASE}/?room=${code}`)
    await p1.page.getByLabel('房间号', { exact: true }).waitFor()
    assert.equal(await p1.page.getByLabel('房间号', { exact: true }).inputValue(), code)
    await p1.page.getByLabel('进房密码', { exact: true }).fill('mima88')
    await p1.page.getByTestId('join-room-btn').click()
    await waitRoomCode(p1, code)

    // 其余 3 人正常密码进房
    for (let i = 2; i < 5; i++) {
      await joinRoom(players[i], code, 'mima88')
      await waitRoomCode(players[i], code)
    }

    // 第 5 人离开后自动回到建房首页，再凭密码回来（leave_room 与重进）
    await players[4].page.getByRole('button', { name: '离开房间' }).click()
    await players[4].page.getByTestId('leave-confirm-btn').click()
    await players[4].page.getByTestId('create-room-btn').waitFor({ timeout: 15000 })
    await joinRoom(players[4], code, 'mima88')
    await waitRoomCode(players[4], code)

    // 非房主开关置灰；房主测试湖中仙女 <7 人提醒后关闭，并调整座位
    assert.equal(await players[1].page.getByRole('switch', { name: '湖中仙女' }).isDisabled(), true)
    await host.page.getByRole('switch', { name: '湖中仙女' }).click()
    await host.page.getByTestId('lady-warning').waitFor()
    await players[1].page.getByTestId('lady-warning').waitFor()
    await host.page.getByRole('switch', { name: '湖中仙女' }).click() // 关掉仙女

    // 拖动排座：把座位第 2 项拖到第 1 项前（或用 HTML5 drag 与按钮双测）
    const beforeOrder = (await getState(players[1].page)).room.players.map((x) => x.id)
    const item0 = host.page.getByTestId(`seat-item-${beforeOrder[1]}`)
    const targetItem = host.page.getByTestId(`seat-item-${beforeOrder[0]}`)
    await item0.dragTo(targetItem)
    await waitFn(host.page, 'seat reordered', (prevFirst) => window.__avalonState?.room?.players?.[0]?.id !== prevFirst, beforeOrder[0])
    const afterOrder = (await getState(players[1].page)).room.players.map((x) => x.id)
    assert.equal(afterOrder[0], beforeOrder[1], '拖动后第一位应变为原第二位')
    assert.equal((await getState(players[1].page)).room.players.length, 5)
    await host.page.screenshot({ path: path.join(SHOT_DIR, 'game1-lobby.png') })
    log('密码错误拦截、离开重进、拖动排座、仙女<7人提醒均通过')

    await host.page.getByTestId('start-game-btn').click()
    await Promise.all(players.map((p) => waitPhase(p, 'role_reveal')))

    // 按住看身份松手隐藏；并模拟第 3 人刷新页面后回到同一座位、同一身份
    const heldName = await verifyHoldCard(players[2])
    const beforeReload = await getState(players[2].page)
    const seatBefore = beforeReload.game.players.find((x) => x.id === players[2].userId).seat
    const roleBefore = beforeReload.game.my_role.role

    await players[2].page.reload()
    await players[2].page.waitForFunction(() => window.__avalonState?.game?.phase === 'role_reveal', null, { timeout: 15000 })
    const afterReload = await getState(players[2].page)
    const seatAfter = afterReload.game.players.find((x) => x.id === players[2].userId).seat
    assert.equal(afterReload.me.id, players[2].userId, '刷新后玩家 ID 应保持不变')
    assert.equal(seatAfter, seatBefore, '刷新回座座位不能变')
    assert.equal(afterReload.game.my_role.role, roleBefore, '刷新后身份不能变')
    assert(heldName.length >= 2)
    log('按住看身份、刷新自动回原座位与身份通过')

    const { roleByUid, uidByRole } = await rolesSnapshot(players)
    await confirmAll(players)

    // 好人连续 3 轮派纯好人队伍全投赞成、队员全出成功
    for (let r = 1; r <= 3; r++) {
      const st = await getState(players[0].page)
      const team = pickGoodTeam(st, roleByUid, st.game.team_size)
      await proposeAndVote(players, team, () => true)
      await Promise.all(players.map((p) => waitPhase(p, 'quest')))
      if (r === 1) {
        // 面对面防偷窥细节：好人也看到成功/失败两个同样式按钮，点失败提示不能出且不出牌
        const goodMember = players.find((p) => team.includes(p.userId))
        await goodMember.page.getByTestId('quest-fail-btn').click()
        await goodMember.page.getByTestId('quest-confirm-btn').click()
        // 只清掉选择，不冒出任何好人专属的提示
        await goodMember.page.locator('[data-testid="quest-fail-btn"][aria-pressed="false"]').waitFor()
        assert.equal(await goodMember.page.getByTestId('quest-waiting').count(), 0, '好人的失败牌不应打出')
        assert.equal(await goodMember.page.getByTestId('error-banner').count(), 0, '好人确认失败不应出现 error-banner')
        const stillUnplayed = await getState(goodMember.page)
        assert.equal(stillUnplayed.game.my_quest_submitted, false, '好人点失败不应成功出牌')
      }
      await playCards(players, () => true)
      if (r < 3) {
        await Promise.all(players.map((p) => waitPhase(p, 'propose')))
      } else {
        await Promise.all(players.map((p) => waitPhase(p, 'assassinate')))
      }
    }

    // 刺客页面看到刺杀面板，刺一个非梅林玩家 -> 好人胜
    const merlinId = uidByRole.merlin
    const assassinId = uidByRole.assassin
    const assassinP = players.find((p) => p.userId === assassinId)
    const wrongTarget = (await getState(assassinP.page)).game.players.find((x) => x.id !== merlinId && x.id !== assassinId).id
    await assassinP.page.getByTestId(`assassin-pick-${wrongTarget}`).click()
    await assassinP.page.getByTestId('assassin-confirm-btn').click()

    await Promise.all(players.map((p) => waitPhase(p, 'game_over')))
    for (const p of players) {
      assert.equal((await p.page.getByTestId('game-winner').textContent()).trim(), '正义阵营获胜')
    }
    await players[0].page.screenshot({ path: path.join(SHOT_DIR, 'game1-result.png'), fullPage: true })
    // 回大厅再来一局
    await host.page.getByTestId('back-lobby-btn').click()
    await Promise.all(players.map((p) => waitRoomStatusLobby(p)))
    log('第 1 局打完：好人 3 任务成功 + 刺杀未中梅林，正义胜，并回到大厅')
    return { ending: 'good_assassin_miss' }
  } finally {
    await Promise.all(players.map(closePlayer))
  }
}

function waitRoomStatusLobby(p) {
  return waitFn(p.page, 'room back to lobby', () => window.__avalonState?.room?.status === 'lobby')
}

// ---------------------------------------------------------------------------
// 第 2 局：7 人 莫德雷德 + 湖中仙女；坏人出失败牌、湖中仙女查验传递、双失败轮 1 失败仍成功、刺客刺中梅林
// ---------------------------------------------------------------------------
async function gameTwo() {
  const log = startTimer('第 2 局（7 人莫德雷德+湖中仙女 · 刺中梅林坏人翻盘）')
  const players = []
  try {
    for (let i = 0; i < 7; i++) {
      const p = await createPlayer(`湖${i + 1}号`)
      await enterIfNeeded(p)
      players.push(p)
    }
    const host = players[0]
    const code = await createRoom(host)
    for (let i = 1; i < 7; i++) {
      await joinRoom(players[i], code)
      await waitRoomCode(players[i], code)
    }
    await host.page.getByRole('switch', { name: '莫德雷德' }).click()
    await host.page.getByRole('switch', { name: '湖中仙女' }).click()
    await Promise.all(players.map((p) => waitFn(p.page, 'lady sync', () => window.__avalonState?.room?.settings?.lady === true)))
    await host.page.getByTestId('start-game-btn').click()
    await Promise.all(players.map((p) => waitPhase(p, 'role_reveal')))

    const { roleByUid, uidByRole } = await rolesSnapshot(players)
    // 验证莫德雷德不在梅林视野里；在场坏人牌型正确
    const merlinP = players.find((p) => p.userId === uidByRole.merlin)
    const merlinSt = await getState(merlinP.page)
    const merlinVisionIds = merlinSt.game.my_role.vision.map((v) => v.id)
    assert(!merlinVisionIds.includes(uidByRole.mordred), '梅林不能看到莫德雷德')
    assert(merlinVisionIds.includes(uidByRole.morgana), '梅林应看到莫甘娜')

    await confirmAll(players)

    // 第 1 轮：故意混入 1 坏人并出 1 张失败牌 -> 任务失败，只公布 1 张失败
    let st = await getState(players[0].page)
    let team = pickTeamWithEvil(st, roleByUid, st.game.team_size, 1)
    await proposeAndVote(players, team, () => true)
    await Promise.all(players.map((p) => waitPhase(p, 'quest')))
    const evilInTeam = team.filter((id) => roleByUid[id] === 'evil')[0]
    await playCards(players, (uid) => uid !== evilInTeam)
    await Promise.all(players.map((p) => waitPhase(p, 'propose')))
    const rec1 = await players[0].page.getByTestId('quest-record-1').textContent()
    assert(rec1.includes('失败') && rec1.includes('1 张失败牌'), `第1轮应为1张失败牌: ${rec1}`)

    // 第 2 轮：全好人队伍成功 -> 触发湖中仙女
    st = await getState(players[0].page)
    // 非查验阶段，所有人的页面上也要能看到仙女在谁手里
    const firstHolder = st.game.players.find((p) => p.id === st.game.lady.holder_id)
    for (const p of players) {
      assert((await p.page.getByTestId('lady-holder').textContent()).includes(firstHolder.nickname), '所有人应随时看到仙女持有人')
    }
    await proposeAndVote(players, pickGoodTeam(st, roleByUid, st.game.team_size), () => true)
    await Promise.all(players.map((p) => waitPhase(p, 'quest')))
    await playCards(players, () => true)
    await Promise.all(players.map((p) => waitPhase(p, 'lady')))

    let ladyState = await getState(players[0].page)
    const holder1 = ladyState.game.lady.holder_id
    const holder1P = players.find((p) => p.userId === holder1)
    const target1 = ladyState.game.lady.inspectable_ids[0]
    await holder1P.page.getByTestId(`lady-inspect-${target1}`).click()
    await holder1P.page.getByTestId('lady-confirm-btn').click()
    await Promise.all(players.map((p) => waitPhase(p, 'propose')))
    // 查验结果只出现在当时持有人页面
    const h1Check = await getState(holder1P.page)
    assert(h1Check.game.lady.my_checks.length === 1, '持有人应看到自己的仙女查验结果')
    // 查验后已进入组队阶段，结果必须仍能在页面上按住看到，松手隐藏
    const ladyCard = holder1P.page.getByTestId('my-lady-results')
    const expected1 = roleByUid[target1] === 'evil' ? '坏人' : '好人'
    assert(!/好人|坏人/.test(await ladyCard.textContent()), '未按住时不应显示查验结果')
    await ladyCard.hover()
    await holder1P.page.mouse.down()
    await holder1P.page.getByTestId('lady-sheet').getByText(expected1, { exact: true }).waitFor()
    await holder1P.page.mouse.up()
    await ladyCard.getByText('按住查看').waitFor()
    const otherP = players.find((p) => p.userId !== holder1)
    assert.equal(await otherP.page.getByTestId('my-lady-results').count(), 0, '非持有人页面不应出现查验结果')
    const otherCheck = await getState(otherP.page)
    assert(otherCheck.game.lady.my_checks.every((c) => c.target_id !== target1 || c.round !== 2), '非持有人不应看到他人的仙女查验结果')
    log('第 2 轮湖中仙女查验与结果隔离通过')

    // 第 3 轮：全好人成功（累计 2 成功 1 失败） -> 再次触发仙女，且不能查用过仙女的人
    st = await getState(players[0].page)
    await proposeAndVote(players, pickGoodTeam(st, roleByUid, st.game.team_size), () => true)
    await Promise.all(players.map((p) => waitPhase(p, 'quest')))
    await playCards(players, () => true)
    await Promise.all(players.map((p) => waitPhase(p, 'lady')))
    ladyState = await getState(players[0].page)
    const holder2 = ladyState.game.lady.holder_id
    const holder2P = players.find((p) => p.userId === holder2)
    const inspectable2 = ladyState.game.lady.inspectable_ids
    assert(!inspectable2.includes(holder1), '用过仙女的人不能再被查')
    await holder2P.page.getByTestId(`lady-inspect-${inspectable2[0]}`).click()
    await holder2P.page.getByTestId('lady-confirm-btn').click()
    await Promise.all(players.map((p) => waitPhase(p, 'propose')))

    // 第 4 轮（7 人双失败轮 *）：只出 1 张失败牌 -> 任务仍成功，累计 3 成功进入刺杀
    st = await getState(players[0].page)
    assert.equal(st.game.round, 4)
    assert(st.game.required_fails === 2, '第4轮应为双失败规则')
    team = pickTeamWithEvil(st, roleByUid, st.game.team_size, 1)
    await proposeAndVote(players, team, () => true)
    await Promise.all(players.map((p) => waitPhase(p, 'quest')))
    const evil4 = team.filter((id) => roleByUid[id] === 'evil')[0]
    await playCards(players, (uid) => uid !== evil4)
    await Promise.all(players.map((p) => waitPhase(p, 'assassinate')))
    const rec4 = await players[0].page.getByTestId('quest-record-4').textContent()
    assert(rec4.includes('成功'), `第4轮 1 张失败牌应成功: ${rec4}`)
    log('7 人第 4 轮双失败规则验证通过（1 张失败仍成功）')

    // 刺客刺中真正的梅林 -> 坏人翻盘获胜
    const merlinId = uidByRole.merlin
    const assassinP = players.find((p) => p.userId === uidByRole.assassin)
    await assassinP.page.getByTestId(`assassin-pick-${merlinId}`).click()
    await assassinP.page.getByTestId('assassin-confirm-btn').click()
    await Promise.all(players.map((p) => waitPhase(p, 'game_over')))
    for (const p of players) {
      assert.equal((await p.page.getByTestId('game-winner').textContent()).trim(), '邪恶阵营获胜')
    }
    await players[0].page.screenshot({ path: path.join(SHOT_DIR, 'game2-result.png'), fullPage: true })
    log('第 2 局打完：第 3 次任务后被刺中梅林，坏人翻盘获胜')
    return { ending: 'assassination_hit' }
  } finally {
    await Promise.all(players.map(closePlayer))
  }
}

// ---------------------------------------------------------------------------
// 第 3 局：10 人 莫德雷德+奥伯伦；真实 30 秒房主离线转移与回归不夺回；10 人并发平票投票；5 连否决坏人胜
// ---------------------------------------------------------------------------
async function gameThree() {
  const log = startTimer('第 3 局（10 人莫德雷德+奥伯伦 · 30秒房主转移 · 5连否决坏人胜）')
  const players = []
  try {
    for (let i = 0; i < 10; i++) {
      const p = await createPlayer(`王${i + 1}号`)
      await enterIfNeeded(p)
      players.push(p)
    }
    const host0 = players[0]
    const code = await createRoom(host0)
    for (let i = 1; i < 10; i++) {
      await joinRoom(players[i], code)
      await waitRoomCode(players[i], code)
    }
    // 房主设置莫德雷德 + 奥伯伦（10 人 2 个爪牙空位可共存）
    await host0.page.getByRole('switch', { name: '莫德雷德' }).click()
    await host0.page.getByRole('switch', { name: '奥伯伦' }).click()
    await waitFn(host0.page, 'mordred+oberon on', () => {
      const s = window.__avalonState?.room?.settings
      return s?.mordred && s?.oberon
    })

    // 保存原房主 Cookie 存储状态，随后彻底关闭其浏览器进程模拟掉线
    const savedStorage = await host0.context.storageState()
    const originalHostSeat = (await getState(host0.page)).room.players.find((x) => x.id === host0.userId).seat
    await closePlayer(host0)
    const t0 = Date.now()
    log('原房主浏览器已关闭，开始真实计时等待 30 秒转移')

    // 离线约 10 秒时检查：必须还没转移
    await players[1].page.waitForFunction((uid) => {
      const rp = window.__avalonState?.room?.players?.find((x) => x.id === uid)
      return rp && rp.online === false
    }, host0.userId, { timeout: 5000 })
    assert.match(await players[1].page.locator('.seat-list').textContent(), /已离线/, '其他玩家应看到房主已离线标记')
    await sleep(10000)
    const st10 = await getState(players[1].page)
    assert.equal(st10.room.host_id, host0.userId, '房主离线仅 10 秒不能转移房主')

    // 继续轮询直到转移发生（应在 30 秒左右）
    let newHostId = null
    while (Date.now() - t0 < 45000) {
      const cur = await getState(players[1].page)
      if (cur.room.host_id !== host0.userId) {
        newHostId = cur.room.host_id
        break
      }
      await sleep(500)
    }
    const elapsedMs = Date.now() - t0
    assert(newHostId, '超过 30 秒未转移房主')
    assert(elapsedMs >= 29500, `转移不能早于 30 秒，实测 ${elapsedMs}ms`)

    // 应为座位顺时针序列中下一个在线玩家：原座位号后面最近的座位
    const roomPlayers = st10.room.players.slice().sort((a, b) => a.seat - b.seat)
    const hi = roomPlayers.findIndex((p) => p.id === host0.userId)
    const expectedNext = roomPlayers[(hi + 1) % roomPlayers.length].id
    assert.equal(newHostId, expectedNext, '房主应转给座位顺序下一个在线的人')
    log(`房主在离线 ${(elapsedMs / 1000).toFixed(1)} 秒时转移给下一个在线座位`)

    // 原房主带原 Cookie 在新浏览器里回来：仍在房间原座位，但不拿回房主
    const rejoined = await createPlayer('王1号-回归', savedStorage)
    await rejoined.page.waitForFunction(() => window.__avalonState?.room != null, null, { timeout: 15000 })
    const backState = await getState(rejoined.page)
    rejoined.userId = backState.me.id
    assert.equal(backState.me.id, host0.userId, '带 Cookie 回归应保持原玩家 ID')
    assert.equal(backState.room.host_id, newHostId, '原房主回来后不能拿回房主')
    assert.equal(backState.room.players.find((x) => x.id === host0.userId).seat, originalHostSeat, '回归后座位不变')
    players[0] = rejoined
    log('原房主携 Cookie 回归不夺回房主验证通过')

    const currentHostP = players.find((p) => p.userId === newHostId)
    await currentHostP.page.getByTestId('start-game-btn').click()
    await Promise.all(players.map((p) => waitPhase(p, 'role_reveal')))

    const { roleByUid, uidByRole } = await rolesSnapshot(players)
    assert(uidByRole.mordred && uidByRole.oberon, '10 人局应同时有莫德雷德和奥伯伦')
    const merlinSt = await getState(players.find((p) => p.userId === uidByRole.merlin).page)
    const mVis = merlinSt.game.my_role.vision.map((v) => v.id)
    assert(mVis.includes(uidByRole.oberon) && !mVis.includes(uidByRole.mordred), '梅林应看到奥伯伦但看不到莫德雷德')
    const oberonSt = await getState(players.find((p) => p.userId === uidByRole.oberon).page)
    assert.equal(oberonSt.game.my_role.vision.length, 0, '奥伯伦看不到任何同伴')
    const assassinSt = await getState(players.find((p) => p.userId === uidByRole.assassin).page)
    assert(!assassinSt.game.my_role.vision.some((v) => v.id === uidByRole.oberon), '其他坏人看不到奥伯伦')

    await confirmAll(players)

    // 浏览器实际收到的 state 不泄露任何其他玩家 role 字段
    for (const p of players) {
      const raw = JSON.stringify(await getState(p.page))
      assert.equal(countOccurrences(raw, '"role":'), 1, `玩家浏览器 state 中出现多次 role 字段：${p.label}`)
    }
    log('10 人浏览器实收 state 无身份字段泄漏、特殊角色视野全部正确')

    // 连续 5 次组队被否决；第 1 次专门投 5 赞成 : 5 否决平票（平票算否决）+ 10 人同时并发点击
    for (let attempt = 1; attempt <= 5; attempt++) {
      const st = await getState(players[0].page)
      const team = st.game.players.slice(0, st.game.team_size).map((x) => x.id)
      const half = new Set(players.slice(0, 5).map((p) => p.userId))
      await proposeAndVote(players, team, (uid) => (attempt === 1 ? half.has(uid) : false))
      if (attempt < 5) {
        await Promise.all(players.map((p) => waitPhase(p, 'propose')))
        const stAfter = await getState(players[0].page)
        assert.equal(stAfter.game.reject_count, attempt, `第 ${attempt} 次否决计数不对`)
        // 已公开的投票历史里应有全部 10 张票且票数精确
        const hist = stAfter.game.proposals_history[stAfter.game.proposals_history.length - 1]
        assert.equal(Object.keys(hist.votes).length, 10, '投票结束后应公开 10 张票')
        assert.equal(hist.result, 'rejected')
        if (attempt === 1) {
          assert.equal(hist.approves, 5, '平票局应有 5 张赞成票')
        }
      } else {
        await Promise.all(players.map((p) => waitPhase(p, 'game_over')))
      }
    }
    for (const p of players) {
      assert.equal((await p.page.getByTestId('game-winner').textContent()).trim(), '邪恶阵营获胜')
      assert.match((await p.page.locator('.win-reason').textContent()), /5 次/)
    }
    await players[0].page.screenshot({ path: path.join(SHOT_DIR, 'game3-result.png'), fullPage: true })
    log('第 3 局打完：10 人并发平票及 5 连否决，第 5 次否决直接坏人胜')
    return { ending: 'five_rejections' }
  } finally {
    await Promise.all(players.map(closePlayer))
  }
}

// ---------------------------------------------------------------------------
// 第 4 局：6 人 莫德雷德替换莫甘娜（派西维尔只看到梅林）· 3 次任务被破坏直接坏人胜（不进刺杀）
// ---------------------------------------------------------------------------
async function gameFour() {
  const log = startTimer('第 4 局（6 人莫德雷德替莫甘娜 · 3次任务失败直接坏人胜）')
  const players = []
  try {
    for (let i = 0; i < 6; i++) {
      const p = await createPlayer(`摩${i + 1}号`)
      await enterIfNeeded(p)
      players.push(p)
    }
    const host = players[0]
    const code = await createRoom(host)
    for (let i = 1; i < 6; i++) {
      await joinRoom(players[i], code)
      await waitRoomCode(players[i], code)
    }
    await host.page.getByRole('switch', { name: '莫德雷德' }).click()
    await Promise.all(players.map((p) => waitFn(p.page, 'mordred on', () => window.__avalonState?.room?.settings?.mordred === true)))
    await host.page.getByTestId('start-game-btn').click()
    await Promise.all(players.map((p) => waitPhase(p, 'role_reveal')))

    const { roleByUid, uidByRole } = await rolesSnapshot(players)
    assert(!uidByRole.morgana, '6 人莫德雷德应替换莫甘娜')
    const percP = players.find((p) => p.userId === uidByRole.percival)
    const percVision = (await getState(percP.page)).game.my_role.vision
    assert.equal(percVision.length, 1, '莫甘娜不在场时派西维尔只能看到梅林一人')
    assert.equal(percVision[0].id, uidByRole.merlin)
    log('莫甘娜不在场时派西维尔视野仅为梅林验证通过')

    await confirmAll(players)
    for (let r = 1; r <= 3; r++) {
      const st = await getState(players[0].page)
      const team = pickTeamWithEvil(st, roleByUid, st.game.team_size, 1)
      await proposeAndVote(players, team, () => true)
      await Promise.all(players.map((p) => waitPhase(p, 'quest')))
      const evilIds = team.filter((id) => roleByUid[id] === 'evil')
      const chosenEvil = evilIds[r % evilIds.length]
      await playCards(players, (uid) => uid !== chosenEvil)
      if (r < 3) {
        await Promise.all(players.map((p) => waitPhase(p, 'propose')))
      } else {
        await Promise.all(players.map((p) => waitPhase(p, 'game_over')))
      }
    }
    for (const p of players) {
      assert.equal((await p.page.getByTestId('game-winner').textContent()).trim(), '邪恶阵营获胜')
      assert.match((await p.page.locator('.win-reason').textContent()), /3 次任务/)
    }
    await players[0].page.screenshot({ path: path.join(SHOT_DIR, 'game4-result.png'), fullPage: true })
    log('第 4 局打完：3 次任务被破坏直接坏人胜（未进入刺杀）')
    return { ending: 'three_quests_failed' }
  } finally {
    await Promise.all(players.map(closePlayer))
  }
}

async function main() {
  const started = Date.now()
  // 确认本地服务可访问
  const health = await fetch(BASE + '/')
  assert.equal(health.status, 200, '本地阿瓦隆服务未运行')

  const results = []
  results.push(await gameOne())
  results.push(await gameTwo())
  results.push(await gameThree())
  results.push(await gameFour())

  await closeAllLive()
  assert.equal(pageErrors.length, 0, `浏览器未捕获 JS 异常: ${pageErrors.join(' | ')}`)

  const endings = new Set(results.map((r) => r.ending))
  assert(endings.size >= 4, '应打出至少 4 种不同结局')
  console.log(`\n✅ 多浏览器模拟全部通过：4 个独立人数/配置的完整对局、4 种不同结局，0 JS 异常，总耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`)
  console.log('结局列表：', [...endings].join(', '))
}

main().catch(async (err) => {
  console.error('❌ 多浏览器模拟失败：', err)
  await closeAllLive()
  process.exit(1)
})

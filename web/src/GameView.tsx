import { useEffect, useMemo, useState } from 'react'
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react'
import type { GameState, Me, RoomState } from './types'
import { BlankShield, Crest, Crown, RoundTable } from './Heraldry'

const PHASE_NAMES: Record<string, string> = {
  role_reveal: '查看身份',
  propose: '组队',
  vote: '全员投票',
  quest: '任务出牌',
  lady: '湖中仙女',
  assassinate: '刺杀梅林',
  game_over: '本局结束',
}

export default function GameView({ me, room, game, send }: {
  me: Me
  room: RoomState
  game: GameState
  send: (o: unknown) => void
}) {
  const [holdRole, setHoldRole] = useState(false)
  const [holdLady, setHoldLady] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [ladyPick, setLadyPick] = useState('')
  const [assassinPick, setAssassinPick] = useState('')
  const [confirmAbort, setConfirmAbort] = useState(false)
  const [questPick, setQuestPick] = useState<boolean | null>(null)
  const [pickFull, setPickFull] = useState(false)
  const [sent, setSent] = useState(false)
  const [cardsFlipped, setCardsFlipped] = useState(false)

  // 阶段或轮次切换时清空本地选择
  const attempt = game.proposal?.attempt ?? game.reject_count
  const phaseKey = `${game.phase}:${game.round}:${attempt}`
  useEffect(() => {
    setSelected([])
    setLadyPick('')
    setAssassinPick('')
    setQuestPick(null)
    setPickFull(false)
    setConfirmAbort(false)
    setHoldRole(false)
    setHoldLady(false)
    // 两张牌每轮随机左右，旁人不能凭拇指位置猜出了哪张
    setCardsFlipped(Math.random() < 0.5)
  }, [game.phase, game.round, attempt])

  // 切到后台、锁屏或失焦时立即盖住身份
  useEffect(() => {
    const cover = () => { setHoldRole(false); setHoldLady(false) }
    document.addEventListener('visibilitychange', cover)
    window.addEventListener('pagehide', cover)
    window.addEventListener('blur', cover)
    return () => {
      document.removeEventListener('visibilitychange', cover)
      window.removeEventListener('pagehide', cover)
      window.removeEventListener('blur', cover)
    }
  }, [])

  // 提交后先锁住，等服务端下一次状态；1.5 秒没动静就放开，让玩家能重试
  useEffect(() => setSent(false), [game])
  useEffect(() => {
    if (!sent) return
    const t = window.setTimeout(() => setSent(false), 1500)
    return () => window.clearTimeout(t)
  }, [sent])
  function submit(action: unknown) {
    if (sent) return
    setSent(true)
    send(action)
  }

  // 轮到自己时震一下。只用于大家本来就看得到的角色；刺客不震，否则等于暴露
  const myTurn = game.can_propose || game.can_play_quest || game.can_inspect
  useEffect(() => {
    if (myTurn) navigator.vibrate?.(60)
  }, [myTurn])

  // 对局中保持亮屏；浏览器不支持或拒绝时忽略
  useEffect(() => {
    let lock: WakeLockSentinel | null = null
    let ended = false
    const acquire = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const got = await navigator.wakeLock?.request('screen')
        if (ended) void got?.release()
        else lock = got ?? null
      } catch { /* 省电模式等会拒绝 */ }
    }
    void acquire()
    document.addEventListener('visibilitychange', acquire)
    return () => {
      ended = true
      document.removeEventListener('visibilitychange', acquire)
      void lock?.release()
    }
  }, [])

  // 阶段/轮次/提案切换后的 500ms 内锁住一键不可逆操作，渲染期同步判定避免双击误触
  const [cooldown, setCooldown] = useState(() => ({ key: phaseKey, until: Date.now() + 500 }))
  if (cooldown.key !== phaseKey) {
    setCooldown({ key: phaseKey, until: Date.now() + 500 })
  }
  const [, tickCooldown] = useState(0)
  useEffect(() => {
    const ms = cooldown.until - Date.now()
    if (ms <= 0) return
    const t = window.setTimeout(() => tickCooldown((n) => n + 1), ms + 20)
    return () => window.clearTimeout(t)
  }, [cooldown.until])
  const actionLocked = sent || Date.now() < cooldown.until

  function confirmQuest() {
    if (questPick === null) return
    // 好人选失败时不发送，只清掉选择：规则那行字所有人都一直看得到，这里不能多出任何提示
    if (!questPick && game.my_role.team === 'good') {
      setQuestPick(null)
      return
    }
    submit({ type: 'play_quest_card', success: questPick })
  }

  const playersById = useMemo(() => {
    const m: Record<string, GameState['players'][number]> = {}
    for (const p of game.players) m[p.id] = p
    return m
  }, [game.players])

  const nameOf = (id: string) => {
    const p = playersById[id]
    return p ? `${p.seat} 号 ${p.nickname}` : id
  }

  function toggleMember(id: string) {
    if (selected.includes(id)) {
      setSelected(selected.filter((x) => x !== id))
    } else if (selected.length < game.team_size) {
      setSelected([...selected, id])
    } else {
      setPickFull(true) // 不悄悄顶掉别人
      return
    }
    setPickFull(false)
  }

  const isHost = room.host_id === me.id
  const over = game.phase === 'game_over'
  const history = game.proposals_history ?? []
  const quests = game.quests ?? []
  const lastProposal = history[history.length - 1]
  const lastQuest = quests[quests.length - 1]
  const proposal = game.proposal

  // 刚投完的票翻在各人盾牌旁：被否决后重新组队，或通过后出任务时
  const showVotes = !!lastProposal && lastProposal.round === game.round
    && (game.phase === 'quest' || (game.phase === 'propose' && game.reject_count > 0))
  const voteLine = lastProposal && `${lastProposal.approves} 赞成 ${game.players.length - lastProposal.approves} 否决`
  let recap = ''
  if (game.phase === 'quest' && lastProposal) recap = `队伍通过，${voteLine}`
  else if (game.phase === 'propose' && game.reject_count > 0 && lastProposal) recap = `上次没通过，${voteLine}`
  else if ((game.phase === 'propose' || game.phase === 'lady') && lastQuest) {
    recap = `第 ${lastQuest.round} 轮${lastQuest.success ? '成功' : '失败'}，${lastQuest.fail_count} 张失败牌`
  }

  const members = game.phase === 'propose' ? selected : (game.phase === 'vote' || game.phase === 'quest') ? proposal?.member_ids ?? [] : []
  const picker = game.can_propose
    ? { testid: 'propose-pick', picked: selected, allowed: () => true, onPick: toggleMember }
    : game.can_inspect
      ? { testid: 'lady-inspect', picked: [ladyPick], allowed: (id: string) => !!game.lady?.inspectable_ids.includes(id), onPick: setLadyPick }
      : game.can_assassinate
        ? { testid: 'assassin-pick', picked: [assassinPick], allowed: (id: string) => id !== me.id, onPick: setAssassinPick }
        : null

  function holdProps(open: boolean, set: (v: boolean) => void) {
    return {
      role: 'button',
      tabIndex: 0,
      onContextMenu: (e: MouseEvent) => e.preventDefault(),
      onPointerDown: (e: PointerEvent) => { e.preventDefault(); set(true) },
      onPointerUp: () => set(false),
      onPointerLeave: () => set(false),
      onPointerCancel: () => set(false),
      onKeyDown: (e: KeyboardEvent) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); set(true) } },
      onKeyUp: () => set(false),
      onBlur: () => set(false),
      // 读屏的“激活”没有按下和抬起，只发一次 click：点一下显示，再点盖住
      onClick: (e: MouseEvent) => { if (e.detail === 0) set(!open) },
    }
  }

  return (
    <>
      <header className="banner game-banner">
        <div className="game-bar">
          <span>房间 {room.code}</span>
          {isHost && !over && (confirmAbort ? (
            <span className="abort">
              <button type="button" className="btn-text on-dark strong" onClick={() => { send({ type: 'abort_game' }); setConfirmAbort(false) }} data-testid="confirm-abort-btn">确认作废，回大厅</button>
              <button type="button" className="btn-text on-dark" onClick={() => setConfirmAbort(false)}>取消</button>
            </span>
          ) : (
            <button type="button" className="btn-text on-dark" onClick={() => setConfirmAbort(true)} data-testid="abort-game-btn">作废本局</button>
          ))}
        </div>
        <ol className="quests" data-testid="quest-board">
          {game.quest_board.map((b) => (
            <li key={b.round} className={`quest ${b.status}`} aria-label={`第 ${b.round} 轮，${b.team_size} 人，${b.status === 'success' ? '成功' : b.status === 'fail' ? '失败' : b.status === 'current' ? '正在进行' : '未开始'}`}>
              <BlankShield><span className="quest-size">{b.team_size}</span></BlankShield>
              <span className="quest-note">
                {b.status === 'success' ? '成功' : b.status === 'fail' ? `${b.fail_count} 张失败` : b.double_fail ? '两败才败' : b.status === 'current' ? '本轮' : `第 ${b.round} 轮`}
              </span>
            </li>
          ))}
        </ol>
      </header>

      <main className={`sheet board game-sheet phase-${game.phase}`}>
        <div className="board-table">
        <div className="table-meta">
          {!over && (
            <span className="rejects" role="img" aria-label={`本轮已否决 ${game.reject_count} 次，5 次坏人获胜`}>
              否决 {game.reject_count}/5
              {[1, 2, 3, 4, 5].map((n) => <i key={n} className={n <= game.reject_count ? 'on' : ''} />)}
            </span>
          )}
          {game.lady && !over && <span className="lady-holder" data-testid="lady-holder">仙女在 {nameOf(game.lady.holder_id)}</span>}
        </div>

        <RoundTable
          seats={game.players}
          meId={me.id}
          label="牌桌"
          data-testid={over ? 'all-roles' : undefined}
          renderSeat={(p, _i, style) => {
            const inTeam = members.includes(p.id)
            const picked = picker?.picked.includes(p.id) ?? false
            const done = (game.phase === 'role_reveal' && p.role_confirmed) || (game.phase === 'vote' && p.voted) || (game.phase === 'quest' && inTeam && p.quest_played)
            const revealed = game.all_roles?.find((r) => r.id === p.id)
            const vote = showVotes ? lastProposal.votes?.[p.id] : undefined
            const cls = `seat ${p.online ? '' : 'offline'} ${inTeam || picked ? 'picked' : ''} ${p.id === me.id ? 'me' : ''} ${revealed ? `revealed ${revealed.team}` : ''}`
            const body = (
              <>
                {p.id === game.leader_id && !over && <><Crown /><span className="sr-only">队长</span></>}
                <Crest seat={p.seat} avatar={p.avatar} />
                <span className="seat-no">{p.seat}</span>
                {vote !== undefined && <span className={`ballot ${vote ? 'yes' : 'no'}`} role="img" aria-label={vote ? '赞成' : '否决'}>{vote ? '赞' : '否'}</span>}
                {done && <span className="seat-done" role="img" aria-label="已完成">✓</span>}
                <span className="seat-name">{p.nickname}</span>
                {revealed
                  ? <span className="seat-role">{revealed.role_name}</span>
                  : !p.online && <span className="seat-sub">离线</span>}
              </>
            )
            if (!picker) return <div key={p.id} className={cls} style={style}>{body}</div>
            return (
              <button
                type="button"
                key={p.id}
                className={cls}
                style={style}
                disabled={!picker.allowed(p.id)}
                aria-pressed={picked}
                data-testid={`${picker.testid}-${p.id}`}
                onClick={() => picker.onPick(p.id)}
              >{body}</button>
            )
          }}
        >
          <div className="centre-live" aria-live="polite">
          {over ? (
            <div className={`verdict ${game.winner}`} data-testid="game-over-panel">
              <strong className="centre-title" data-testid="game-winner">{game.winner === 'good' ? '正义阵营获胜' : '邪恶阵营获胜'}</strong>
              <span className="win-reason">{game.win_reason}</span>
            </div>
          ) : (
            <>
              <strong className="centre-title" data-testid="phase-name">{PHASE_NAMES[game.phase] || game.phase}</strong>
              {game.phase === 'role_reveal' && <span>{game.role_confirmed_cnt}/{game.players.length} 人已看清</span>}
              {game.phase === 'propose' && (game.can_propose
                ? <span>{pickFull ? `已选满 ${game.team_size} 人，先点掉一位` : `你是队长，点盾牌选 ${game.team_size} 人`}</span>
                : <span>等 {nameOf(game.leader_id)} 选 {game.team_size} 人</span>)}
              {game.phase === 'vote' && proposal && (
                <span data-testid="pending-voters">{proposal.pending_ids.length > 0 ? `同意这 ${proposal.member_ids.length} 人出任务吗？还有 ${proposal.pending_ids.length} 人没投` : '已全部投完'}</span>
              )}
              {(game.phase === 'propose' || game.phase === 'vote') && game.reject_count === 4 && (
                <strong className="last-chance">这次再不过半，坏人直接获胜</strong>
              )}
              {game.phase === 'quest' && <span>{game.required_fails === 2 ? '这轮要 2 张失败牌才算失败' : '有 1 张失败牌，任务就失败'}</span>}
              {game.phase === 'lady' && (game.can_inspect
                ? <span>点一个人，查他的阵营</span>
                : <span>等 {nameOf(game.lady!.holder_id)} 查验</span>)}
              {game.phase === 'assassinate' && <span>坏人当面商量，由刺客动手</span>}
              {recap && (game.phase !== 'propose' || game.reject_count < 4) && <span className="recap">{recap}</span>}
            </>
          )}
          </div>
        </RoundTable>

        </div>
        <section className="section history board-side">
          <h2>牌局记录</h2>
          {quests.length === 0 && history.length === 0 && <p className="hint">投完第一次票，这里会记下每个人投了什么。</p>}
          {quests.map((q) => (
            <p key={`q-${q.round}`} className={`quest-record ${q.success ? 'ok' : 'bad'}`} data-testid={`quest-record-${q.round}`}>
              <strong>第 {q.round} 轮任务{q.success ? '成功' : '失败'}</strong>
              <span>{q.fail_count} 张失败牌，{q.team_ids.map((id) => playersById[id]?.nickname ?? id).join('、')}</span>
            </p>
          ))}
          {history.slice().reverse().map((p) => (
            <details key={`p-${p.round}-${p.attempt}`} className="proposal-detail">
              <summary>
                <span>第 {p.round} 轮第 {p.attempt} 次提案</span>
                <span className={`outcome ${p.result === 'approved' ? 'yes' : 'no'}`}>{p.approves} : {game.players.length - p.approves} {p.result === 'approved' ? '通过' : '否决'}</span>
              </summary>
              <dl>
                <dt>队长</dt><dd>{nameOf(p.leader_id)}</dd>
                <dt>队伍</dt><dd>{p.member_ids.map(nameOf).join('、')}</dd>
                <dt>赞成</dt><dd>{game.players.filter((gp) => p.votes?.[gp.id]).map((gp) => nameOf(gp.id)).join('、') || '没有人'}</dd>
                <dt>否决</dt><dd>{game.players.filter((gp) => !p.votes?.[gp.id]).map((gp) => nameOf(gp.id)).join('、') || '没有人'}</dd>
              </dl>
            </details>
          ))}
        </section>
      </main>

      <footer className="dock">
        {/* 按住才显示、松手即盖住。好人坏人的底色完全一样，邻座瞟到颜色也猜不出阵营 */}
        {!over && (
          <div className="secrets">
            <div className="secret" data-testid="role-card" aria-label="按住查看我的身份" {...holdProps(holdRole, setHoldRole)}>
              <strong>我的身份</strong>
              <span>按住查看</span>
            </div>
            {/* 查验一提交就进入下一轮，所以结果独立于阶段一直保留 */}
            {game.lady && game.lady.my_checks.length > 0 && (
              <div className="secret" data-testid="my-lady-results" aria-label="按住查看仙女查验结果" {...holdProps(holdLady, setHoldLady)}>
                <strong>查验结果</strong>
                <span>按住查看</span>
              </div>
            )}
          </div>
        )}
        {/* 幕布盖满全屏、内容从顶部排、名单固定四行：旁人从面板的形状也看不出角色 */}
        {holdRole && !over && (
          <div className="secret-sheet" role="status">
            <div className="secret-body">
              <h2 data-testid="my-role-name">{game.my_role.name}</h2>
              <p className="secret-team">{game.my_role.team_name}</p>
              <p className="secret-desc">{game.my_role.description}</p>
              <div className="vision" data-testid="vision-list">
                {Array.from({ length: Math.max(4, game.my_role.vision.length) }, (_, i) => {
                  const v = game.my_role.vision[i]
                  return (
                    <div key={v?.id ?? i} className="vision-row">
                      {v ? <><Crest seat={v.seat} avatar={v.avatar} /><span>{v.seat} 号 {v.nickname}</span><strong>{v.tag}</strong></>
                        : <><BlankShield />{i === 0 && <span>你没有额外视野</span>}</>}
                    </div>
                  )
                })}
              </div>
            </div>
            <p className="secret-tip">松开手指就盖住</p>
          </div>
        )}
        {holdLady && !over && game.lady && (
          <div className="secret-sheet" role="status" data-testid="lady-sheet">
            <div className="secret-body">
              <h2>查验结果</h2>
              <div className="vision">
                {game.lady.my_checks.map((c) => (
                  <div key={c.round} className="vision-row">
                    <span>第 {c.round} 轮，{c.target_name}</span>
                    <strong>{c.faction_label}</strong>
                  </div>
                ))}
              </div>
            </div>
            <p className="secret-tip">松开手指就盖住</p>
          </div>
        )}

        {game.phase === 'role_reveal' && (game.can_confirm_role
          ? <button type="button" className="btn primary" data-testid="confirm-role-btn" disabled={actionLocked} onClick={() => submit({ type: 'confirm_role' })}>我看清了</button>
          : <p className="dock-wait" data-testid="role-confirmed-wait">等其他人看清身份</p>)}

        {game.phase === 'propose' && (
          <div data-testid="propose-panel">
            {game.can_propose ? (
              <button
                type="button"
                className="btn primary"
                disabled={selected.length !== game.team_size || actionLocked}
                data-testid="propose-submit-btn"
                onClick={() => submit({ type: 'propose_team', member_ids: selected })}
              >{selected.length === game.team_size ? '提出这支队伍' : `还要选 ${game.team_size - selected.length} 人`}</button>
            ) : <p className="dock-wait">队长在选人，可以先当面讨论</p>}
          </div>
        )}

        {game.phase === 'vote' && proposal && (
          <div data-testid="vote-panel">
            <p className="dock-rule">赞成过半才通过，平票算否决。</p>
            {game.can_vote ? (
              <div className="ballots">
                <button type="button" className="ballot-btn yes" disabled={actionLocked} data-testid="vote-approve-btn" onClick={() => submit({ type: 'vote_team', approve: true })}>赞成</button>
                <button type="button" className="ballot-btn no" disabled={actionLocked} data-testid="vote-reject-btn" onClick={() => submit({ type: 'vote_team', approve: false })}>否决</button>
              </div>
            ) : <p className="dock-wait" data-testid="vote-waiting">你投过了，全部投完一起亮票</p>}
          </div>
        )}

        {game.phase === 'quest' && (
          <div data-testid="quest-panel">
            {game.can_play_quest ? (
              <>
                {/* 好人与坏人看到完全相同样式和数量的两张牌；好人确认失败时本地温和提示 */}
                <p className="dock-rule" data-testid="quest-rule">好人只能出成功。左右位置每轮随机。</p>
                <div className={`cards ${cardsFlipped ? 'flipped' : ''}`}>
                  <button
                    type="button"
                    className="card-btn"
                    aria-pressed={questPick === true}
                    disabled={actionLocked}
                    data-testid="quest-success-btn"
                    onClick={() => setQuestPick(true)}
                  >成功</button>
                  <button
                    type="button"
                    className="card-btn"
                    aria-pressed={questPick === false}
                    disabled={actionLocked}
                    data-testid="quest-fail-btn"
                    onClick={() => setQuestPick(false)}
                  >失败</button>
                </div>
                <button
                  type="button"
                  className="btn primary"
                  disabled={questPick === null || actionLocked}
                  data-testid="quest-confirm-btn"
                  onClick={confirmQuest}
                >{questPick === null ? '选一张牌' : '确认出牌'}</button>
              </>
            ) : game.my_quest_submitted
              ? <p className="dock-wait" data-testid="quest-waiting">你出过牌了，等其他队员</p>
              : <p className="dock-wait" data-testid="quest-spectator">你不在这支队伍里，等任务结果</p>}
          </div>
        )}

        {game.phase === 'lady' && game.lady && (
          <div data-testid="lady-panel">
            {game.can_inspect ? (
              <button
                type="button"
                className="btn primary"
                disabled={!ladyPick || actionLocked}
                data-testid="lady-confirm-btn"
                onClick={() => submit({ type: 'inspect_player', target_id: ladyPick })}
              >{ladyPick ? <>查验<span className="who">{nameOf(ladyPick)}</span></> : '选一个人查验'}</button>
            ) : <p className="dock-wait">查完后，仙女会交给被查的人</p>}
          </div>
        )}

        {game.phase === 'assassinate' && (
          <div data-testid="assassin-panel">
            {game.can_assassinate ? (
              <button
                type="button"
                className="btn danger"
                disabled={!assassinPick || actionLocked}
                data-testid="assassin-confirm-btn"
                onClick={() => submit({ type: 'assassinate', target_id: assassinPick })}
              >{assassinPick ? <>刺杀<span className="who">{nameOf(assassinPick)}</span></> : '选出你认为的梅林'}</button>
            ) : <p className="dock-wait" data-testid="assassin-waiting">等刺客动手</p>}
          </div>
        )}

        {over && (
          <div className="dock-row">
            <button type="button" className="btn quiet" disabled={actionLocked} data-testid="leave-finished-btn" onClick={() => submit({ type: 'leave_room' })}>离开房间</button>
            {isHost
              ? <button type="button" className="btn primary grow" disabled={actionLocked} data-testid="back-lobby-btn" onClick={() => submit({ type: 'back_to_lobby' })}>再来一局</button>
              : <p className="dock-wait grow">等房主带大家再来一局</p>}
          </div>
        )}
      </footer>
    </>
  )
}

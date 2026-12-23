import { useEffect, useMemo, useState } from 'react'
import type { GameState, Me, RoomState } from './types'

const PHASE_NAMES: Record<string, string> = {
  role_reveal: '查看身份',
  propose: '组队',
  vote: '全员投票',
  quest: '任务出牌',
  lady: '湖中仙女',
  assassinate: '刺杀梅林',
  game_over: '本局结束',
}

export default function GameView({ me, room, game, connected, send }: {
  me: Me
  room: RoomState
  game: GameState
  connected: boolean
  send: (o: unknown) => void
}) {
  const [holdRole, setHoldRole] = useState(false)
  const [holdLady, setHoldLady] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [assassinPick, setAssassinPick] = useState('')
  const [confirmAbort, setConfirmAbort] = useState(false)
  const [showHistory, setShowHistory] = useState(true)
  const [questPick, setQuestPick] = useState<boolean | null>(null)
  const [questHint, setQuestHint] = useState('')

  // 阶段或轮次切换时清空本地选择
  const attempt = game.proposal?.attempt ?? game.reject_count
  const phaseKey = `${game.phase}:${game.round}:${attempt}`
  useEffect(() => {
    setSelected([])
    setAssassinPick('')
    setQuestPick(null)
    setQuestHint('')
  }, [game.phase, game.round, attempt])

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
  const actionLocked = Date.now() < cooldown.until

  function confirmQuest() {
    if (questPick === null) return
    // 好人选失败时不发送，避免服务端报错横幅暴露阵营
    if (!questPick && game.my_role.team === 'good') {
      setQuestPick(null)
      setQuestHint('这张牌现在不能出，请重新选择')
      return
    }
    send({ type: 'play_quest_card', success: questPick })
  }

  const playersById = useMemo(() => {
    const m: Record<string, GameState['players'][number]> = {}
    for (const p of game.players) m[p.id] = p
    return m
  }, [game.players])

  const nameOf = (id: string) => {
    const p = playersById[id]
    return p ? `#${p.seat} ${p.nickname}` : id
  }

  function toggleMember(id: string) {
    if (selected.includes(id)) {
      setSelected(selected.filter((x) => x !== id))
    } else if (selected.length < game.team_size) {
      setSelected([...selected, id])
    } else {
      setSelected([...selected.slice(1), id]) // 满员后再点新成员则替换最早选的一位
    }
  }

  const isHost = room.host_id === me.id

  return (
    <div className="stack">
      <section className="card game-top">
        <div className="row space-between center">
          <div>
            <div className="muted small">房间 <strong>{room.code}</strong> · {connected ? '🟢 实时同步' : '🔴 重连中'}</div>
            <h1 className="phase-title" data-testid="phase-name">{PHASE_NAMES[game.phase] || game.phase}</h1>
          </div>
          <div className="col align-right">
            <span className="badge blue">第 {game.round} / 5 轮</span>
            <span className="small muted">队长：{nameOf(game.leader_id)}</span>
            {game.lady && <span className="small muted" data-testid="lady-holder">🧚 仙女持有人：{nameOf(game.lady.holder_id)}</span>}
            <span className={`small ${game.reject_count >= 3 ? 'danger-text' : 'muted'}`}>本轮被否决：{game.reject_count} / 5</span>
          </div>
        </div>

        <div className="quest-board" data-testid="quest-board">
          {game.quest_board.map((b) => (
            <div key={b.round} className={`quest-token ${b.status}`} title={b.double_fail ? '需 2 张失败票才失败' : '1 张失败票即失败'}>
              <div className="q-num">第{b.round}轮</div>
              <div className="q-size">{b.team_size}人{b.double_fail ? '*' : ''}</div>
              <div className="q-mark">
                {b.status === 'success' ? '✓' : b.status === 'fail' ? `✗${b.fail_count ?? ''}` : b.status === 'current' ? '●' : '·'}
              </div>
            </div>
          ))}
        </div>
        <p className="muted tiny center-text">带 * 的第 4 轮（7 人及以上）需 2 张失败票才算失败，其余轮次 1 张失败票即失败。</p>

        {isHost && game.phase !== 'game_over' && (
          <div className="row end mt-sm">
            {confirmAbort ? (
              <>
                <button type="button" className="danger-outline small-btn" onClick={() => { send({ type: 'abort_game' }); setConfirmAbort(false) }} data-testid="confirm-abort-btn">确认作废本局回大厅</button>
                <button type="button" className="text-btn" onClick={() => setConfirmAbort(false)}>取消</button>
              </>
            ) : (
              <button type="button" className="text-btn small muted" onClick={() => setConfirmAbort(true)} data-testid="abort-game-btn">作废本局回大厅</button>
            )}
          </div>
        )}
      </section>

      {/* 身份卡：默认盖住，按住才显示，松手隐藏 */}
      <section
        className={`card role-card ${holdRole ? 'revealed' : 'hidden-role'} ${game.my_role.team}`}
        data-testid="role-card"
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => { e.preventDefault(); setHoldRole(true) }}
        onPointerUp={() => setHoldRole(false)}
        onPointerLeave={() => setHoldRole(false)}
        onPointerCancel={() => setHoldRole(false)}
      >
        {holdRole ? (
          <div className="role-revealed-inner">
            <div className="small muted">松开手指立即盖住</div>
            <h2 className="my-role-name" data-testid="my-role-name">{game.my_role.name}</h2>
            <div className={`badge ${game.my_role.team === 'good' ? 'blue' : 'red'}`}>{game.my_role.team_name}</div>
            <p className="role-desc">{game.my_role.description}</p>
            {game.my_role.vision.length > 0 ? (
              <div className="vision-box" data-testid="vision-list">
                <div className="small strong mb-xs">你开局能看到的人：</div>
                {game.my_role.vision.map((v) => (
                  <div key={v.id} className="vision-row">
                    <span>{v.avatar} #{v.seat} {v.nickname}</span>
                    <span className="tag gold-text">{v.tag}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="vision-box muted small">你的视野：只知道自己的身份，没有其他开局可见信息。</div>
            )}
          </div>
        ) : (
          <div className="role-cover">
            <div className="shield">🛡️</div>
            <h3>身份已盖住</h3>
            <p className="muted small">按住这张卡才显示身份与视野，松手就隐藏</p>
          </div>
        )}
      </section>

      {/* 查验一提交就进入下一轮，所以结果独立于阶段一直保留；同样按住才显示 */}
      {game.lady && game.lady.my_checks.length > 0 && (
        <section
          className="card lady-private hold-card"
          data-testid="my-lady-results"
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => { e.preventDefault(); setHoldLady(true) }}
          onPointerUp={() => setHoldLady(false)}
          onPointerLeave={() => setHoldLady(false)}
          onPointerCancel={() => setHoldLady(false)}
        >
          <div className="small strong mb-xs">🧚 我的仙女查验结果（仅你可见）</div>
          {holdLady ? game.lady.my_checks.map((c) => (
            <div key={c.round} className="row space-between">
              <span>第 {c.round} 轮：查验了 {c.target_name}</span>
              <strong className={c.faction === 'good' ? 'blue-text' : 'danger-text'}>{c.faction_label}</strong>
            </div>
          )) : <div className="muted small">按住这里查看，松手就隐藏</div>}
        </section>
      )}

      {game.phase === 'role_reveal' && (
        <section className="card">
          <h2>查看身份</h2>
          <p className="muted small">请各自按住上方身份卡查看，避免被邻座看到。看清后点击确认。</p>
          {game.can_confirm_role ? (
            <button type="button" className="primary big full" data-testid="confirm-role-btn" onClick={() => send({ type: 'confirm_role' })}>我已看清身份，确认</button>
          ) : (
            <div className="waiting-banner" data-testid="role-confirmed-wait">已确认，等待其他人（{game.role_confirmed_cnt}/{game.players.length}）</div>
          )}
          <div className="chips mt">
            {game.players.map((p) => (
              <span key={p.id} className={`chip ${p.role_confirmed ? 'ok' : ''}`}>{p.nickname} {p.role_confirmed ? '✓' : '…'}</span>
            ))}
          </div>
        </section>
      )}

      {game.phase === 'propose' && (
        <section className="card" data-testid="propose-panel">
          <h2>组队 · 需选 {game.team_size} 人</h2>
          <p className="muted small">队长：<strong>{nameOf(game.leader_id)}</strong>。队长选够人数后全员投票，赞成过半（平票不算）才通过。</p>
          {game.can_propose ? (
            <>
              <div className="pick-grid mt">
                {game.players.map((p) => {
                  const idx = selected.indexOf(p.id)
                  return (
                    <button
                      type="button"
                      key={p.id}
                      className={`pick-btn ${idx >= 0 ? 'selected' : ''}`}
                      data-testid={`propose-pick-${p.id}`}
                      onClick={() => toggleMember(p.id)}
                    >
                      <span className="avatar">{p.avatar}</span>
                      <span>#{p.seat} {p.nickname}</span>
                      <span className="small muted">{idx >= 0 ? `已选 ${idx + 1}` : p.online ? '' : '离线'}</span>
                    </button>
                  )
                })}
              </div>
              <button
                type="button"
                className="primary big full mt"
                disabled={selected.length !== game.team_size}
                data-testid="propose-submit-btn"
                onClick={() => send({ type: 'propose_team', member_ids: selected })}
              >提出队伍（已选 {selected.length}/{game.team_size}）</button>
            </>
          ) : (
            <div className="waiting-banner">等待队长 {nameOf(game.leader_id)} 提出队伍…</div>
          )}
          {game.reject_count === 4 && (
            <div className="alert warn mt">⚠️ 本轮已连续 4 次被否决！下一次提案若再被否决（含平票），坏人直接获胜！</div>
          )}
        </section>
      )}

      {game.phase === 'vote' && game.proposal && (
        <section className="card" data-testid="vote-panel">
          <h2>全员投票（第 {game.proposal.attempt} 次提案）</h2>
          <p className="small muted">全部投完后才公开每个人的票，现在只显示谁还没投。</p>
          <div className="chips">
            {game.proposal.member_ids.map((id) => (
              <span key={id} className="chip selected">{playersById[id] ? `${playersById[id].avatar} ${nameOf(id)}` : nameOf(id)}</span>
            ))}
          </div>
          <div className="pending-box" data-testid="pending-voters">
            还未投票（{game.proposal.pending_ids.length} 人）：
            {game.proposal.pending_ids.length > 0
              ? game.proposal.pending_ids.map((id) => playersById[id]?.nickname || id).join('、')
              : '已全部投完'}
          </div>
          {game.can_vote ? (
            <div className="vote-buttons mt">
              <button type="button" className="vote-btn approve" disabled={actionLocked} data-testid="vote-approve-btn" onClick={() => send({ type: 'vote_team', approve: true })}>👍 赞成</button>
              <button type="button" className="vote-btn reject" disabled={actionLocked} data-testid="vote-reject-btn" onClick={() => send({ type: 'vote_team', approve: false })}>👎 否决</button>
            </div>
          ) : (
            <div className="waiting-banner mt" data-testid="vote-waiting">你已投票，等待其他人（{game.proposal.voted_count}/{game.players.length}）…</div>
          )}
        </section>
      )}

      {game.phase === 'quest' && (
        <section className="card" data-testid="quest-panel">
          <h2>任务出牌</h2>
          <p className="muted small">本轮任务 {game.team_size} 人，需要 {game.required_fails === 2 ? '至少 2 张失败票才失败' : '1 张失败票即失败'}；只公布失败票数量，不公布谁出的。</p>
          <div className="chips">
            {game.proposal?.member_ids.map((id) => {
              const p = playersById[id]
              return <span key={id} className="chip">{p?.nickname} {p?.quest_played ? '✓ 已出牌' : '未出牌'}</span>
            })}
          </div>
          {game.can_play_quest ? (
            <div className="mt">
              <p className="small center-text muted">请先选择，再点确认出牌（界面人人一样）：</p>
              {/* 好人与坏人看到完全相同样式和数量的两个按钮；好人确认失败时本地温和提示 */}
              <div className="quest-buttons">
                <button
                  type="button"
                  className={`quest-btn ${questPick === true ? 'selected' : ''}`}
                  aria-pressed={questPick === true}
                  disabled={actionLocked}
                  data-testid="quest-success-btn"
                  onClick={() => { setQuestPick(true); setQuestHint('') }}
                >成功</button>
                <button
                  type="button"
                  className={`quest-btn ${questPick === false ? 'selected' : ''}`}
                  aria-pressed={questPick === false}
                  disabled={actionLocked}
                  data-testid="quest-fail-btn"
                  onClick={() => { setQuestPick(false); setQuestHint('') }}
                >失败</button>
              </div>
              <button
                type="button"
                className="primary big full quest-confirm-btn"
                disabled={questPick === null || actionLocked}
                data-testid="quest-confirm-btn"
                onClick={confirmQuest}
              >确认出牌</button>
              {questHint && <p className="muted small center-text quest-hint" data-testid="quest-hint">{questHint}</p>}
            </div>
          ) : game.my_quest_submitted ? (
            <div className="waiting-banner mt" data-testid="quest-waiting">你已出过任务牌，等待其他队员出牌…</div>
          ) : (
            <div className="waiting-banner mt" data-testid="quest-spectator">你不是本轮任务成员，请静候任务结果…</div>
          )}
        </section>
      )}

      {game.phase === 'lady' && game.lady && (
        <section className="card" data-testid="lady-panel">
          <h2>🧚 湖中仙女查验</h2>
          <p className="small muted">当前持有人：<strong>{nameOf(game.lady.holder_id)}</strong>（查完后按住页面上方的“我的仙女查验结果”查看，仙女交给被查的人）</p>
          {game.can_inspect ? (
            <>
              <p className="small">请选择一名未用过仙女且非本人的玩家查验阵营（只显示好人或坏人）：</p>
              <div className="pick-grid">
                {game.players.map((p) => {
                  const allowed = game.lady?.inspectable_ids.includes(p.id)
                  return (
                    <button
                      type="button"
                      key={p.id}
                      className="pick-btn"
                      disabled={!allowed || actionLocked}
                      data-testid={`lady-inspect-${p.id}`}
                      onClick={() => send({ type: 'inspect_player', target_id: p.id })}
                    >
                      <span className="avatar">{p.avatar}</span>
                      <span>#{p.seat} {p.nickname}</span>
                      <span className="small muted">{allowed ? '可查验' : '不可查（本人/已用过）'}</span>
                    </button>
                  )
                })}
              </div>
            </>
          ) : (
            <div className="waiting-banner">等待持有人 {nameOf(game.lady.holder_id)} 查验…</div>
          )}
        </section>
      )}

      {game.phase === 'assassinate' && (
        <section className="card" data-testid="assassin-panel">
          <h2>🗡️ 刺杀梅林</h2>
          <p className="small muted">好人已完成 3 次任务！坏人请当面商量，最后由刺客在手机上下手。选中梅林坏人翻盘，否则好人获胜。</p>
          {game.can_assassinate ? (
            <>
              <div className="pick-grid">
                {game.players.map((p) => (
                  <button
                    type="button"
                    key={p.id}
                    className={`pick-btn ${assassinPick === p.id ? 'selected' : ''}`}
                    data-testid={`assassin-pick-${p.id}`}
                    onClick={() => setAssassinPick(p.id)}
                  >
                    <span className="avatar">{p.avatar}</span>
                    <span>#{p.seat} {p.nickname}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="danger big full mt"
                disabled={!assassinPick}
                data-testid="assassin-confirm-btn"
                onClick={() => send({ type: 'assassinate', target_id: assassinPick })}
              >确认刺杀此人</button>
            </>
          ) : (
            <div className="waiting-banner" data-testid="assassin-waiting">坏人正在当面讨论并执行刺杀…</div>
          )}
        </section>
      )}

      {game.phase === 'game_over' && (
        <section className="card result-card" data-testid="game-over-panel">
          <div className={`result-banner ${game.winner}`}>
            <div className="result-icon">{game.winner === 'good' ? '🏆' : '⚔️'}</div>
            <h2 data-testid="game-winner">{game.winner === 'good' ? '正义阵营获胜' : '邪恶阵营获胜'}</h2>
            <p className="win-reason">{game.win_reason}</p>
          </div>
          <h3>全员身份公开 <span className="muted small">（不公开谁出过失败票）</span></h3>
          <div className="reveal-grid" data-testid="all-roles">
            {(game.all_roles || []).map((r) => (
              <div key={r.id} className={`reveal-item ${r.team}`}>
                <div className="avatar big">{r.avatar}</div>
                <div className="strong">#{r.seat} {r.nickname}</div>
                <div className={`role-pill ${r.team}`}>{r.role_name}</div>
              </div>
            ))}
          </div>
          {isHost ? (
            <button type="button" className="primary big full mt" disabled={actionLocked} data-testid="back-lobby-btn" onClick={() => send({ type: 'back_to_lobby' })}>回到大厅 · 再来一局</button>
          ) : (
            <p className="muted small center-text mt">房主可点击“回到大厅”带大家开始下一局，你也可以直接离开房间。</p>
          )}
          <button type="button" className="secondary full" disabled={actionLocked} data-testid="leave-finished-btn" onClick={() => send({ type: 'leave_room' })}>离开房间</button>
        </section>
      )}

      {/* 牌局记录 */}
      <section className="card">
        <div className="row space-between center pointer" onClick={() => setShowHistory(!showHistory)}>
          <h3 className="mb0">📜 牌局记录</h3>
          <span className="muted small">{showHistory ? '收起 ▲' : '展开 ▼'}</span>
        </div>
        {showHistory && (
          <div className="mt-sm">
            {(!game.quests || game.quests.length === 0) && (!game.proposals_history || game.proposals_history.length === 0) && (
              <p className="muted small">还没有已完成的投票或任务记录。</p>
            )}
            {(game.quests || []).map((q) => (
              <div key={`q-${q.round}`} className={`history-item ${q.success ? 'ok' : 'bad'}`} data-testid={`quest-record-${q.round}`}>
                第 {q.round} 轮任务：<strong>{q.success ? '成功' : '失败'}</strong>（{q.fail_count} 张失败票）
              </div>
            ))}
            {(game.proposals_history || []).slice().reverse().map((p) => (
              <details key={`p-${p.round}-${p.attempt}`} className="proposal-detail">
                <summary>
                  第 {p.round} 轮第 {p.attempt} 次提案：{p.result === 'approved' ? '✅ 通过' : '❌ 否决'}（{p.approves} 票赞成 / {game.players.length} 人）
                </summary>
                <div className="vote-detail-list">
                  {game.players.map((gp) => {
                    const v = p.votes?.[gp.id]
                    return (
                      <div key={gp.id} className="row space-between small">
                        <span>{gp.nickname}</span>
                        <span className={v ? 'blue-text' : 'danger-text'}>{v ? '赞成' : '否决'}</span>
                      </div>
                    )
                  })}
                </div>
              </details>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

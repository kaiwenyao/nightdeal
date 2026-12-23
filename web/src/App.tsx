import { useCallback, useEffect, useRef, useState } from 'react'
import type { Me, Snapshot } from './types'
import GameView from './GameView'

const AVATARS = ['🦉', '🦊', '🦁', '🐺', '🦅', '🐉', '🦄', '🐯', '🐸', '🐼', '🦌', '🐱', '🐨', '🦜', '🐢', '🐙']
const NICKNAMES = [
  '银盔骑士', '渡鸦旅人', '晨曦游侠', '红袍术士', '孤狼猎手', '铁盾卫士', '林间射手', '星光贤者',
  '白鸽信使', '黑曜剑客', '远山樵夫', '湖畔吟者', '风语者', '龙焰学徒', '雾都侦探', '琥珀商人',
]

function randomNick() {
  return NICKNAMES[Math.floor(Math.random() * NICKNAMES.length)] + Math.floor(Math.random() * 90 + 10)
}
function randomAvatar() {
  return AVATARS[Math.floor(Math.random() * AVATARS.length)]
}
function clearTimer(ref: { current: number | null }) {
  if (ref.current !== null) {
    window.clearTimeout(ref.current)
    ref.current = null
  }
}

export default function App() {
  const [me, setMe] = useState<Me | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [snap, setSnap] = useState<Snapshot | null>(null)
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nickInput, setNickInput] = useState(randomNick)
  const [avInput, setAvInput] = useState(randomAvatar)
  const [busy, setBusy] = useState(false)

  const wsRef = useRef<WebSocket | null>(null)
  const reconnectRef = useRef<number | null>(null)
  const ackTimerRef = useRef<number | null>(null)
  const probeTimerRef = useRef<number | null>(null)
  const connectTimerRef = useRef<number | null>(null)
  const errorTimerRef = useRef<number | null>(null)

  const showError = useCallback((msg: string) => {
    setError(msg)
    if (errorTimerRef.current) window.clearTimeout(errorTimerRef.current)
    errorTimerRef.current = window.setTimeout(() => setError(null), 6000)
  }, [])

  const clearSocketTimers = useCallback(() => {
    clearTimer(reconnectRef)
    clearTimer(ackTimerRef)
    clearTimer(probeTimerRef)
    clearTimer(connectTimerRef)
  }, [])

  const connectWS = useCallback(function connect(force = false) {
    if (!force && wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return
    }
    clearSocketTimers()
    setConnected(false)
    const old = wsRef.current
    wsRef.current = null
    if (old) {
      // 先摘除回调再关闭，旧连接的 close/message 不得覆盖新连接状态
      old.onopen = old.onmessage = old.onclose = old.onerror = null
      try { old.close() } catch { /* ignore */ }
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`)
    wsRef.current = ws
    // CONNECTING 卡死兜底（弱网握手最长给 10s）
    connectTimerRef.current = window.setTimeout(() => {
      if (wsRef.current === ws && ws.readyState === WebSocket.CONNECTING) connect(true)
    }, 10000)

    ws.onopen = () => {
      if (wsRef.current !== ws) return
      clearTimer(connectTimerRef)
      setConnected(true)
    }
    ws.onmessage = (ev) => {
      if (wsRef.current !== ws) return
      // 任何服务端消息都说明链路存活
      clearTimer(ackTimerRef)
      clearTimer(probeTimerRef)
      try {
        const msg = JSON.parse(ev.data)
        if (msg.type === 'state') {
          const data: Snapshot = msg.data
          ;(window as unknown as { __avalonState?: Snapshot }).__avalonState = data
          setSnap(data)
          if (data.me) setMe(data.me)
        } else if (msg.type === 'error') {
          showError(msg.message || '操作被拒绝')
        }
      } catch {
        // ignore malformed frame
      }
    }
    ws.onclose = () => {
      if (wsRef.current !== ws) return // 已被新连接取代
      clearSocketTimers()
      setConnected(false)
      wsRef.current = null
      reconnectRef.current = window.setTimeout(() => connect(), 1200)
    }
    ws.onerror = () => {
      // onclose 会统一处理重连
    }
  }, [showError, clearSocketTimers])

  const probeSocket = useCallback((timeoutMs: number) => {
    const ws = wsRef.current
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      connectWS(true)
      return
    }
    if (ws.readyState === WebSocket.CONNECTING) {
      // 连接中不另设探测超时，避免缩短 10s 握手期限
      clearTimer(probeTimerRef)
      return
    }
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'ping' })) } catch { /* 超时后统一换连接 */ }
    }
    clearTimer(probeTimerRef)
    probeTimerRef.current = window.setTimeout(() => {
      probeTimerRef.current = null
      if (wsRef.current === ws) connectWS(true)
    }, timeoutMs)
  }, [connectWS])

  useEffect(() => {
    fetch('/api/me', { credentials: 'same-origin' })
      .then(async (r) => {
        if (r.ok) {
          const d = await r.json()
          setMe(d.user)
        }
      })
      .catch(() => {})
      .finally(() => setAuthChecked(true))
  }, [])

  const userId = me?.id

  useEffect(() => {
    if (userId) connectWS()
  }, [userId, connectWS])

  // 20s 心跳 + 切回前台/网络恢复时主动探测，3~4s 无回包即换新连接
  useEffect(() => {
    if (!userId) return
    const id = window.setInterval(() => {
      if (wsRef.current?.readyState === WebSocket.OPEN) probeSocket(4000)
    }, 20000)
    const onVisible = () => { if (document.visibilityState === 'visible') probeSocket(3000) }
    const onWake = () => probeSocket(3000)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('pageshow', onWake)
    window.addEventListener('online', onWake)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pageshow', onWake)
      window.removeEventListener('online', onWake)
    }
  }, [userId, probeSocket])

  // 卸载时清理定时器与连接
  useEffect(() => () => {
    clearSocketTimers()
    clearTimer(errorTimerRef)
    const ws = wsRef.current
    wsRef.current = null
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      try { ws.close() } catch { /* ignore */ }
    }
  }, [clearSocketTimers])

  const send = useCallback((obj: unknown) => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showError('连接尚未恢复，请稍候再试')
      return
    }
    ws.send(JSON.stringify(obj))
    if ((obj as { type?: string })?.type !== 'ping') {
      // 非 ping 操作 5s 内无任何服务端回应视为可能未送达；连续点击不推迟计时，绝不自动重发
      if (ackTimerRef.current !== null) return
      ackTimerRef.current = window.setTimeout(() => {
        ackTimerRef.current = null
        if (wsRef.current !== ws) return
        showError('操作可能未送达，请检查网络后重试')
        connectWS(true)
      }, 5000)
    }
  }, [showError, connectWS])

  async function enterSession(nick: string, avatar: string) {
    setBusy(true)
    try {
      const r = await fetch('/api/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: nick, avatar }),
      })
      const d = await r.json()
      if (!r.ok) throw new Error(d.error || '进入失败')
      setMe(d.user)
      connectWS()
    } catch (e) {
      showError(e instanceof Error ? e.message : '进入失败')
    } finally {
      setBusy(false)
    }
  }

  if (!authChecked) {
    return <div className="page loading-page">正在进入阿瓦隆…</div>
  }

  if (!me) {
    return (
      <div className="page narrow">
        <header className="hero">
          <div className="crest">⚔️</div>
          <h1>阿瓦隆</h1>
          <p>面对面面杀助手 · 发身份、投票、计分，讨论全当面</p>
        </header>
        {error && <div className="alert error" data-testid="error-banner" onClick={() => setError(null)}>{error}</div>}
        <section className="card">
          <h2>给自己起个代号</h2>
          <label className="field-label">昵称</label>
          <div className="row gap">
            <input
              aria-label="昵称"
              value={nickInput}
              maxLength={20}
              onChange={(e) => setNickInput(e.target.value)}
              placeholder="输入昵称"
            />
            <button type="button" className="icon-btn" title="随机昵称" aria-label="随机昵称" onClick={() => setNickInput(randomNick())}>🎲</button>
          </div>
          <label className="field-label">头像</label>
          <div className="avatar-grid">
            {AVATARS.map((a) => (
              <button
                type="button"
                key={a}
                className={`avatar-pick ${avInput === a ? 'selected' : ''}`}
                onClick={() => setAvInput(a)}
              >{a}</button>
            ))}
          </div>
          <div className="row gap">
            <button type="button" className="secondary grow" onClick={() => setAvInput(randomAvatar())}>🎲 换个头像</button>
          </div>
          <button
            type="button"
            className="primary full big"
            disabled={busy || !nickInput.trim()}
            onClick={() => enterSession(nickInput.trim(), avInput)}
          >进入阿瓦隆</button>
        </section>
      </div>
    )
  }

  const room = snap?.room ?? null
  const game = snap?.game ?? null

  return (
    <div className="page">
      {error && <div className="alert error" data-testid="error-banner" role="alert" onClick={() => setError(null)}>{error}</div>}
      {!connected && (
        <div className="alert warn" data-testid="offline-banner">连接断开，正在自动重连…（座位与身份已保留）</div>
      )}
      {!room ? (
        <Home
          me={me}
          onProfileSaved={(u) => setMe(u)}
          showError={showError}
          onErrorClear={() => setError(null)}
          onRoomEntered={() => {
            // HTTP 进房后若 WS 已连，服务端会推送 state；这里也可主动 ping 触发同步
            connectWS()
          }}
        />
      ) : room.status === 'lobby' ? (
        <Lobby me={me} room={room} connected={connected} send={send} />
      ) : game ? (
        <GameView me={me} room={room} game={game} connected={connected} send={send} />
      ) : (
        <div className="loading-page">正在同步牌局…</div>
      )}
    </div>
  )
}

function Home({ me, onProfileSaved, showError, onRoomEntered }: {
  me: Me
  onProfileSaved: (u: Me) => void
  showError: (m: string) => void
  onErrorClear: () => void
  onRoomEntered: () => void
}) {
  const [createPw, setCreatePw] = useState('')
  const initialCode = new URLSearchParams(window.location.search).get('room') || ''
  const [joinCode, setJoinCode] = useState(initialCode)
  const [joinPw, setJoinPw] = useState('')
  const [formError, setFormError] = useState('')
  const [editingProfile, setEditingProfile] = useState(false)
  const [nick, setNick] = useState(me.nickname)
  const [avatar, setAvatar] = useState(me.avatar)
  const [busy, setBusy] = useState(false)

  async function createRoom() {
    setBusy(true)
    setFormError('')
    try {
      const r = await fetch('/api/rooms', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: createPw }),
      })
      const d = await r.json()
      if (!r.ok) throw new Error(d.error || '建房失败')
      window.history.replaceState(null, '', `/?room=${d.code}`)
      onRoomEntered()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : '建房失败')
    } finally {
      setBusy(false)
    }
  }

  async function joinRoom() {
    const code = joinCode.trim()
    if (!/^\d{4}$/.test(code)) {
      setFormError('请输入 4 位数字房间号')
      return
    }
    setBusy(true)
    setFormError('')
    try {
      const r = await fetch(`/api/rooms/${code}/join`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: joinPw }),
      })
      const d = await r.json()
      if (!r.ok) {
        setFormError(d.error || '进房失败')
        return
      }
      window.history.replaceState(null, '', `/?room=${d.code}`)
    } catch (e) {
      setFormError(e instanceof Error ? e.message : '进房失败')
    } finally {
      setBusy(false)
    }
  }

  async function saveProfile() {
    const r = await fetch('/api/me', {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: nick, avatar }),
    })
    const d = await r.json()
    if (r.ok) {
      onProfileSaved(d.user)
      setEditingProfile(false)
    } else {
      showError(d.error || '保存失败')
    }
  }

  return (
    <div className="stack">
      <section className="card profile-bar">
        <div className="row space-between center">
          <div className="row gap center">
            <span className="big-avatar">{me.avatar}</span>
            <div>
              <div className="muted small">当前身份</div>
              <strong>{me.nickname}</strong>
            </div>
          </div>
          <button type="button" className="text-btn" onClick={() => setEditingProfile(!editingProfile)}>{editingProfile ? '取消' : '编辑'}</button>
        </div>
        {editingProfile && (
          <div className="mt">
            <div className="row gap">
              <input aria-label="修改昵称" value={nick} onChange={(e) => setNick(e.target.value)} />
              <button type="button" className="icon-btn" onClick={() => setNick(randomNick())}>🎲</button>
            </div>
            <div className="row gap wrap mt">
              {AVATARS.map((a) => (
                <button type="button" key={a} className={`avatar-pick small ${avatar === a ? 'selected' : ''}`} onClick={() => setAvatar(a)}>{a}</button>
              ))}
            </div>
            <button type="button" className="primary mt" onClick={saveProfile}>保存资料</button>
          </div>
        )}
      </section>

      {formError && <div className="alert error" data-testid="form-error" onClick={() => setFormError('')}>{formError}</div>}

      <section className="card">
        <h2>创建房间</h2>
        <p className="muted small">建房后把 4 位房间号告诉身边的朋友，密码可选。</p>
        <label className="field-label">房间密码（可选）</label>
        <input aria-label="建房密码" type="text" value={createPw} onChange={(e) => setCreatePw(e.target.value)} placeholder="不设密码可留空" />
        <button type="button" className="primary full big mt" disabled={busy} onClick={createRoom} data-testid="create-room-btn">🏠 创建房间</button>
      </section>

      <section className="card">
        <h2>加入房间</h2>
        <label className="field-label">4 位房间号</label>
        <input
          aria-label="房间号"
          className="code-input"
          inputMode="numeric"
          maxLength={4}
          value={joinCode}
          onChange={(e) => setJoinCode(e.target.value.replace(/\D/g, ''))}
          placeholder="例如 1234"
        />
        <label className="field-label">房间密码（有密码时填写）</label>
        <input aria-label="进房密码" type="password" value={joinPw} onChange={(e) => setJoinPw(e.target.value)} placeholder="无密码可留空" />
        <button type="button" className="secondary full big mt" disabled={busy} onClick={joinRoom} data-testid="join-room-btn">进入房间</button>
      </section>
    </div>
  )
}

function Lobby({ me, room, connected, send }: {
  me: Me
  room: Snapshot['room'] & {}
  connected: boolean
  send: (o: unknown) => void
}) {
  const isHost = room.host_id === me.id
  const s = room.settings
  const [pwEdit, setPwEdit] = useState('')
  const [dragId, setDragId] = useState<string | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)
  const [copyState, setCopyState] = useState<'' | 'ok' | 'fail'>('')
  const [kickId, setKickId] = useState<string | null>(null)
  // 原生拖放只适合鼠标；触屏用每行的 ⠿ 手柄拖动
  const [finePointer] = useState(() => window.matchMedia('(pointer: fine)').matches)
  const inviteLink = `${window.location.origin}/?room=${room.code}`

  function seatIndexAt(x: number, y: number): number | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-seat-index]')
    return el ? Number(el.dataset.seatIndex) : null
  }

  function endTouchDrag(target: number | null) {
    if (target !== null) dropOn(target)
    setDragId(null)
    setOverIdx(null)
  }

  function toggleSetting(key: 'mordred' | 'oberon' | 'lady') {
    if (!isHost) return
    send({ type: 'update_settings', [key]: !s[key] })
  }

  function moveSeat(index: number, delta: number) {
    const order = room.players.map((p) => p.id)
    const target = index + delta
    if (target < 0 || target >= order.length) return
    const tmp = order[index]
    order[index] = order[target]
    order[target] = tmp
    send({ type: 'reorder_seats', user_ids: order })
  }

  function dropOn(targetIdx: number) {
    if (!isHost || !dragId) return
    const order = room.players.map((p) => p.id)
    const from = order.indexOf(dragId)
    if (from < 0 || from === targetIdx) return
    order.splice(from, 1)
    order.splice(targetIdx, 0, dragId)
    setDragId(null)
    send({ type: 'reorder_seats', user_ids: order })
  }

  async function copyLink() {
    let ok = false
    try {
      await navigator.clipboard.writeText(inviteLink)
      ok = true
    } catch {
      // 局域网 HTTP 下没有 Clipboard API，退回旧接口
      const ta = document.createElement('textarea')
      ta.value = inviteLink
      ta.readOnly = true
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      ok = document.execCommand('copy')
      ta.remove()
    }
    setCopyState(ok ? 'ok' : 'fail')
  }

  const offlineNames = room.players.filter((p) => !p.online).map((p) => p.nickname)

  return (
    <div className="stack">
      <section className="card room-banner">
        <div className="row space-between center">
          <div>
            <div className="muted small">房间号（当面念给朋友）</div>
            <div className="room-code" data-testid="room-code">{room.code}</div>
          </div>
          <div className="col gap-end">
            {room.has_password && <span className="badge gold">🔒 密码房</span>}
            <button type="button" className="text-btn" onClick={copyLink}>复制邀请链接</button>
          </div>
        </div>
        {copyState && (
          <div className="mt" data-testid="invite-link">
            <div className="small muted">{copyState === 'ok' ? '✅ 已复制，也可以手动复制：' : '浏览器不允许自动复制，请长按下方链接复制：'}</div>
            <input aria-label="邀请链接" readOnly value={inviteLink} onFocus={(e) => e.currentTarget.select()} />
          </div>
        )}
        <div className="muted small mt">在线状态、座位与设置实时同步 · {connected ? '已连接' : '重连中'}</div>
      </section>

      {room.config_warning && (
        <div className="alert warn" data-testid="config-warning">⚠️ {room.config_warning}（仍可勾选，开局时会按人数与角色规则校验）</div>
      )}
      {s.lady && room.players.length < 7 && (
        <div className="alert warn" data-testid="lady-warning">🧚 湖中仙女建议 7 人以上使用；当前 {room.players.length} 人也能开，由房主决定。</div>
      )}

      <section className="card">
        <h2>座位顺序 <span className="muted small">（顺时针换队长，与现场围坐一致）</span></h2>
        <ul className="seat-list" data-testid="seat-list">
          {room.players.map((p, i) => (
            <li
              key={p.id}
              className={`seat-item ${!p.online ? 'offline' : ''} ${dragId && overIdx === i ? 'drag-over' : ''}`}
              draggable={isHost && finePointer}
              data-seat-index={i}
              data-testid={`seat-item-${p.id}`}
              onDragStart={() => setDragId(p.id)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => dropOn(i)}
            >
              {isHost && (
                <span
                  className="drag-handle"
                  aria-hidden="true"
                  data-testid={`seat-handle-${p.id}`}
                  onPointerDown={(e) => {
                    if (e.pointerType === 'mouse') return
                    e.currentTarget.setPointerCapture(e.pointerId)
                    setDragId(p.id)
                    setOverIdx(i)
                  }}
                  onPointerMove={(e) => { if (e.pointerType !== 'mouse' && dragId === p.id) setOverIdx(seatIndexAt(e.clientX, e.clientY)) }}
                  onPointerUp={(e) => { if (e.pointerType !== 'mouse' && dragId === p.id) endTouchDrag(seatIndexAt(e.clientX, e.clientY)) }}
                  onPointerCancel={(e) => { if (e.pointerType !== 'mouse') endTouchDrag(null) }}
                >⠿</span>
              )}
              <span className="seat-no">{p.seat}</span>
              <span className="avatar">{p.avatar}</span>
              <div className="grow">
                <div className="name-line">
                  <span>{p.nickname}</span>
                  {p.id === room.host_id && <span className="host-tag">👑 房主</span>}
                  {p.id === me.id && <span className="me-tag">我</span>}
                </div>
                <div className="small muted">{p.online ? '🟢 在线' : '⚪ 已离线（座位保留）'}</div>
              </div>
              {isHost && (
                <div className="row gap-xs seat-ops">
                  <button type="button" className="mini-btn" aria-label={`左移 ${p.nickname}`} onClick={() => moveSeat(i, -1)} disabled={i === 0}>←</button>
                  <button type="button" className="mini-btn" aria-label={`右移 ${p.nickname}`} onClick={() => moveSeat(i, 1)} disabled={i === room.players.length - 1}>→</button>
                  {p.id !== me.id && kickId !== p.id && (
                    <button type="button" className="mini-btn danger-text" data-testid={`kick-${p.id}`} onClick={() => setKickId(p.id)}>移除</button>
                  )}
                </div>
              )}
              {isHost && p.id !== me.id && kickId === p.id && (
                <div className="kick-confirm-row">
                  <span className="tiny muted">确认将 {p.nickname} 移出房间？</span>
                  <button type="button" className="danger small-btn" data-testid={`kick-confirm-${p.id}`} onClick={() => { send({ type: 'kick_player', target_id: p.id }); setKickId(null) }}>确认移除</button>
                  <button type="button" className="mini-btn" data-testid={`kick-cancel-${p.id}`} onClick={() => setKickId(null)}>取消</button>
                </div>
              )}
            </li>
          ))}
        </ul>
        <p className="muted small">共 {room.players.length} 人 · 需要 5–10 人开局 {isHost ? '（房主可拖动或用箭头排座）' : ''}</p>
      </section>

      <section className="card">
        <h2>可选角色与规则</h2>
        <SettingToggle
          label="莫德雷德"
          desc="梅林看不到他。5–6 人局替换莫甘娜，7 人以上替换普通爪牙。"
          checked={s.mordred}
          disabled={!isHost}
          onToggle={() => toggleSetting('mordred')}
        />
        <SettingToggle
          label="奥伯伦"
          desc="互不知道同伙的独立坏人；梅林能看到他（替换普通爪牙，需 7 人以上）。"
          checked={s.oberon}
          disabled={!isHost || (room.players.length < 7 && !s.oberon)}
          onToggle={() => toggleSetting('oberon')}
          disabledNote={room.players.length < 7 ? (s.oberon ? '人数不足 7 人，请关闭后开局' : '需 7 人以上有空位') : ''}
        />
        <SettingToggle
          label="湖中仙女"
          desc="第 2、3、4 轮任务后查验一人阵营并传递仙女，用过不能再被查。"
          checked={s.lady}
          disabled={!isHost}
          onToggle={() => toggleSetting('lady')}
        />

        {isHost && (
          <div className="mt password-box">
            <label className="field-label">房间密码（{room.has_password ? '当前已设置' : '当前无密码'}）</label>
            <div className="row gap">
              <input aria-label="修改房间密码" value={pwEdit} onChange={(e) => setPwEdit(e.target.value)} placeholder="输入新密码，留空并保存则取消密码" />
              <button type="button" className="secondary" onClick={() => { send({ type: 'update_settings', password: pwEdit }); setPwEdit('') }}>保存密码</button>
            </div>
          </div>
        )}
      </section>

      {offlineNames.length > 0 && (
        <div className="alert warn" data-testid="offline-start-warning">
          {isHost
            ? `⚠️ 玩家 ${offlineNames.join('、')} 当前离线。房主可等待其重连，或用「移除」将其移出房间后再开始游戏。`
            : `⚠️ 玩家 ${offlineNames.join('、')} 当前离线，需等待其上线后才能开始游戏。`}
        </div>
      )}

      <div className="action-row">
        {isHost ? (
          <button type="button" className="primary big grow" data-testid="start-game-btn" disabled={offlineNames.length > 0} onClick={() => send({ type: 'start_game' })}>
            ⚔️ 开始游戏（{room.players.length} 人）
          </button>
        ) : (
          <div className="waiting-banner grow">等待房主开始游戏…</div>
        )}
        <button type="button" className="danger-outline" onClick={() => send({ type: 'leave_room' })}>离开房间</button>
      </div>
    </div>
  )
}

function SettingToggle({ label, desc, checked, disabled, onToggle, disabledNote }: {
  label: string
  desc: string
  checked: boolean
  disabled: boolean
  onToggle: () => void
  disabledNote?: string
}) {
  return (
    <div className={`setting-row ${disabled ? 'disabled' : ''}`}>
      <div className="grow">
        <div className="setting-title">{label}{disabledNote && <span className="muted small">（{disabledNote}）</span>}</div>
        <div className="muted small">{desc}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        className={`switch ${checked ? 'on' : ''}`}
        onClick={onToggle}
      >
        <span className="knob" />
      </button>
    </div>
  )
}

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Me, Snapshot } from './types'
import GameView from './GameView'
import { AVATARS, BEAST_NAMES, Beast, Crest, RoundTable } from './Heraldry'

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
  const [notice, setNotice] = useState('')
  const [authRetrying, setAuthRetrying] = useState(false)

  const wsRef = useRef<WebSocket | null>(null)
  const reconnectRef = useRef<number | null>(null)
  const ackTimerRef = useRef<number | null>(null)
  const probeTimerRef = useRef<number | null>(null)
  const connectTimerRef = useRef<number | null>(null)
  const errorTimerRef = useRef<number | null>(null)
  const roomCodeRef = useRef('')
  const leavingRef = useRef(false)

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
          // 房间突然没了又不是自己点的离开：告诉玩家，而不是默默跳回首页
          const code = data.room?.code ?? ''
          if (!code && roomCodeRef.current && !leavingRef.current) {
            setNotice(`你已不在房间 ${roomCodeRef.current}，可能被房主移出了。`)
          } else if (code) setNotice('')
          if (!code) leavingRef.current = false
          roomCodeRef.current = code
          if (data.me) setMe(data.me)
        } else if (msg.type === 'error') {
          leavingRef.current = false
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
    let timer = 0
    let stopped = false
    // 只有服务端明确说没有会话才显示进入页；断网或 5xx 一直重试，避免老玩家被当成新人改了昵称
    async function restore() {
      try {
        const r = await fetch('/api/me', { credentials: 'same-origin' })
        if (stopped) return
        if (r.ok) setMe((await r.json()).user)
        else if (r.status !== 401) throw new Error(String(r.status))
        setAuthChecked(true)
      } catch {
        if (stopped) return
        setAuthRetrying(true)
        timer = window.setTimeout(restore, 2000)
      }
    }
    void restore()
    return () => { stopped = true; window.clearTimeout(timer) }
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
    if ((obj as { type?: string })?.type === 'leave_room') leavingRef.current = true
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
    return <div className="loading-page" role="status">{authRetrying ? '正在恢复连接' : '正在进入阿瓦隆'}</div>
  }

  if (!me) {
    return (
      <div className="page">
        <header className="banner enter-banner">
          <h1>阿瓦隆</h1>
          <Crest seat={0} avatar={avInput} />
          <p>发身份、投票、记任务交给手机，说谎和识破都在桌上。</p>
        </header>
        <main className="sheet">
          {error && <div className="notice error" data-testid="error-banner" role="alert" onClick={() => setError(null)}>{error}</div>}
          <ProfileFields nick={nickInput} avatar={avInput} label="昵称" onNick={setNickInput} onAvatar={setAvInput} />
          <button
            type="button"
            className="btn primary"
            disabled={busy || !nickInput.trim()}
            onClick={() => enterSession(nickInput.trim(), avInput)}
          >进入阿瓦隆</button>
        </main>
      </div>
    )
  }

  const room = snap?.room ?? null
  const game = snap?.game ?? null

  return (
    <div className={`page ${room ? 'board-page' : ''}`}>
      <div className="notices">
        {error && <div className="notice error" data-testid="error-banner" role="alert" onClick={() => setError(null)}>{error}</div>}
        {!connected && (
          <div className="notice" data-testid="offline-banner">连接断开，正在自动重连。你的座位和身份都还在。</div>
        )}
      </div>
      {!room ? (
        <Home
          me={me}
          notice={notice}
          onProfileSaved={(u) => setMe(u)}
          showError={showError}
          onRoomEntered={() => {
            // HTTP 进房后若 WS 已连，服务端会推送 state；这里也可主动 ping 触发同步
            connectWS()
          }}
        />
      ) : room.status === 'lobby' ? (
        <Lobby me={me} room={room} send={send} />
      ) : game ? (
        <GameView me={me} room={room} game={game} send={send} />
      ) : (
        <div className="loading-page">正在同步牌局</div>
      )}
    </div>
  )
}

function ProfileFields({ nick, avatar, label, onNick, onAvatar }: {
  nick: string
  avatar: string
  label: string
  onNick: (v: string) => void
  onAvatar: (v: string) => void
}) {
  return (
    <>
      <div className="field">
        <label htmlFor="nick">昵称</label>
        <div className="field-line">
          <input id="nick" aria-label={label} value={nick} maxLength={20} placeholder="朋友认得出的名字" onChange={(e) => onNick(e.target.value)} />
          <button type="button" className="btn-text" aria-label="随机昵称" onClick={() => onNick(randomNick())}>换一个</button>
        </div>
      </div>
      <div className="field">
        <span className="field-name">纹章</span>
        <div className="beasts" role="group" aria-label="选择头像">
          {AVATARS.map((a, i) => (
            <button
              type="button"
              key={a}
              className="beast"
              aria-label={`头像 ${BEAST_NAMES[i]}`}
              aria-pressed={avatar === a}
              onClick={() => onAvatar(a)}
            ><Beast avatar={a} /></button>
          ))}
        </div>
      </div>
    </>
  )
}

function Home({ me, notice, onProfileSaved, showError, onRoomEntered }: {
  me: Me
  notice: string
  onProfileSaved: (u: Me) => void
  showError: (m: string) => void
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
      document.getElementById('join-code')?.focus()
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
        const msg: string = d.error || '进房失败'
        if (msg === '房间密码错误') {
          setFormError(joinPw ? '房间密码错误，再问一下房主' : '这个房间要密码，问一下房主')
          document.getElementById('join-pw')?.focus()
        } else if (r.status === 404) {
          setFormError(`没找到房间 ${code}，核对一下房间号`)
          document.getElementById('join-code')?.focus()
        } else setFormError(msg)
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
    try {
      const r = await fetch('/api/me', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: nick.trim(), avatar }),
      })
      const d = await r.json()
      if (!r.ok) throw new Error(d.error || '保存失败')
      onProfileSaved(d.user)
      setEditingProfile(false)
    } catch (e) {
      showError(e instanceof Error ? e.message : '保存失败')
    }
  }

  return (
    <>
      <header className="banner home-banner">
        <Crest seat={0} avatar={editingProfile ? avatar : me.avatar} />
        <div className="home-who">
          <h1>{me.nickname}</h1>
          <button
            type="button"
            className="btn-text on-dark"
            onClick={() => {
              setNick(me.nickname)
              setAvatar(me.avatar)
              setEditingProfile(!editingProfile)
            }}
          >{editingProfile ? '取消修改' : '换昵称或纹章'}</button>
        </div>
      </header>

      <main className="sheet">
        {notice && <div className="notice" data-testid="room-left-notice" role="status">{notice}</div>}
        {editingProfile && (
          <section className="section">
            <ProfileFields nick={nick} avatar={avatar} label="修改昵称" onNick={setNick} onAvatar={setAvatar} />
            <button type="button" className="btn secondary" disabled={!nick.trim()} onClick={saveProfile}>保存</button>
          </section>
        )}

        {formError && <div className="notice error" data-testid="form-error" role="alert" onClick={() => setFormError('')}>{formError}</div>}

        <form className="section" onSubmit={(e) => { e.preventDefault(); void joinRoom() }}>
          <h2>加入朋友的房间</h2>
          <div className="join-fields">
            <div className="field">
              <label htmlFor="join-code">房间号</label>
              <input
                id="join-code"
                aria-label="房间号"
                className="code-input"
                inputMode="numeric"
                autoComplete="off"
                maxLength={4}
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value.replace(/\D/g, ''))}
                placeholder="4 位数字"
              />
            </div>
            <div className="field">
              <label htmlFor="join-pw">密码</label>
              <input id="join-pw" aria-label="进房密码" type="password" autoComplete="off" value={joinPw} onChange={(e) => setJoinPw(e.target.value)} placeholder="没有就不填" />
            </div>
          </div>
          <button type="submit" className="btn primary" disabled={busy} data-testid="join-room-btn">进入房间</button>
        </form>

        <form className="section" onSubmit={(e) => { e.preventDefault(); void createRoom() }}>
          <h2>自己开一桌</h2>
          <div className="field">
            <label htmlFor="create-pw">房间密码</label>
            <input id="create-pw" aria-label="建房密码" type="text" autoComplete="off" maxLength={32} value={createPw} onChange={(e) => setCreatePw(e.target.value)} placeholder="不设就留空" />
          </div>
          <button type="submit" className="btn secondary" disabled={busy} data-testid="create-room-btn">创建房间</button>
        </form>
        <p className="credit">纹章图案来自 <a href="https://game-icons.net" target="_blank" rel="noreferrer">game-icons.net</a>（Lorc、Delapouite、Caro Asercion，CC BY 3.0，有改色）</p>
      </main>
    </>
  )
}

function Lobby({ me, room, send }: {
  me: Me
  room: Snapshot['room'] & {}
  send: (o: unknown) => void
}) {
  const isHost = room.host_id === me.id
  const s = room.settings
  const [pwEdit, setPwEdit] = useState('')
  const [dragId, setDragId] = useState<string | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)
  const [touchDrag, setTouchDrag] = useState({ x0: 0, y0: 0, dx: 0, dy: 0 })
  const [pickedId, setPickedId] = useState<string | null>(null)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [copyState, setCopyState] = useState<'' | 'ok' | 'fail'>('')
  const [confirmKick, setConfirmKick] = useState(false)
  // 原生拖放只适合鼠标；触屏直接拖盾牌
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
    setTouchDrag({ x0: 0, y0: 0, dx: 0, dy: 0 })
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
    setDragId(null)
    setOverIdx(null)
    if (from < 0 || from === targetIdx) return
    order.splice(from, 1)
    order.splice(targetIdx, 0, dragId)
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

  const count = room.players.length
  const missing = Math.max(0, 5 - count)
  const picked = room.players.find((p) => p.id === pickedId) ?? null
  const pickedIndex = room.players.findIndex((p) => p.id === pickedId)
  const canStart = missing === 0 && offlineNames.length === 0 && !room.config_warning

  function pickSeat(id: string) {
    setPickedId(pickedId === id ? null : id)
    setConfirmKick(false)
  }

  return (
    <>
      <header className="banner lobby-banner">
        <div>
          <div className="banner-label">房间号{room.has_password && '，进房要密码'}</div>
          <div className="room-code" data-testid="room-code">{room.code}</div>
        </div>
        <button type="button" className="btn on-dark" onClick={copyLink}>复制邀请链接</button>
      </header>

      <main className="sheet board">
        <div className="board-table">
        {copyState && (
          <div className="field" data-testid="invite-link">
            <label htmlFor="invite">{copyState === 'ok' ? '链接已复制，发给朋友就能进' : '浏览器不让自动复制，请长按复制'}</label>
            <input id="invite" aria-label="邀请链接" readOnly value={inviteLink} onFocus={(e) => e.currentTarget.select()} />
          </div>
        )}

        <RoundTable
          seats={room.players}
          meId={me.id}
          slots={5}
          label="座位"
          className="seat-list"
          data-testid="seat-list"
          renderSeat={(p, i, style) => {
            const dragging = dragId === p.id && (touchDrag.dx !== 0 || touchDrag.dy !== 0)
            return (
              <button
                type="button"
                key={p.id}
                className={`seat ${p.online ? '' : 'offline'} ${pickedId === p.id ? 'picked' : ''} ${p.id === me.id ? 'me' : ''} ${dragId && dragId !== p.id && overIdx === i ? 'drop-here' : ''} ${dragging ? 'dragging' : ''}`}
                style={dragging ? { ...style, translate: `${touchDrag.dx}px ${touchDrag.dy}px` } : style}
                disabled={!isHost}
                aria-pressed={isHost ? pickedId === p.id : undefined}
                draggable={isHost && finePointer}
                data-seat-index={i}
                data-testid={`seat-item-${p.id}`}
                onClick={() => pickSeat(p.id)}
                onDragStart={() => setDragId(p.id)}
                onDragOver={(e) => { e.preventDefault(); setOverIdx(i) }}
                onDragEnd={() => { setDragId(null); setOverIdx(null) }}
                onDrop={() => dropOn(i)}
              >
                <span
                  className={isHost ? 'seat-grip' : undefined}
                  data-testid={isHost ? `seat-handle-${p.id}` : undefined}
                  onPointerDown={(e) => {
                    if (!isHost || e.pointerType === 'mouse') return
                    e.currentTarget.setPointerCapture(e.pointerId)
                    setDragId(p.id)
                    setTouchDrag({ x0: e.clientX, y0: e.clientY, dx: 0, dy: 0 })
                  }}
                  onPointerMove={(e) => {
                    if (e.pointerType === 'mouse' || dragId !== p.id) return
                    const dx = e.clientX - touchDrag.x0
                    const dy = e.clientY - touchDrag.y0
                    if (touchDrag.dx === 0 && touchDrag.dy === 0 && Math.hypot(dx, dy) < 8) return
                    setTouchDrag({ ...touchDrag, dx, dy })
                    setOverIdx(seatIndexAt(e.clientX, e.clientY))
                  }}
                  onPointerUp={(e) => {
                    if (e.pointerType === 'mouse' || dragId !== p.id) return
                    endTouchDrag(touchDrag.dx !== 0 || touchDrag.dy !== 0 ? seatIndexAt(e.clientX, e.clientY) : null)
                  }}
                  onPointerCancel={(e) => { if (e.pointerType !== 'mouse') endTouchDrag(null) }}
                >
                  <Crest seat={p.seat} avatar={p.avatar} />
                </span>
                <span className="seat-no">{p.seat}</span>
                <span className="seat-name">{p.nickname}</span>
                {(!p.online || p.id === room.host_id) && <span className="seat-sub">{!p.online ? '已离线' : '房主'}</span>}
              </button>
            )
          }}
        >
          <strong className="centre-title">{missing > 0 ? `还差 ${missing} 人` : offlineNames.length > 0 ? `${offlineNames.length} 人离线` : `${count} 人到齐`}</strong>
          <span>{missing > 0 ? '5 到 10 人可以开局' : isHost ? '点或拖动盾牌，排成现场的坐法' : '座位顺序就是轮流当队长的顺序'}</span>
        </RoundTable>

        {isHost && picked && (
          <div className="seat-tools" data-testid="seat-tools">
            <strong>{picked.seat} 号 {picked.nickname}</strong>
            {confirmKick ? (
              <div className="tool-row">
                <button type="button" className="btn danger small" data-testid={`kick-confirm-${picked.id}`} onClick={() => { send({ type: 'kick_player', target_id: picked.id }); setConfirmKick(false); setPickedId(null) }}>确认移出</button>
                <button type="button" className="btn small" data-testid={`kick-cancel-${picked.id}`} onClick={() => setConfirmKick(false)}>取消</button>
              </div>
            ) : (
              <div className="tool-row">
                <button type="button" className="btn small" aria-label={`左移 ${picked.nickname}`} onClick={() => moveSeat(pickedIndex, -1)} disabled={pickedIndex === 0}>往前一位</button>
                <button type="button" className="btn small" aria-label={`右移 ${picked.nickname}`} onClick={() => moveSeat(pickedIndex, 1)} disabled={pickedIndex === count - 1}>往后一位</button>
                {picked.id !== me.id && (
                  <button type="button" className="btn small danger-text" data-testid={`kick-${picked.id}`} onClick={() => setConfirmKick(true)}>移出房间</button>
                )}
              </div>
            )}
          </div>
        )}

        {offlineNames.length > 0 && (
          <div className="notice" data-testid="offline-start-warning">
            {offlineNames.join('、')} 离线了，{isHost ? '等人回来，或点盾牌移出房间，才能开局。' : '等人回来才能开局。'}
          </div>
        )}

        </div>
        <div className="board-side">
        <section className="section">
          <h2>可选角色</h2>
          <SettingToggle
            label="莫德雷德"
            desc="坏人，梅林看不到他。5–6 人局替换莫甘娜，7 人起替换爪牙。"
            checked={s.mordred}
            readOnly={!isHost}
            disabled={!isHost}
            onToggle={() => toggleSetting('mordred')}
          />
          <SettingToggle
            label="奥伯伦"
            desc={count < 7 ? (s.oberon ? '要 7 人以上才能用，请先关掉。' : '坏人，和同伙互不相识。7 人以上才能用。') : '坏人，和同伙互不相识，但梅林看得到他。替换爪牙。'}
            checked={s.oberon}
            readOnly={!isHost}
            disabled={!isHost || (count < 7 && !s.oberon)}
            onToggle={() => toggleSetting('oberon')}
          />
          <SettingToggle
            label="湖中仙女"
            desc="第 2、3、4 轮任务后，持有人查一人的阵营，再把仙女交给对方。"
            checked={s.lady}
            readOnly={!isHost}
            disabled={!isHost}
            onToggle={() => toggleSetting('lady')}
          />
          {s.lady && count >= 5 && count < 7 && (
            <p className="hint" data-testid="lady-warning">湖中仙女更适合 7 人以上，{count} 人也能开。</p>
          )}
          {room.config_warning && missing === 0 && (
            <div className="notice" data-testid="config-warning">{room.config_warning}</div>
          )}
        </section>

        {isHost && (
          <section className="section">
            <div className="field">
              <label htmlFor="room-pw">房间密码（{room.has_password ? '已设置' : '没有设'}）</label>
              <div className="field-line">
                <input id="room-pw" aria-label="修改房间密码" autoComplete="off" maxLength={32} value={pwEdit} onChange={(e) => setPwEdit(e.target.value)} placeholder={room.has_password ? '留空保存就取消密码' : '输入新密码'} />
                <button type="button" className="btn-text" disabled={!pwEdit && !room.has_password} onClick={() => { send({ type: 'update_settings', password: pwEdit }); setPwEdit('') }}>{!pwEdit && room.has_password ? '取消密码' : '保存'}</button>
              </div>
            </div>
          </section>
        )}
        </div>
      </main>

      <footer className="dock">
        {confirmLeave ? (
          <div className="dock-row">
            <button type="button" className="btn danger" data-testid="leave-confirm-btn" disabled={leaving} onClick={() => { setLeaving(true); window.setTimeout(() => setLeaving(false), 1500); send({ type: 'leave_room' }) }}>确认离开</button>
            <button type="button" className="btn" onClick={() => setConfirmLeave(false)}>留下</button>
          </div>
        ) : (
          <div className="dock-row">
            <button type="button" className="btn quiet" onClick={() => setConfirmLeave(true)}>离开房间</button>
            {isHost ? (
              <button type="button" className="btn primary grow" data-testid="start-game-btn" disabled={!canStart} onClick={() => send({ type: 'start_game' })}>开始游戏</button>
            ) : (
              <p className="dock-wait grow">等房主开始游戏</p>
            )}
          </div>
        )}
      </footer>
    </>
  )
}

function SettingToggle({ label, desc, checked, disabled, readOnly, onToggle }: {
  label: string
  desc: string
  checked: boolean
  disabled: boolean
  readOnly: boolean
  onToggle: () => void
}) {
  return (
    <div className={`setting ${disabled ? 'locked' : ''}`}>
      <div className="grow">
        <strong>{label}</strong>
        <p>{desc}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        className={readOnly ? 'switch-text' : 'switch'}
        onClick={onToggle}
      >{readOnly && (checked ? '已启用' : '未启用')}</button>
    </div>
  )
}

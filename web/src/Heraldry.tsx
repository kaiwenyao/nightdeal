import type { ReactNode } from 'react'

// 盾形轮廓：座位盾、任务盾、首页纹章共用
const OUTLINE = 'M3 3H61V39C61 56 48 67 32 73C16 67 3 56 3 39Z'

// 下标 0 是还没入座时的素盾，1–10 是座位盾：底色、副色、分割方式。
// 避开蓝、红、金：蓝红只表示阵营与任务成败，金色只表示主操作与选中
const FIELDS: [string, string, string][] = [
  ['#f5f8f7', '#dfe7e4', 'M32 0H64V80H32Z'],
  ['#4f7d57', '#355c40', 'M32 0H64V80H32Z'],
  ['#9a6b52', '#7a4f3b', 'M0 0L64 80H0Z'],
  ['#7d5a8d', '#5c3f6c', 'M0 60L32 30L64 60V80H0Z'],
  ['#3f8683', '#2a6361', 'M32 0H64V36H32ZM0 36H32V80H0Z'],
  ['#857a73', '#655b55', 'M0 0H64V22H0Z'],
  ['#6f828c', '#50636d', 'M22 0H42V80H22Z'],
  ['#7f8739', '#5f6626', 'M0 0H18L64 58V80H46L0 22Z'],
  ['#a67c3d', '#7f5c2a', 'M0 26H64V48H0Z'],
  ['#4a5f66', '#2f444b', 'M0 0H64L32 62Z'],
  ['#b07d86', '#8c5c66', 'M0 0H14L32 24L50 0H64V12L44 38L64 64V80H50L32 52L14 80H0V64L20 38L0 12Z'],
]

export const AVATARS = ['🦉', '🦊', '🦁', '🐺', '🦅', '🐉', '🦄', '🐯', '🐸', '🐼', '🦌', '🐱', '🐨', '🦜', '🐢', '🐙']
export const BEAST_NAMES = ['猫头鹰', '狐狸', '狮子', '狼', '鹰', '龙', '独角兽', '虎', '蛙', '熊猫', '鹿', '猫', '考拉', '鹦鹉', '海龟', '章鱼']
const BEASTS = import.meta.glob<string>('./assets/beasts/*.svg', { eager: true, query: '?url', import: 'default' })

/** 头像在协议里仍是 emoji，这里画成同一套单色兽形；不认识的头像照原样显示。 */
export function Beast({ avatar }: { avatar: string }) {
  const url = BEASTS[`./assets/beasts/${AVATARS.indexOf(avatar) + 1}.svg`]
  if (!url) return <span className="beast-text">{avatar}</span>
  return <span className="beast-shape" style={{ maskImage: `url("${url}")`, WebkitMaskImage: `url("${url}")` }} />
}

/** 玩家纹章：座位决定盾面，头像是盾上的兽；seat 为 0 是素盾。 */
export function Crest({ seat, avatar }: { seat: number; avatar: string }) {
  const i = seat > 0 ? ((seat - 1) % 10) + 1 : 0
  const [base, second, division] = FIELDS[i]
  return (
    <span className={`crest ${i === 0 ? 'plain' : ''}`}>
      <svg viewBox="0 0 64 76" aria-hidden="true">
        <clipPath id={`crest-${i}`}><path d={OUTLINE} /></clipPath>
        <g clipPath={`url(#crest-${i})`}>
          <path fill={base} d="M0 0H64V80H0Z" />
          <path fill={second} d={division} />
        </g>
        <path className="crest-line" d={OUTLINE} />
      </svg>
      <span className="crest-beast" aria-hidden="true"><Beast avatar={avatar} /></span>
    </span>
  )
}

export function BlankShield({ className = '', children }: { className?: string; children?: ReactNode }) {
  return (
    <span className={`crest blank ${className}`}>
      <svg viewBox="0 0 64 76" aria-hidden="true"><path className="crest-line" d={OUTLINE} /></svg>
      {children}
    </span>
  )
}

export function Crown() {
  return (
    <svg className="mark-crown" viewBox="0 0 32 20" aria-hidden="true">
      <path d="M3 17L2 5L9.500 10L16 2L22.500 10L30 5L29 17Z" />
    </svg>
  )
}

export interface TableSeat {
  id: string
  seat: number
  nickname: string
  avatar: string
}

/** 座位在桌边的位置：自己永远坐在正下方，其余人按顺时针排开。 */
export function seatPosition(index: number, meIndex: number, total: number) {
  const ry = total > 7 ? 39.5 : 38
  const angle = Math.PI / 2 + ((index - meIndex) * 2 * Math.PI) / total
  return { left: `${50 + 40 * Math.cos(angle)}%`, top: `${(total > 7 ? 46.5 : 47.5) + ry * Math.sin(angle)}%` }
}

/** 圆桌：大厅排座、组队、投票、查验、刺杀与结算共用同一张桌。 */
export function RoundTable<T extends TableSeat>({ seats, meId, slots, label, className = '', children, renderSeat, ...rest }: {
  seats: T[]
  meId: string
  slots?: number
  label: string
  className?: string
  children: ReactNode
  renderSeat: (seat: T, index: number, style: { left: string; top: string }) => ReactNode
  'data-testid'?: string
}) {
  const total = Math.max(seats.length, slots ?? 0)
  const meIndex = Math.max(0, seats.findIndex((s) => s.id === meId))
  return (
    <div className={`round-table ${total > 7 ? 'crowded' : ''} ${className}`} role="group" aria-label={label} {...rest}>
      <div className="table-top" />
      <div className="table-centre">{children}</div>
      {seats.map((s, i) => renderSeat(s, i, seatPosition(i, meIndex, total)))}
      {Array.from({ length: total - seats.length }, (_, k) => (
        <span key={`empty-${k}`} className="seat empty" style={seatPosition(seats.length + k, meIndex, total)}>
          <BlankShield />
          <span className="seat-name">空位</span>
        </span>
      ))}
    </div>
  )
}

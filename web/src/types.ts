export interface Me {
  id: string
  nickname: string
  avatar: string
}

export interface RoomPlayer {
  id: string
  nickname: string
  avatar: string
  seat: number
  online: boolean
}

export interface RoomSettings {
  mordred: boolean
  oberon: boolean
  lady: boolean
}

export interface RoomState {
  code: string
  status: 'lobby' | 'playing'
  host_id: string
  has_password: boolean
  settings: RoomSettings
  players: RoomPlayer[]
  config_warning: string
}

export interface GamePlayer {
  id: string
  nickname: string
  avatar: string
  seat: number
  online: boolean
  role_confirmed?: boolean
  voted?: boolean
  quest_played?: boolean
}

export interface ActiveProposal {
  round: number
  attempt: number
  leader_id: string
  member_ids: string[]
  pending_ids: string[]
  voted_count: number
}

export interface ProposalHistory {
  round: number
  attempt: number
  leader_id: string
  member_ids: string[]
  result: string
  approves: number
  votes: Record<string, boolean>
}

export interface VisionItem {
  id: string
  seat: number
  nickname: string
  avatar: string
  tag: string
}

export interface MyRole {
  role: string
  name: string
  team: 'good' | 'evil'
  team_name: string
  description: string
  vision: VisionItem[]
}

export interface QuestRecord {
  round: number
  team_ids: string[]
  fail_count: number
  success: boolean
}

export interface BoardRound {
  round: number
  team_size: number
  double_fail: boolean
  status: 'pending' | 'success' | 'fail' | 'current'
  fail_count: number | null
}

export interface LadyCheckView {
  round: number
  target_id: string
  target_name: string
  faction: string
  faction_label: string
}

export interface LadyInfo {
  enabled: boolean
  holder_id: string
  inspectable_ids: string[]
  my_checks: LadyCheckView[]
}

export interface RevealedRole {
  id: string
  nickname: string
  avatar: string
  seat: number
  role: string
  role_name: string
  team: 'good' | 'evil'
}

export interface GameState {
  id: string
  phase: string
  round: number
  leader_id: string
  leader_seat: number
  reject_count: number
  team_size: number
  required_fails: number
  players: GamePlayer[]
  proposal: ActiveProposal | null
  proposals_history: ProposalHistory[] | null
  quests: QuestRecord[] | null
  quest_board: BoardRound[]
  winner: string
  win_reason: string
  can_confirm_role: boolean
  role_confirmed: boolean
  role_confirmed_cnt: number
  can_propose: boolean
  can_vote: boolean
  can_play_quest: boolean
  can_inspect: boolean
  can_assassinate: boolean
  my_vote_submitted?: boolean
  my_quest_submitted?: boolean
  in_quest_team?: boolean
  my_role: MyRole
  lady?: LadyInfo | null
  all_roles?: RevealedRole[]
  assassin_target_id?: string
}

export interface Snapshot {
  me: Me | null
  room: RoomState | null
  game: GameState | null
}

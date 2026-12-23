package rules

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"sort"
)

type Role string

const (
	RoleMerlin   Role = "merlin"
	RolePercival Role = "percival"
	RoleLoyal    Role = "loyal"
	RoleAssassin Role = "assassin"
	RoleMorgana  Role = "morgana"
	RoleMinion   Role = "minion"
	RoleMordred  Role = "mordred"
	RoleOberon   Role = "oberon"
)

const (
	PhaseRoleReveal  = "role_reveal"
	PhasePropose     = "propose"
	PhaseVote        = "vote"
	PhaseQuest       = "quest"
	PhaseLady        = "lady"
	PhaseAssassinate = "assassinate"
	PhaseGameOver    = "game_over"
)

const (
	ActionConfirmRole     = "confirm_role"
	ActionProposeTeam     = "propose_team"
	ActionVoteTeam        = "vote_team"
	ActionPlayQuestCard   = "play_quest_card"
	ActionInspectPlayer   = "inspect_player"
	ActionAssassinate     = "assassinate"
)

type Settings struct {
	Mordred bool `json:"mordred"`
	Oberon  bool `json:"oberon"`
	Lady    bool `json:"lady"`
}

type Player struct {
	ID       string `json:"id"`
	Nickname string `json:"nickname"`
	Avatar   string `json:"avatar"`
	Seat     int    `json:"seat"`
	Role     Role   `json:"role"`
}

type Proposal struct {
	ID        string          `json:"id"`
	Round     int             `json:"round"`
	Attempt   int             `json:"attempt"`
	LeaderID  string          `json:"leader_id"`
	MemberIDs []string        `json:"member_ids"`
	Votes     map[string]bool `json:"votes"`
	Result    string          `json:"result"` // "", "approved", "rejected"
}

type QuestRecord struct {
	Round     int      `json:"round"`
	TeamIDs   []string `json:"team_ids"`
	FailCount int      `json:"fail_count"`
	Success   bool     `json:"success"`
}

type LadyCheck struct {
	Round    int    `json:"round"`
	HolderID string `json:"holder_id"`
	TargetID string `json:"target_id"`
	Faction  string `json:"faction"` // "good" or "evil"
}

type Game struct {
	ID                string                       `json:"id"`
	Phase             string                       `json:"phase"`
	Round             int                          `json:"round"`
	LeaderSeat        int                          `json:"leader_seat"`
	RejectCount       int                          `json:"reject_count"`
	Settings          Settings                     `json:"settings"`
	Players           []Player                     `json:"players"`
	LadyHolderID      string                       `json:"lady_holder_id"`
	LadyUsedIDs       []string                     `json:"lady_used_ids"`
	RoleConfirmedIDs  []string                     `json:"role_confirmed_ids"`
	Proposals         []Proposal                   `json:"proposals"`
	Quests            []QuestRecord                `json:"quests"`
	QuestCards        map[int]map[string]bool      `json:"quest_cards"`
	LadyChecks        []LadyCheck                  `json:"lady_checks"`
	AssassinTargetID  string                       `json:"assassin_target_id"`
	Winner            string                       `json:"winner"`
	WinReason         string                       `json:"win_reason"`
}

type Action struct {
	Type      string   `json:"type"`
	TargetID  string   `json:"target_id,omitempty"`
	MemberIDs []string `json:"member_ids,omitempty"`
	Approve   bool     `json:"approve"`
	Success   bool     `json:"success"`
}

var (
	teamSizes = map[int][5]int{
		5:  {2, 3, 2, 3, 3},
		6:  {2, 3, 4, 3, 4},
		7:  {2, 3, 3, 4, 4},
		8:  {3, 4, 4, 5, 5},
		9:  {3, 4, 4, 5, 5},
		10: {3, 4, 4, 5, 5},
	}
)

func TeamSizes(count int) [5]int {
	return teamSizes[count]
}

func TeamSize(count, round int) int {
	if round < 1 || round > 5 {
		return 0
	}
	return teamSizes[count][round-1]
}

func GoodCount(count int) int { return count - EvilCount(count) }

func EvilCount(count int) int {
	switch count {
	case 5, 6:
		return 2
	case 7, 8, 9:
		return 3
	case 10:
		return 4
	}
	return 0
}

// DoubleFailRound 返回该轮是否需要 2 张失败票才算失败（7 人及以上第 4 轮）。
func DoubleFailRound(count, round int) bool { return count >= 7 && round == 4 }

func RequiredFails(count, round int) int {
	if DoubleFailRound(count, round) {
		return 2
	}
	return 1
}

func IsGood(r Role) bool {
	return r == RoleMerlin || r == RolePercival || r == RoleLoyal
}

func RoleName(r Role) string {
	switch r {
	case RoleMerlin:
		return "梅林"
	case RolePercival:
		return "派西维尔"
	case RoleLoyal:
		return "忠臣"
	case RoleAssassin:
		return "刺客"
	case RoleMorgana:
		return "莫甘娜"
	case RoleMinion:
		return "爪牙"
	case RoleMordred:
		return "莫德雷德"
	case RoleOberon:
		return "奥伯伦"
	}
	return string(r)
}

func hasRole(players []Player, r Role) bool {
	for _, p := range players {
		if p.Role == r {
			return true
		}
	}
	return false
}

// RoleDescription 返回角色说明；派西维尔的说明取决于本局有没有莫甘娜。
func RoleDescription(r Role, players []Player) string {
	switch r {
	case RoleMerlin:
		return "你知道除莫德雷德外所有坏人的身份，但要隐藏自己，避免被刺客认出。"
	case RolePercival:
		if !hasRole(players, RoleMorgana) {
			return "本局没有莫甘娜，你看到的那个人就是梅林。"
		}
		return "你能看到梅林和莫甘娜两个人，但分不清谁是谁。"
	case RoleLoyal:
		return "亚瑟的忠臣，没有额外视野，用智慧找出坏人。"
	case RoleAssassin:
		return "如果好人完成 3 次任务，你将负责刺杀梅林。"
	case RoleMorgana:
		return "你冒充梅林迷惑派西维尔，与坏人同伴一起破坏任务。"
	case RoleMinion:
		return "莫德雷德的爪牙，与坏人同伴合作，让任务失败。"
	case RoleMordred:
		return "你混入邪恶阵营，但梅林看不到你。"
	case RoleOberon:
		return "你属于邪恶阵营，但看不到其他坏人，其他坏人也看不到你；梅林能看到你。"
	}
	return ""
}

// ValidateSettings 校验人数与可选角色组合是否合法，返回中文原因供开局提示。
func ValidateSettings(count int, s Settings) error {
	if count < 5 || count > 10 {
		return fmt.Errorf("需要 5 到 10 名玩家，当前 %d 人", count)
	}
	if count <= 6 {
		if s.Oberon {
			return errors.New("5 到 6 人局不能使用奥伯伦（没有普通爪牙空位）")
		}
		return nil // 莫德雷德允许替换莫甘娜
	}
	optional := 0
	if s.Mordred {
		optional++
	}
	if s.Oberon {
		optional++
	}
	minionSlots := EvilCount(count) - 2
	if optional > minionSlots {
		return fmt.Errorf("当前 %d 人局只有 %d 个普通爪牙空位，不能同时勾选过多可选坏人", count, minionSlots)
	}
	return nil
}

// ComposeRoles 按默认表与替换规则生成角色牌堆（未洗牌）。
func ComposeRoles(count int, s Settings) ([]Role, error) {
	if err := ValidateSettings(count, s); err != nil {
		return nil, err
	}
	gc, ec := GoodCount(count), EvilCount(count)
	roles := []Role{RoleMerlin, RolePercival}
	for i := 0; i < gc-2; i++ {
		roles = append(roles, RoleLoyal)
	}
	evil := []Role{RoleAssassin, RoleMorgana}
	minions := ec - 2
	if minions == 0 {
		if s.Mordred {
			// 5-6 人：莫德雷德替换莫甘娜
			roles = append(roles, RoleAssassin, RoleMordred)
			return roles, nil
		}
	} else {
		for i := 0; i < minions; i++ {
			evil = append(evil, RoleMinion)
		}
		// 依次用莫德雷德、奥伯伦替换普通爪牙
		replaceIdx := len(evil) - 1
		if s.Mordred {
			evil[replaceIdx] = RoleMordred
			replaceIdx--
		}
		if s.Oberon {
			evil[replaceIdx] = RoleOberon
		}
	}
	roles = append(roles, evil...)
	return roles, nil
}

// NewGame 创建一局新游戏并洗牌发身份。players 需包含座位号，长度即人数。
func NewGame(id string, settings Settings, inputPlayers []Player, rng *rand.Rand) (*Game, error) {
	n := len(inputPlayers)
	roles, err := ComposeRoles(n, settings)
	if err != nil {
		return nil, err
	}
	players := append([]Player(nil), inputPlayers...)
	// 校验座位唯一且连续 1..n
	seats := map[int]bool{}
	for _, p := range players {
		if p.Seat < 1 || p.Seat > n || seats[p.Seat] {
			return nil, errors.New("座位号必须是从 1 开始的连续座位")
		}
		seats[p.Seat] = true
	}
	if rng == nil {
		rng = rand.New(rand.NewSource(1))
	}
	rng.Shuffle(len(roles), func(i, j int) { roles[i], roles[j] = roles[j], roles[i] })
	// 洗牌座位分配角色，保证同一组玩家多次开局位置也不同
	order := make([]int, n)
	for i := range order {
		order[i] = i
	}
	rng.Shuffle(n, func(i, j int) { order[i], order[j] = order[j], order[i] })
	for i := range players {
		players[i].Role = roles[order[i]]
	}
	sort.Slice(players, func(i, j int) bool { return players[i].Seat < players[j].Seat })

	leaderSeat := players[rng.Intn(n)].Seat
	g := &Game{
		ID:          id,
		Phase:       PhaseRoleReveal,
		Round:       1,
		LeaderSeat:  leaderSeat,
		RejectCount: 0,
		Settings:    settings,
		Players:     players,
		QuestCards:  map[int]map[string]bool{},
	}
	if settings.Lady {
		// 座位升序视为顺时针；队长右手边为顺时针序列中的前一位
		idx := seatIndex(g, leaderSeat)
		g.LadyHolderID = players[(idx-1+n)%n].ID
	}
	return g, nil
}

func (g *Game) Clone() *Game {
	b, _ := json.Marshal(g)
	var c Game
	_ = json.Unmarshal(b, &c)
	if c.QuestCards == nil {
		c.QuestCards = map[int]map[string]bool{}
	}
	return &c
}

func (g *Game) PlayerByID(id string) *Player {
	for i := range g.Players {
		if g.Players[i].ID == id {
			return &g.Players[i]
		}
	}
	return nil
}

func seatIndex(g *Game, seat int) int {
	for i := range g.Players {
		if g.Players[i].Seat == seat {
			return i
		}
	}
	return 0
}

func nextSeat(g *Game, seat int) int {
	n := len(g.Players)
	idx := seatIndex(g, seat)
	return g.Players[(idx+1)%n].Seat
}

func (g *Game) LeaderID() string {
	for _, p := range g.Players {
		if p.Seat == g.LeaderSeat {
			return p.ID
		}
	}
	return ""
}

func contains(ids []string, id string) bool {
	for _, v := range ids {
		if v == id {
			return true
		}
	}
	return false
}

func (g *Game) endGame(winner, reason string) {
	g.Phase = PhaseGameOver
	g.Winner = winner
	g.WinReason = reason
}

func (g *Game) advanceRound() {
	g.Round++
	g.RejectCount = 0
	g.LeaderSeat = nextSeat(g, g.LeaderSeat)
	g.Phase = PhasePropose
}

// Apply 在副本上应用一次操作；非法操作返回错误且不修改原状态。
func (g *Game) Apply(actorID string, act Action) (*Game, error) {
	c := g.Clone()
	actor := c.PlayerByID(actorID)
	if actor == nil {
		return nil, errors.New("你不在这局游戏中")
	}

	switch act.Type {
	case ActionConfirmRole:
		if c.Phase != PhaseRoleReveal {
			return nil, errors.New("当前阶段不能确认身份")
		}
		if !contains(c.RoleConfirmedIDs, actorID) {
			c.RoleConfirmedIDs = append(c.RoleConfirmedIDs, actorID)
		}
		if len(c.RoleConfirmedIDs) == len(c.Players) {
			c.Phase = PhasePropose
		}
		return c, nil

	case ActionProposeTeam:
		if c.Phase != PhasePropose {
			return nil, errors.New("当前不在组队阶段")
		}
		if c.LeaderID() != actorID {
			return nil, errors.New("只有本轮队长可以提出队伍")
		}
		want := TeamSize(len(c.Players), c.Round)
		if len(act.MemberIDs) != want {
			return nil, fmt.Errorf("本轮需要选择 %d 名成员，你选了 %d 名", want, len(act.MemberIDs))
		}
		seen := map[string]bool{}
		for _, id := range act.MemberIDs {
			if c.PlayerByID(id) == nil {
				return nil, errors.New("队伍中存在不在这局游戏的玩家")
			}
			if seen[id] {
				return nil, errors.New("队伍成员不能重复")
			}
			seen[id] = true
		}
		attempt := 1
		for _, p := range c.Proposals {
			if p.Round == c.Round {
				attempt++
			}
		}
		c.Proposals = append(c.Proposals, Proposal{
			ID:        fmt.Sprintf("%s-r%d-a%d", c.ID, c.Round, attempt),
			Round:     c.Round,
			Attempt:   attempt,
			LeaderID:  actorID,
			MemberIDs: append([]string(nil), act.MemberIDs...),
			Votes:     map[string]bool{},
			Result:    "",
		})
		c.Phase = PhaseVote
		return c, nil

	case ActionVoteTeam:
		if c.Phase != PhaseVote || len(c.Proposals) == 0 {
			return nil, errors.New("当前不在投票阶段")
		}
		prop := &c.Proposals[len(c.Proposals)-1]
		if _, ok := prop.Votes[actorID]; ok {
			return nil, errors.New("你已经投过票了")
		}
		prop.Votes[actorID] = act.Approve
		if len(prop.Votes) == len(c.Players) {
			approvals := 0
			for _, v := range prop.Votes {
				if v {
					approvals++
				}
			}
			if approvals*2 > len(c.Players) {
				prop.Result = "approved"
				c.Phase = PhaseQuest
			} else {
				// 平票或反对过半均算否决
				prop.Result = "rejected"
				c.RejectCount++
				if c.RejectCount >= 5 {
					c.endGame("evil", "同一轮连续 5 次组队提案被否决")
				} else {
					c.LeaderSeat = nextSeat(c, c.LeaderSeat)
					c.Phase = PhasePropose
				}
			}
		}
		return c, nil

	case ActionPlayQuestCard:
		if c.Phase != PhaseQuest || len(c.Proposals) == 0 {
			return nil, errors.New("当前不在任务出牌阶段")
		}
		team := c.Proposals[len(c.Proposals)-1].MemberIDs
		if !contains(team, actorID) {
			return nil, errors.New("你不是本轮任务成员，不能出牌")
		}
		if c.QuestCards[c.Round] == nil {
			c.QuestCards[c.Round] = map[string]bool{}
		}
		if _, ok := c.QuestCards[c.Round][actorID]; ok {
			return nil, errors.New("你已经出过牌了，不能重复提交")
		}
		if IsGood(actor.Role) && !act.Success {
			return nil, errors.New("好人只能出成功票，不能出失败")
		}
		c.QuestCards[c.Round][actorID] = act.Success
		if len(c.QuestCards[c.Round]) == len(team) {
			fails := 0
			for _, ok := range c.QuestCards[c.Round] {
				if !ok {
					fails++
				}
			}
			success := fails < RequiredFails(len(c.Players), c.Round)
			c.Quests = append(c.Quests, QuestRecord{
				Round:     c.Round,
				TeamIDs:   append([]string(nil), team...),
				FailCount: fails,
				Success:   success,
			})
			successCount, failCount := 0, 0
			for _, q := range c.Quests {
				if q.Success {
					successCount++
				} else {
					failCount++
				}
			}
			switch {
			case failCount >= 3:
				c.endGame("evil", "3 次任务被破坏，坏人获胜")
			case successCount >= 3:
				c.Phase = PhaseAssassinate
			case c.Settings.Lady && c.Round >= 2 && c.Round <= 4:
				c.Phase = PhaseLady
			default:
				c.advanceRound()
			}
		}
		return c, nil

	case ActionInspectPlayer:
		if c.Phase != PhaseLady {
			return nil, errors.New("当前不在湖中仙女查验阶段")
		}
		if c.LadyHolderID != actorID {
			return nil, errors.New("只有湖中仙女持有人可以查验")
		}
		target := c.PlayerByID(act.TargetID)
		if target == nil {
			return nil, errors.New("查验目标不存在")
		}
		if act.TargetID == actorID {
			return nil, errors.New("不能查验自己")
		}
		if contains(c.LadyUsedIDs, act.TargetID) {
			return nil, errors.New("该玩家已经用过湖中仙女，不能再被查验")
		}
		faction := "good"
		if !IsGood(target.Role) {
			faction = "evil"
		}
		c.LadyChecks = append(c.LadyChecks, LadyCheck{
			Round:    c.Round,
			HolderID: actorID,
			TargetID: target.ID,
			Faction:  faction,
		})
		c.LadyUsedIDs = append(c.LadyUsedIDs, actorID)
		c.LadyHolderID = target.ID
		c.advanceRound()
		return c, nil

	case ActionAssassinate:
		if c.Phase != PhaseAssassinate {
			return nil, errors.New("当前不在刺杀阶段")
		}
		if actor.Role != RoleAssassin {
			return nil, errors.New("只有刺客可以刺杀梅林")
		}
		target := c.PlayerByID(act.TargetID)
		if target == nil {
			return nil, errors.New("刺杀目标不存在")
		}
		c.AssassinTargetID = target.ID
		if target.Role == RoleMerlin {
			c.endGame("evil", "刺客成功刺杀了梅林，坏人翻盘获胜")
		} else {
			c.endGame("good", "刺客未能刺中梅林，梅林活了下来")
		}
		return c, nil
	}

	return nil, errors.New("不支持的操作类型")
}

// VisionEntry 是当前玩家开局可以看到的一名玩家及其原因标签。
type VisionEntry struct {
	ID       string `json:"id"`
	Seat     int    `json:"seat"`
	Nickname string `json:"nickname"`
	Avatar   string `json:"avatar"`
	Tag      string `json:"tag"`
}

// VisionFor 计算某角色能看到的其他玩家列表，绝不包含看不到的人。
func VisionFor(role Role, viewerID string, players []Player) []VisionEntry {
	out := []VisionEntry{}
	percivalTag := "梅林"
	if hasRole(players, RoleMorgana) {
		percivalTag = "梅林或莫甘娜"
	}
	for _, p := range players {
		if p.ID == viewerID {
			continue
		}
		tag := ""
		switch role {
		case RoleMerlin:
			if !IsGood(p.Role) && p.Role != RoleMordred {
				tag = "坏人阵营"
			}
		case RolePercival:
			if p.Role == RoleMerlin || p.Role == RoleMorgana {
				tag = percivalTag
			}
		case RoleAssassin, RoleMorgana, RoleMinion, RoleMordred:
			if !IsGood(p.Role) && p.Role != RoleOberon {
				tag = "同伴" // 只告知是同伙，不透露具体角色
			}
		}
		if tag != "" {
			out = append(out, VisionEntry{ID: p.ID, Seat: p.Seat, Nickname: p.Nickname, Avatar: p.Avatar, Tag: tag})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Seat < out[j].Seat })
	return out
}

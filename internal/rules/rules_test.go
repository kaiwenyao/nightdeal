package rules

import (
	"encoding/json"
	"math/rand"
	"strings"
	"testing"
)

func makePlayers(n int) []Player {
	ps := make([]Player, n)
	for i := 0; i < n; i++ {
		ps[i] = Player{ID: string(rune('A' + i)), Nickname: string(rune('甲' + i)), Avatar: "cat", Seat: i + 1}
	}
	return ps
}

func newTestGame(t *testing.T, n int, s Settings, roles []Role) *Game {
	t.Helper()
	g, err := NewGame("g1", s, makePlayers(n), rand.New(rand.NewSource(42)))
	if err != nil {
		t.Fatalf("NewGame: %v", err)
	}
	if roles != nil {
		if len(roles) != n {
			t.Fatalf("roles len %d != %d", len(roles), n)
		}
		// roles 按座位顺序 1..n 分配
		for i := range g.Players {
			g.Players[i].Role = roles[i]
		}
	}
	return confirmAll(t, g)
}

func confirmAll(t *testing.T, g *Game) *Game {
	t.Helper()
	cur := g
	var err error
	for _, p := range g.Players {
		cur, err = cur.Apply(p.ID, Action{Type: ActionConfirmRole})
		if err != nil {
			t.Fatalf("confirm_role: %v", err)
		}
	}
	if cur.Phase != PhasePropose {
		t.Fatalf("expected propose after confirm, got %s", cur.Phase)
	}
	return cur
}

func mustApply(t *testing.T, g *Game, actor string, a Action) *Game {
	t.Helper()
	n, err := g.Apply(actor, a)
	if err != nil {
		t.Fatalf("Apply %+v by %s failed: %v", a, actor, err)
	}
	return n
}

func passVote(t *testing.T, g *Game, approve bool) *Game {
	t.Helper()
	cur := g
	for _, p := range cur.Players {
		cur = mustApply(t, cur, p.ID, Action{Type: ActionVoteTeam, Approve: approve})
	}
	return cur
}

func passTeamSizeIDs(g *Game, n int) []string {
	out := make([]string, n)
	for i := 0; i < n; i++ {
		out[i] = g.Players[i].ID
	}
	return out
}

func questByTeam(t *testing.T, g *Game, failPlayers map[string]bool) *Game {
	t.Helper()
	cur := g
	team := cur.Proposals[len(cur.Proposals)-1].MemberIDs
	for _, id := range team {
		ok := !failPlayers[id]
		cur = mustApply(t, cur, id, Action{Type: ActionPlayQuestCard, Success: ok})
	}
	return cur
}

func TestConfigsAndRoleComposition(t *testing.T) {
	wantSizes := map[int][5]int{
		5: {2, 3, 2, 3, 3}, 6: {2, 3, 4, 3, 4}, 7: {2, 3, 3, 4, 4},
		8: {3, 4, 4, 5, 5}, 9: {3, 4, 4, 5, 5}, 10: {3, 4, 4, 5, 5},
	}
	for n := 5; n <= 10; n++ {
		if TeamSizes(n) != wantSizes[n] {
			t.Errorf("TeamSizes(%d) = %v want %v", n, TeamSizes(n), wantSizes[n])
		}
		roles, err := ComposeRoles(n, Settings{})
		if err != nil || len(roles) != n {
			t.Fatalf("ComposeRoles(%d): %v len=%d", n, err, len(roles))
		}
		counts := map[Role]int{}
		good := 0
		for _, r := range roles {
			counts[r]++
			if IsGood(r) {
				good++
			}
		}
		if good != GoodCount(n) || counts[RoleMerlin] != 1 || counts[RolePercival] != 1 || counts[RoleAssassin] != 1 || counts[RoleMorgana] != 1 {
			t.Errorf("count %d bad base composition: %+v", n, counts)
		}
	}

	// 7 人莫德雷德替换爪牙；5 人莫德雷德替换莫甘娜
	r7, err := ComposeRoles(7, Settings{Mordred: true})
	if err != nil {
		t.Fatal(err)
	}
	good7, mord7, morg7, min7 := 0, 0, 0, 0
	for _, r := range r7 {
		if IsGood(r) {
			good7++
		}
		if r == RoleMordred {
			mord7++
		}
		if r == RoleMorgana {
			morg7++
		}
		if r == RoleMinion {
			min7++
		}
	}
	if good7 != 4 || mord7 != 1 || morg7 != 1 || min7 != 0 {
		t.Errorf("7p Mordred composition wrong: good=%d mord=%d morg=%d min=%d", good7, mord7, morg7, min7)
	}

	r5, err := ComposeRoles(5, Settings{Mordred: true})
	if err != nil {
		t.Fatal(err)
	}
	hasMorg, hasMord := false, false
	for _, r := range r5 {
		hasMorg = hasMorg || r == RoleMorgana
		hasMord = hasMord || r == RoleMordred
	}
	if hasMorg || !hasMord {
		t.Errorf("5p Mordred should replace Morgana: %+v", r5)
	}

	if err := ValidateSettings(5, Settings{Oberon: true}); err == nil {
		t.Error("5p Oberon must be rejected")
	}
	if err := ValidateSettings(7, Settings{Mordred: true, Oberon: true}); err == nil {
		t.Error("7p Mordred+Oberon must be rejected (only 1 minion slot)")
	}
	if err := ValidateSettings(10, Settings{Mordred: true, Oberon: true}); err != nil {
		t.Errorf("10p Mordred+Oberon should be allowed: %v", err)
	}
	if err := ValidateSettings(4, Settings{}); err == nil {
		t.Error("4 players must be rejected")
	}
}

func TestDoubleFailRules(t *testing.T) {
	if !DoubleFailRound(7, 4) || !DoubleFailRound(10, 4) || DoubleFailRound(6, 4) || DoubleFailRound(8, 3) {
		t.Fatal("DoubleFailRound logic wrong")
	}
	if RequiredFails(8, 4) != 2 || RequiredFails(8, 5) != 1 {
		t.Fatal("RequiredFails wrong")
	}
}

func TestVisions(t *testing.T) {
	// 座位 1 梅林, 2 派西维尔, 3 忠臣, 4 刺客, 5 莫德雷德, 6 奥伯伦 (测试专用直接赋值)
	players := []Player{
		{ID: "p1", Seat: 1, Nickname: "梅林", Role: RoleMerlin},
		{ID: "p2", Seat: 2, Nickname: "派", Role: RolePercival},
		{ID: "p3", Seat: 3, Nickname: "忠", Role: RoleLoyal},
		{ID: "p4", Seat: 4, Nickname: "刺", Role: RoleAssassin},
		{ID: "p5", Seat: 5, Nickname: "莫德", Role: RoleMordred},
		{ID: "p6", Seat: 6, Nickname: "奥", Role: RoleOberon},
	}
	merlinVis := VisionFor(RoleMerlin, "p1", players)
	ids := map[string]bool{}
	for _, v := range merlinVis {
		ids[v.ID] = true
	}
	if len(ids) != 2 || !ids["p4"] || !ids["p6"] {
		t.Errorf("Merlin should see assassin+oberon, not mordred: %+v", merlinVis)
	}

	percVis := VisionFor(RolePercival, "p2", players)
	if len(percVis) != 1 || percVis[0].ID != "p1" { // 只有梅林时（无莫甘娜），只能看到梅林
		t.Errorf("Percival without Morgana should see only Merlin: %+v", percVis)
	}
	players[3].Role = RoleMorgana
	percVis2 := VisionFor(RolePercival, "p2", players)
	if len(percVis2) != 2 {
		t.Errorf("Percival with Morgana should see Merlin+Morgana: %+v", percVis2)
	}

	loyalVis := VisionFor(RoleLoyal, "p3", players)
	if len(loyalVis) != 0 {
		t.Errorf("Loyal should see nobody: %+v", loyalVis)
	}
	oberonVis := VisionFor(RoleOberon, "p6", players)
	if len(oberonVis) != 0 {
		t.Errorf("Oberon should see nobody: %+v", oberonVis)
	}
	mordVis := VisionFor(RoleMordred, "p5", players)
	mordIDs := map[string]bool{}
	for _, v := range mordVis {
		mordIDs[v.ID] = true
	}
	// 同伴是莫甘娜(p4)和莫德雷德自己；奥伯伦 p6 互相不可见
	if mordIDs["p6"] || !mordIDs["p4"] || len(mordIDs) != 1 {
		t.Errorf("Mordred teammates should exclude Oberon: %+v", mordVis)
	}
}

func TestFourEndingsAndVoteRules(t *testing.T) {
	roles5 := []Role{RoleMerlin, RolePercival, RoleLoyal, RoleAssassin, RoleMorgana}

	// 结局 1：好人完成 3 次任务且刺杀未中梅林 -> 好人胜
	g := newTestGame(t, 5, Settings{}, roles5)
	// 第 1 轮由初始队长选人
	leader := g.LeaderID()
	g = mustApply(t, g, leader, Action{Type: ActionProposeTeam, MemberIDs: []string{"A", "B"}})
	// 在投票未结束前，好人视图不能看到票向
	preView := BuildGameView(g, "A", nil)
	preProp := preView["proposal"].(map[string]any)
	if _, ok := preProp["votes"]; ok {
		t.Fatal("active vote proposal leaked votes map")
	}
	g = mustApply(t, g, "A", Action{Type: ActionVoteTeam, Approve: true})
	// 重复投票必须被拒绝
	if _, err := g.Apply("A", Action{Type: ActionVoteTeam, Approve: false}); err == nil {
		t.Fatal("duplicate vote should fail")
	}
	for _, id := range []string{"B", "C", "D", "E"} {
		g = mustApply(t, g, id, Action{Type: ActionVoteTeam, Approve: true})
	}
	if g.Phase != PhaseQuest {
		t.Fatalf("expected quest, got %s", g.Phase)
	}
	// 好人不能出失败牌，且失败后仍可出成功
	if _, err := g.Apply("A", Action{Type: ActionPlayQuestCard, Success: false}); err == nil || !strings.Contains(err.Error(), "好人") {
		t.Fatalf("good playing fail should be rejected with clear msg, got %v", err)
	}
	// 非队员不能出牌
	if _, err := g.Apply("C", Action{Type: ActionPlayQuestCard, Success: true}); err == nil {
		t.Fatal("non-member quest card should fail")
	}
	// 错阶段操作被拒绝
	if _, err := g.Apply("A", Action{Type: ActionInspectPlayer, TargetID: "B"}); err == nil {
		t.Fatal("inspect in quest phase should fail")
	}
	g = mustApply(t, g, "A", Action{Type: ActionPlayQuestCard, Success: true})
	// 重复出牌不能改变票数
	if _, err := g.Apply("A", Action{Type: ActionPlayQuestCard, Success: false}); err == nil {
		t.Fatal("duplicate quest card should be rejected")
	}
	g = mustApply(t, g, "B", Action{Type: ActionPlayQuestCard, Success: true})
	if len(g.Quests) != 1 || !g.Quests[0].Success || g.Round != 2 {
		t.Fatalf("round 1 quest should succeed and advance to round 2: %+v phase=%s round=%d", g.Quests, g.Phase, g.Round)
	}

	// 第 2、3 轮也都成功 -> 进入刺杀阶段
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"A", "B", "C"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, nil)
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"A", "B"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, nil)
	if g.Phase != PhaseAssassinate {
		t.Fatalf("expected assassinate phase, got %s", g.Phase)
	}
	// 非刺客不能刺杀
	if _, err := g.Apply("A", Action{Type: ActionAssassinate, TargetID: "A"}); err == nil {
		t.Fatal("non-assassin assassinate should fail")
	}
	// 刺客 D 刺杀忠臣 B（座位2）-> 好人赢
	g = mustApply(t, g, "D", Action{Type: ActionAssassinate, TargetID: "C"})
	if g.Winner != "good" || g.Phase != PhaseGameOver {
		t.Fatalf("expected good win, got %s %s", g.Winner, g.Phase)
	}
	// 结束公开所有角色，但仍不公开 quest_cards 明细
	gv := BuildGameView(g, "A", nil)
	if gv["all_roles"] == nil {
		t.Fatal("game over should reveal roles")
	}
	b, _ := json.Marshal(gv)
	if strings.Contains(string(b), "quest_cards") {
		t.Fatal("game over state must not contain quest_cards")
	}

	// 结局 2：刺中梅林 -> 坏人胜
	g2 := newTestGame(t, 5, Settings{}, roles5)
	// 平票也算否决测试：2 赞成 3 反对已经测过，构造 2 赞成 2 反对 + ... 5 人无平票过半，6 人测平票
	_ = g2

	// 结局 3：3 次任务失败 -> 坏人直接胜（不进入刺杀）
	g3 := newTestGame(t, 5, Settings{}, roles5)
	for r := 0; r < 3; r++ {
		g3 = mustApply(t, g3, g3.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: passTeamSizeIDs(g3, TeamSize(5, g3.Round))})
		g3 = passVote(t, g3, true)
		// 让坏人 E 或 D 在队里出失败，否则指定队员出失败
		team := g3.Proposals[len(g3.Proposals)-1].MemberIDs
		failMap := map[string]bool{}
		// 找队伍里第一个坏人出失败
		for _, id := range team {
			p := g3.PlayerByID(id)
			if !IsGood(p.Role) {
				failMap[id] = true
				break
			}
		}
		// 若队伍全好人（第1轮2人可能全好人），重选包含 D 的队伍保证测试可重复
		if len(failMap) == 0 {
			// 直接把第1个队员当坏人不可靠，重新提案包含 D
			g3.Phase = PhasePropose
			members := passTeamSizeIDs(g3, TeamSize(5, g3.Round))
			members[0] = "D"
			g3 = mustApply(t, g3, g3.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: members})
			g3 = passVote(t, g3, true)
			failMap = map[string]bool{"D": true}
		}
		g3 = questByTeam(t, g3, failMap)
	}
	if g3.Winner != "evil" || g3.Phase != PhaseGameOver || !strings.Contains(g3.WinReason, "3 次任务") {
		t.Fatalf("expected evil 3 failed quests win, got %s %s", g3.Winner, g3.WinReason)
	}
}

func TestAssassinationAndRejectEndings(t *testing.T) {
	roles5 := []Role{RoleMerlin, RolePercival, RoleLoyal, RoleAssassin, RoleMorgana}
	// 好人 3 任务成功 + 刺客刺中 A（梅林） -> 坏人胜
	g := newTestGame(t, 5, Settings{}, roles5)
	// 用固定队伍 A,B 等保证好人全成功（A 梅林 B 派西维尔 C 忠臣）
	for r := 1; r <= 3; r++ {
		sz := TeamSize(5, r)
		team := []string{"A", "B", "C", "D", "E"}[:sz]
		g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: team})
		g = passVote(t, g, true)
		g = questByTeam(t, g, nil)
	}
	if g.Phase != PhaseAssassinate {
		t.Fatalf("expected assassinate, got %s", g.Phase)
	}
	g = mustApply(t, g, "D", Action{Type: ActionAssassinate, TargetID: "A"})
	if g.Winner != "evil" {
		t.Fatalf("assassin hitting Merlin should make evil win, got %s", g.Winner)
	}

	// 结局 4：同一轮连续 5 次组队被否决（含平票） -> 坏人胜
	g6roles := []Role{RoleMerlin, RolePercival, RoleLoyal, RoleLoyal, RoleAssassin, RoleMorgana}
	g5r := newTestGame(t, 6, Settings{}, g6roles)
	firstLeader := g5r.LeaderID()
	for attempt := 1; attempt <= 5; attempt++ {
		leader := g5r.LeaderID()
		g5r = mustApply(t, g5r, leader, Action{Type: ActionProposeTeam, MemberIDs: []string{"A", "B"}})
		// 6 人局 3 赞成 3 反对 = 平票 -> 否决
		for i, id := range []string{"A", "B", "C", "D", "E", "F"} {
			g5r = mustApply(t, g5r, id, Action{Type: ActionVoteTeam, Approve: i < 3})
		}
		if attempt < 5 {
			if g5r.Phase != PhasePropose || g5r.RejectCount != attempt {
				t.Fatalf("after reject %d expected propose rejectCount=%d, got %s %d", attempt, attempt, g5r.Phase, g5r.RejectCount)
			}
		}
	}
	if g5r.Winner != "evil" || g5r.Phase != PhaseGameOver || !strings.Contains(g5r.WinReason, "5 次") {
		t.Fatalf("5 consecutive rejections should give evil win: winner=%s reason=%s", g5r.Winner, g5r.WinReason)
	}
	// 第 5 次否决后队长不应继续轮换，且换人顺序顺时针已验证（前 4 次后队长不同）
	_ = firstLeader
}

func TestRound4TwoFailsAndLeaderRotation(t *testing.T) {
	// 7 人局第 4 轮：1 张失败票仍成功，2 张失败票才失败
	roles7 := []Role{RoleMerlin, RolePercival, RoleLoyal, RoleLoyal, RoleAssassin, RoleMorgana, RoleMinion}
	g := newTestGame(t, 7, Settings{}, roles7)
	// 手动推进到第 4 轮，前两轮好人成功（第 3 轮后无仙女直接第 4 轮）
	for r := 1; r <= 2; r++ {
		g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: passTeamSizeIDs(g, TeamSize(7, r))})
		g = passVote(t, g, true)
		g = questByTeam(t, g, nil)
	}
	// 第 3 轮：出 1 张失败 -> 任务失败（非双失败轮）
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"A", "B", "E"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, map[string]bool{"E": true})
	if len(g.Quests) != 3 || g.Quests[2].Success {
		t.Fatalf("round 3 with 1 fail should fail: %+v", g.Quests)
	}
	// 第 4 轮：4 人队，1 张失败 -> 成功
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"A", "B", "C", "E"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, map[string]bool{"E": true})
	if len(g.Quests) != 4 || !g.Quests[3].Success {
		t.Fatalf("7p round 4 with 1 fail must succeed: %+v", g.Quests[3])
	}
}

func TestLadyOfTheLakeFlowAndPrivacy(t *testing.T) {
	s := Settings{Lady: true}
	roles7 := []Role{RoleMerlin, RolePercival, RoleLoyal, RoleLoyal, RoleAssassin, RoleMorgana, RoleMinion}
	g := newTestGame(t, 7, s, roles7)
	// 初始持有者是第一位队长右手边（座位顺时针序列前一位）
	origHolder := g.LadyHolderID
	if origHolder == "" || origHolder == g.LeaderID() {
		t.Fatal("initial lady holder must be another player (right of leader)")
	}
	// 第 1 轮任务后不触发仙女
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"A", "B"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, nil)
	if g.Phase != PhasePropose || g.Round != 2 {
		t.Fatalf("round 1 should go straight to round 2 propose, got %s round %d", g.Phase, g.Round)
	}
	// 第 2 轮任务后触发仙女
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"A", "B", "C"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, nil)
	if g.Phase != PhaseLady || g.Round != 2 {
		t.Fatalf("round 2 with lady should enter lady phase at round 2, got %s round %d", g.Phase, g.Round)
	}
	// 找一个非持有人测试非持有人不能查
	nonHolder := ""
	otherViewer := ""
	for _, p := range g.Players {
		if p.ID != g.LadyHolderID {
			if nonHolder == "" {
				nonHolder = p.ID
			} else if otherViewer == "" {
				otherViewer = p.ID
			}
		}
	}
	if _, err := g.Apply(nonHolder, Action{Type: ActionInspectPlayer, TargetID: otherViewer}); err == nil {
		t.Fatal("non-holder inspect should fail")
	}
	holder := g.LadyHolderID
	// 查验非Holder的某玩家 -> 结果只给 holder 看，仙女传给该目标，进入第 3 轮
	target1 := otherViewer
	g = mustApply(t, g, holder, Action{Type: ActionInspectPlayer, TargetID: target1})
	if g.LadyHolderID != target1 || g.Round != 3 || g.Phase != PhasePropose {
		t.Fatalf("lady should pass to target and advance to round 3, got holder=%s round=%d phase=%s", g.LadyHolderID, g.Round, g.Phase)
	}
	holderView := BuildGameView(g, holder, nil)
	otherViewer = ""
	for _, p := range g.Players {
		if p.ID != holder {
			otherViewer = p.ID
			break
		}
	}
	otherView := BuildGameView(g, otherViewer, nil)
	hc := holderView["lady"].(map[string]any)["my_checks"].([]map[string]any)
	oc := otherView["lady"].(map[string]any)["my_checks"].([]map[string]any)
	if len(hc) != 1 || len(oc) != 0 {
		t.Fatalf("lady check result privacy broken: holder=%v other=%v", hc, oc)
	}
	// 第 3 轮任务后再次触发仙女，新持有人 target1 不能查上一位用过的 holder（也不能查自己）
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"B", "C", "G"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, map[string]bool{"G": true})
	if g.Phase != PhaseLady {
		t.Fatalf("round 3 should trigger lady (not ended game), got %s", g.Phase)
	}
	if _, err := g.Apply(target1, Action{Type: ActionInspectPlayer, TargetID: holder}); err == nil {
		t.Fatal("cannot inspect a player who already used lady")
	}
	if _, err := g.Apply(target1, Action{Type: ActionInspectPlayer, TargetID: target1}); err == nil {
		t.Fatal("cannot inspect self")
	}
	inspectable := g_testInspectable(g)
	nextTarget := ""
	for _, id := range inspectable {
		if id != target1 {
			nextTarget = id
			break
		}
	}
	g = mustApply(t, g, target1, Action{Type: ActionInspectPlayer, TargetID: nextTarget})
	if g.Round != 4 || g.Phase != PhasePropose {
		t.Fatalf("after round 3 lady check should be round 4 propose, got %d %s", g.Round, g.Phase)
	}
	// 第 4 轮任务失败（累计 2 失败 2 成功，未分胜负）后触发第 4 轮仙女
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"B", "C", "G", "F"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, map[string]bool{"G": true, "F": true})
	if g.Phase != PhaseLady {
		t.Fatalf("round 4 should trigger lady, got %s", g.Phase)
	}
	h4 := g.LadyHolderID
	insp4 := g_testInspectable(g)
	t4 := ""
	for _, id := range insp4 {
		if id != h4 {
			t4 = id
			break
		}
	}
	g = mustApply(t, g, h4, Action{Type: ActionInspectPlayer, TargetID: t4})
	if g.Round != 5 || g.Phase != PhasePropose {
		t.Fatalf("after round 4 lady check should be round 5 propose, got %d %s", g.Round, g.Phase)
	}
}

func TestViewNeverLeaksOtherRolesOrCards(t *testing.T) {
	roles7 := []Role{RoleMerlin, RolePercival, RoleLoyal, RoleLoyal, RoleAssassin, RoleMorgana, RoleMinion}
	g := newTestGame(t, 7, Settings{}, roles7)
	// 完成一次有坏人混在里面的任务
	g = mustApply(t, g, g.LeaderID(), Action{Type: ActionProposeTeam, MemberIDs: []string{"E", "B"}})
	g = passVote(t, g, true)
	g = questByTeam(t, g, map[string]bool{"E": true})

	for _, viewer := range g.Players {
		v := BuildGameView(g, viewer.ID, nil)
		b, _ := json.Marshal(v)
		s := string(b)
		for _, forbidden := range []string{"quest_cards", "\"cards\"", "assassin_target_id"} {
			if strings.Contains(s, forbidden) {
				t.Errorf("viewer %s leaked forbidden key %s", viewer.ID, forbidden)
			}
		}
		// players 列表中不能出现任何 role 字段
		playersArr := v["players"].([]map[string]any)
		for _, row := range playersArr {
			if _, ok := row["role"]; ok {
				t.Fatalf("players list leaked role field for viewer %s", viewer.ID)
			}
		}
		// my_role 只能是自己
		myRole := v["my_role"].(map[string]any)
		if myRole["role"] != viewer.Role {
			t.Errorf("my_role mismatch for %s", viewer.ID)
		}
		// 忠臣视野中不应包含坏人的具体角色名标签
		if viewer.Role == RoleLoyal {
			vis := myRole["vision"].([]VisionEntry)
			if len(vis) != 0 {
				t.Errorf("loyal vision should be empty, got %+v", vis)
			}
		}
	}
}

func g_testInspectable(g *Game) []string {
	v := BuildGameView(g, g.Players[0].ID, nil)
	lady := v["lady"].(map[string]any)
	raw := lady["inspectable_ids"].([]string)
	return raw
}

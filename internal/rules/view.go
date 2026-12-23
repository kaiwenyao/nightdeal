package rules

// BuildGameView 是生成“某玩家能看到的一局状态”的唯一函数。
// 所有 WebSocket state 推送与 HTTP 快照都必须调用它，绝不直接序列化 Game。
func BuildGameView(g *Game, viewerID string, online func(string) bool) map[string]any {
	if g == nil {
		return nil
	}
	me := g.PlayerByID(viewerID)
	if me == nil {
		return nil
	}
	isOnline := func(id string) bool {
		if online == nil {
			return true
		}
		return online(id)
	}

	playersOut := make([]map[string]any, 0, len(g.Players))
	for _, p := range g.Players {
		row := map[string]any{
			"id":       p.ID,
			"nickname": p.Nickname,
			"avatar":   p.Avatar,
			"seat":     p.Seat,
			"online":   isOnline(p.ID),
		}
		if g.Phase == PhaseRoleReveal {
			row["role_confirmed"] = contains(g.RoleConfirmedIDs, p.ID)
		}
		if g.Phase == PhaseVote && len(g.Proposals) > 0 {
			prop := g.Proposals[len(g.Proposals)-1]
			_, voted := prop.Votes[p.ID]
			// 只公开“投了没”，绝不公开投了什么
			row["voted"] = voted
		}
		if g.Phase == PhaseQuest && g.QuestCards != nil {
			_, played := g.QuestCards[g.Round][p.ID]
			row["quest_played"] = played
		}
		playersOut = append(playersOut, row)
	}

	team := "good"
	teamName := "正义阵营"
	if !IsGood(me.Role) {
		team = "evil"
		teamName = "邪恶阵营"
	}

	var activeProposal map[string]any
	inTeam := false
	if len(g.Proposals) > 0 {
		last := g.Proposals[len(g.Proposals)-1]
		if g.Phase == PhaseVote {
			pending := []string{}
			votedCount := 0
			for _, p := range g.Players {
				if _, ok := last.Votes[p.ID]; ok {
					votedCount++
				} else {
					pending = append(pending, p.ID)
				}
			}
			activeProposal = map[string]any{
				"round":       last.Round,
				"attempt":     last.Attempt,
				"leader_id":   last.LeaderID,
				"member_ids":  last.MemberIDs,
				"pending_ids": pending,
				"voted_count": votedCount,
			}
		}
		if g.Phase == PhaseQuest {
			activeProposal = map[string]any{
				"round":      last.Round,
				"attempt":    last.Attempt,
				"leader_id":  last.LeaderID,
				"member_ids": last.MemberIDs,
			}
			for _, id := range last.MemberIDs {
				if id == viewerID {
					inTeam = true
				}
			}
		}
	}

	// 已结算的组队投票历史：全部投完且结算后才公开每个人的票
	resolvedProposals := make([]map[string]any, 0)
	for _, pr := range g.Proposals {
		if pr.Result == "" {
			continue
		}
		votesCopy := map[string]bool{}
		approves := 0
		for k, v := range pr.Votes {
			votesCopy[k] = v
			if v {
				approves++
			}
		}
		resolvedProposals = append(resolvedProposals, map[string]any{
			"round":      pr.Round,
			"attempt":    pr.Attempt,
			"leader_id":  pr.LeaderID,
			"member_ids": pr.MemberIDs,
			"result":     pr.Result,
			"approves":   approves,
			"votes":      votesCopy,
		})
	}

	board := make([]map[string]any, 0, 5)
	questByRound := map[int]QuestRecord{}
	for _, q := range g.Quests {
		questByRound[q.Round] = q
	}
	for r := 1; r <= 5; r++ {
		status := "pending"
		failCount := any(nil)
		if q, ok := questByRound[r]; ok {
			failCount = q.FailCount
			if q.Success {
				status = "success"
			} else {
				status = "fail"
			}
		} else if r == g.Round && g.Phase != PhaseGameOver {
			status = "current"
		}
		board = append(board, map[string]any{
			"round":       r,
			"team_size":   TeamSize(len(g.Players), r),
			"double_fail": DoubleFailRound(len(g.Players), r),
			"status":      status,
			"fail_count":  failCount,
		})
	}

	view := map[string]any{
		"id":                 g.ID,
		"phase":              g.Phase,
		"round":              g.Round,
		"leader_id":          g.LeaderID(),
		"leader_seat":        g.LeaderSeat,
		"reject_count":       g.RejectCount,
		"team_size":          TeamSize(len(g.Players), g.Round),
		"required_fails":     RequiredFails(len(g.Players), g.Round),
		"players":            playersOut,
		"proposal":           activeProposal,
		"proposals_history":  resolvedProposals,
		"quests":             g.Quests,
		"quest_board":        board,
		"winner":             g.Winner,
		"win_reason":         g.WinReason,
		"can_confirm_role":   g.Phase == PhaseRoleReveal && !contains(g.RoleConfirmedIDs, viewerID),
		"role_confirmed":     contains(g.RoleConfirmedIDs, viewerID),
		"role_confirmed_cnt": len(g.RoleConfirmedIDs),
		"can_propose":        g.Phase == PhasePropose && g.LeaderID() == viewerID,
		"can_vote":           false,
		"can_play_quest":     false,
		"can_inspect":        g.Phase == PhaseLady && g.LadyHolderID == viewerID,
		"can_assassinate":    g.Phase == PhaseAssassinate && me.Role == RoleAssassin,
		"my_role": map[string]any{
			"role":        me.Role,
			"name":        RoleName(me.Role),
			"team":        team,
			"team_name":   teamName,
			"description": RoleDescription(me.Role, g.Players),
			"vision":      VisionFor(me.Role, viewerID, g.Players),
		},
	}

	if g.Phase == PhaseVote && activeProposal != nil {
		prop := g.Proposals[len(g.Proposals)-1]
		_, voted := prop.Votes[viewerID]
		view["can_vote"] = !voted
		view["my_vote_submitted"] = voted
	}
	if g.Phase == PhaseQuest {
		_, played := g.QuestCards[g.Round][viewerID]
		view["can_play_quest"] = inTeam && !played
		view["in_quest_team"] = inTeam
		view["my_quest_submitted"] = played
	}

	if g.Settings.Lady {
		inspectable := []string{}
		for _, p := range g.Players {
			if p.ID != g.LadyHolderID && !contains(g.LadyUsedIDs, p.ID) {
				inspectable = append(inspectable, p.ID)
			}
		}
		myChecks := make([]map[string]any, 0)
		for _, lc := range g.LadyChecks {
			if lc.HolderID != viewerID {
				continue // 查验结果只发给当时查验的持有人
			}
			t := g.PlayerByID(lc.TargetID)
			name := lc.TargetID
			if t != nil {
				name = t.Nickname
			}
			label := "好人"
			if lc.Faction == "evil" {
				label = "坏人"
			}
			myChecks = append(myChecks, map[string]any{
				"round":         lc.Round,
				"target_id":     lc.TargetID,
				"target_name":   name,
				"faction":       lc.Faction,
				"faction_label": label,
			})
		}
		view["lady"] = map[string]any{
			"enabled":         true,
			"holder_id":       g.LadyHolderID,
			"inspectable_ids": inspectable,
			"my_checks":       myChecks,
		}
	}

	if g.Phase == PhaseGameOver {
		allRoles := make([]map[string]any, 0, len(g.Players))
		for _, p := range g.Players {
			t := "good"
			if !IsGood(p.Role) {
				t = "evil"
			}
			allRoles = append(allRoles, map[string]any{
				"id":        p.ID,
				"nickname":  p.Nickname,
				"avatar":    p.Avatar,
				"seat":      p.Seat,
				"role":      p.Role,
				"role_name": RoleName(p.Role),
				"team":      t,
			})
		}
		view["all_roles"] = allRoles
		view["assassin_target_id"] = g.AssassinTargetID
	}

	return view
}

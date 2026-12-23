package rules

import (
	"fmt"
	"testing"
)

// 遍历 5-10 人 × 所有可选角色组合：非法组合不能开局，合法组合逐个角色核对视野。
func TestVisionsForEveryCombination(t *testing.T) {
	// 每个角色能看到的角色（不含自己），直接对应开发计划里的视野表
	sees := map[Role][]Role{
		RoleMerlin:   {RoleAssassin, RoleMorgana, RoleMinion, RoleOberon},
		RolePercival: {RoleMerlin, RoleMorgana},
		RoleLoyal:    {},
		RoleAssassin: {RoleMorgana, RoleMinion, RoleMordred},
		RoleMorgana:  {RoleAssassin, RoleMinion, RoleMordred},
		RoleMinion:   {RoleAssassin, RoleMorgana, RoleMinion, RoleMordred},
		RoleMordred:  {RoleAssassin, RoleMorgana, RoleMinion},
		RoleOberon:   {},
	}
	for n := 5; n <= 10; n++ {
		for mask := 0; mask < 4; mask++ {
			s := Settings{Mordred: mask&1 != 0, Oberon: mask&2 != 0}
			t.Run(fmt.Sprintf("%d人_莫德雷德%v_奥伯伦%v", n, s.Mordred, s.Oberon), func(t *testing.T) {
				legal := !s.Oberon || n == 10 || (n >= 7 && !s.Mordred)
				roles, err := ComposeRoles(n, s)
				if !legal {
					if err == nil {
						t.Fatal("非法组合必须拒绝开局")
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				players := make([]Player, n)
				count := map[Role]int{}
				for i, r := range roles {
					players[i] = Player{ID: fmt.Sprintf("p%d", i), Seat: i + 1, Role: r}
					count[r]++
				}
				morganaIn := n >= 7 || !s.Mordred
				if (count[RoleMorgana] == 1) != morganaIn || (count[RoleMordred] == 1) != s.Mordred || (count[RoleOberon] == 1) != s.Oberon {
					t.Fatalf("角色组成错误: %v", count)
				}
				for _, viewer := range players {
					want := map[string]bool{}
					for _, p := range players {
						for _, r := range sees[viewer.Role] {
							if p.ID != viewer.ID && p.Role == r {
								want[p.ID] = true
							}
						}
					}
					wantTag := map[Role]string{RoleMerlin: "坏人阵营", RolePercival: "梅林或莫甘娜"}[viewer.Role]
					if wantTag == "" {
						wantTag = "同伴"
					}
					if viewer.Role == RolePercival && !morganaIn {
						wantTag = "梅林"
					}
					got := VisionFor(viewer.Role, viewer.ID, players)
					if len(got) != len(want) {
						t.Errorf("%s 看到 %d 人，应为 %d 人", RoleName(viewer.Role), len(got), len(want))
					}
					for _, v := range got {
						if !want[v.ID] || v.Tag != wantTag {
							t.Errorf("%s 不应看到 %+v（标签应为 %q）", RoleName(viewer.Role), v, wantTag)
						}
					}
				}
			})
		}
	}
}

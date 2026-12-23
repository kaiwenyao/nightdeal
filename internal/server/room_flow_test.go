package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func expectWSErr(t *testing.T, w *wsTestConn, substr string) {
	t.Helper()
	select {
	case msg := <-w.errs:
		if !strings.Contains(msg, substr) {
			t.Fatalf("expected error containing %q, got %q", substr, msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("expected error containing %q, got none", substr)
	}
}

func roomPlayerCount(t *testing.T, code string) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(), `SELECT COUNT(*) FROM room_players rp
		JOIN rooms r ON r.id=rp.room_id WHERE r.code=$1`, code).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

type roomFixture struct {
	ts    *httptest.Server
	users []*tcUser
	conns []*wsTestConn
	code  string
}

func newRoomWithPlayers(t *testing.T, n int) (*Server, *roomFixture) {
	t.Helper()
	s, ts := newTestServer(t, Config{HostTimeout: time.Hour})
	f := &roomFixture{ts: ts, users: make([]*tcUser, n), conns: make([]*wsTestConn, n)}
	f.users[0] = newTestUser(t, ts.URL, "房主")
	f.code = f.users[0].mustCreate("")
	for i := 1; i < n; i++ {
		f.users[i] = newTestUser(t, ts.URL, "玩家"+itoa4(i))
		if st := f.users[i].joinStatus(f.code, ""); st != http.StatusOK {
			t.Fatalf("join status = %d", st)
		}
	}
	for i := 0; i < n; i++ {
		w := f.users[i].wsDial(t, ts.URL)
		f.conns[i] = w
		t.Cleanup(w.close)
	}
	f.conns[0].WaitFor("all in lobby", 3*time.Second, func(st map[string]any) bool {
		return st["room"] != nil && len(st["room"].(map[string]any)["players"].([]any)) == n
	})
	return s, f
}

func startGameWS(t *testing.T, conns []*wsTestConn) {
	t.Helper()
	conns[0].send(map[string]any{"type": "start_game"})
	for _, w := range conns {
		w.WaitFor("role_reveal", 5*time.Second, func(st map[string]any) bool {
			g := gameMap(st)
			return g != nil && g["phase"] == "role_reveal"
		})
	}
}

func markGameOver(t *testing.T, code string) {
	t.Helper()
	tag, err := testPool.Exec(context.Background(), `UPDATE games SET phase='game_over', ended_at=now(),
		winner='good', state = jsonb_set(jsonb_set(state, '{phase}', '"game_over"'), '{winner}', '"good"')
		WHERE id = (SELECT current_game_id FROM rooms WHERE code=$1)`, code)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("mark game_over failed: %v", err)
	}
}

func waitOffline(t *testing.T, s *Server, ids ...string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		allOff := true
		for _, id := range ids {
			if s.isUserOnline(id) {
				allOff = false
			}
		}
		if allOff {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("users still online after close")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func waitOnline(t *testing.T, s *Server, ids ...string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		allOn := true
		for _, id := range ids {
			if !s.isUserOnline(id) {
				allOn = false
			}
		}
		if allOn {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("users did not come online")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestKickPlayerFlow(t *testing.T) {
	_, f := newRoomWithPlayers(t, 3)
	hw, g1w, g2w := f.conns[0], f.conns[1], f.conns[2]
	host, g1, g2 := f.users[0], f.users[1], f.users[2]

	// 非房主踢人拒绝
	g1w.send(map[string]any{"type": "kick_player", "target_id": g2.id})
	expectWSErr(t, g1w, "只有房主")
	// 房主踢自己拒绝
	hw.send(map[string]any{"type": "kick_player", "target_id": host.id})
	expectWSErr(t, hw, "不能踢出自己")
	if roomPlayerCount(t, f.code) != 3 {
		t.Fatal("refused kicks must not remove players")
	}

	// 房主踢 g1（座位 2）：g1 收到 room=null，g2 座位从 3 压到 2
	hw.send(map[string]any{"type": "kick_player", "target_id": g1.id})
	g1w.WaitFor("kicked room null", 3*time.Second, func(st map[string]any) bool { return st["room"] == nil })
	g2w.WaitFor("seat compacted", 3*time.Second, func(st map[string]any) bool {
		return st["room"] != nil && len(st["room"].(map[string]any)["players"].([]any)) == 2 && selfSeat(st, g2.id) == 2
	})

	// 被踢者可重新进房
	if st := g1.joinStatus(f.code, ""); st != http.StatusOK {
		t.Fatalf("kicked user rejoin status = %d", st)
	}
	hw.WaitFor("kicked user rejoined", 3*time.Second, func(st map[string]any) bool {
		return st["room"] != nil && len(st["room"].(map[string]any)["players"].([]any)) == 3
	})
}

func TestKickPlayerDuringGameRefused(t *testing.T) {
	_, f := newRoomWithPlayers(t, 5)
	startGameWS(t, f.conns)
	f.conns[0].send(map[string]any{"type": "kick_player", "target_id": f.users[1].id})
	expectWSErr(t, f.conns[0], "游戏进行中")
	if roomPlayerCount(t, f.code) != 5 {
		t.Fatal("kick during game must not remove player")
	}
}

func TestStartGameRefusesOfflinePlayers(t *testing.T) {
	s, f := newRoomWithPlayers(t, 5)
	// users[3]、users[4] 断开连接变成离线
	f.conns[3].close()
	f.conns[4].close()
	waitOffline(t, s, f.users[3].id, f.users[4].id)

	f.conns[0].send(map[string]any{"type": "start_game"})
	select {
	case msg := <-f.conns[0].errs:
		if !strings.Contains(msg, "玩家0003") || !strings.Contains(msg, "玩家0004") {
			t.Fatalf("error must name offline players, got %q", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected offline error")
	}
	if gameMap(f.conns[0].Latest()) != nil {
		t.Fatal("game must not start with offline players")
	}

	// 全员重新在线后允许开局
	w3, w4 := f.users[3].wsDial(t, f.ts.URL), f.users[4].wsDial(t, f.ts.URL)
	defer w3.close()
	defer w4.close()
	waitOnline(t, s, f.users[3].id, f.users[4].id)
	startGameWS(t, []*wsTestConn{f.conns[0], f.conns[1], f.conns[2], w3, w4})
}

func TestLiveGameBlocksLeaveCreateJoin(t *testing.T) {
	_, f := newRoomWithPlayers(t, 5)
	startGameWS(t, f.conns)
	otherCode := newTestUser(t, f.ts.URL, "外人").mustCreate("")

	f.conns[1].send(map[string]any{"type": "leave_room"})
	expectWSErr(t, f.conns[1], "游戏进行中")

	r := f.users[1].post("/api/rooms", `{}`)
	r.Body.Close()
	if r.StatusCode != http.StatusConflict {
		t.Fatalf("create during live game status = %d, want 409", r.StatusCode)
	}
	if st := f.users[1].joinStatus(otherCode, ""); st != http.StatusConflict {
		t.Fatalf("join other room during live game status = %d, want 409", st)
	}
	if roomPlayerCount(t, f.code) != 5 {
		t.Fatal("player must stay in live game room")
	}
}

func TestGameOverAllowsLeaveCreateJoin(t *testing.T) {
	// leave_room：非房主可离开，剩下的人仍看到完整结算画面
	_, f := newRoomWithPlayers(t, 5)
	startGameWS(t, f.conns)
	markGameOver(t, f.code)
	f.conns[0].WaitFor("host sees game_over", 3*time.Second, func(st map[string]any) bool {
		return gameMap(st) != nil && gameMap(st)["phase"] == "game_over"
	})
	f.conns[2].send(map[string]any{"type": "leave_room"})
	f.conns[2].WaitFor("left after game over", 3*time.Second, func(st map[string]any) bool { return st["room"] == nil })
	st := f.conns[3].WaitFor("remaining sees full result", 3*time.Second, func(st map[string]any) bool {
		g := gameMap(st)
		return g != nil && g["phase"] == "game_over"
	})
	if len(gameMap(st)["all_roles"].([]any)) != 5 {
		t.Fatal("result screen should keep all 5 game players")
	}
	if roomPlayerCount(t, f.code) != 4 {
		t.Fatal("leaver must be removed from room_players")
	}

	// HTTP 建房：自动退出已结束房间
	newCode := f.users[1].mustCreate("")
	if newCode == "" || newCode == f.code {
		t.Fatal("expected a new room code")
	}
	// HTTP 进房：加入他人新房
	otherCode := newTestUser(t, f.ts.URL, "另一房主").mustCreate("")
	if st := f.users[3].joinStatus(otherCode, ""); st != http.StatusOK {
		t.Fatalf("join after game_over status = %d, want 200", st)
	}
	if n := roomPlayerCount(t, f.code); n != 2 {
		t.Fatalf("old room remaining = %d, want 2", n)
	}
}

func TestGameOverHostLeavesAndBackToLobby(t *testing.T) {
	_, f := newRoomWithPlayers(t, 6)
	startGameWS(t, f.conns)
	markGameOver(t, f.code)

	// 房主离开：房主移交给座位最前的剩余玩家，剩余 5 人仍看到结算
	f.conns[0].send(map[string]any{"type": "leave_room"})
	f.conns[0].WaitFor("old host left", 3*time.Second, func(st map[string]any) bool { return st["room"] == nil })
	newHostID := f.users[1].id
	f.conns[1].WaitFor("new host and result intact", 3*time.Second, func(st map[string]any) bool {
		r, ok := st["room"].(map[string]any)
		return ok && r["host_id"] == newHostID && gameMap(st) != nil && gameMap(st)["phase"] == "game_over"
	})

	// 新房主 back_to_lobby 后大厅可正常开局
	f.conns[1].send(map[string]any{"type": "back_to_lobby"})
	for _, w := range f.conns[1:] {
		w.WaitFor("back to lobby", 3*time.Second, func(st map[string]any) bool {
			return st["room"] != nil && st["room"].(map[string]any)["status"] == "lobby" && st["game"] == nil
		})
	}
	startGameWS(t, f.conns[1:])

	// 再来一局结束后，最后一人离开会关闭房间
	markGameOver(t, f.code)
	for _, w := range f.conns[1:5] {
		w.send(map[string]any{"type": "leave_room"})
		w.WaitFor("left", 3*time.Second, func(st map[string]any) bool { return st["room"] == nil })
	}
	f.conns[5].send(map[string]any{"type": "leave_room"})
	f.conns[5].WaitFor("last left", 3*time.Second, func(st map[string]any) bool { return st["room"] == nil })
	var status string
	if err := testPool.QueryRow(context.Background(), `SELECT status FROM rooms WHERE code=$1`, f.code).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "closed" {
		t.Fatalf("room status = %s, want closed", status)
	}
}

func TestUpdateSettingsPartialMerge(t *testing.T) {
	_, f := newRoomWithPlayers(t, 1)
	hw := f.conns[0]

	// 两个局部更新背靠背发送，都应保留
	hw.send(map[string]any{"type": "update_settings", "mordred": true})
	hw.send(map[string]any{"type": "update_settings", "lady": true})
	hw.WaitFor("both toggles stick", 3*time.Second, func(st map[string]any) bool {
		if st["room"] == nil {
			return false
		}
		s := st["room"].(map[string]any)["settings"].(map[string]any)
		return s["mordred"] == true && s["lady"] == true
	})

	// 只改密码不动角色开关
	hw.send(map[string]any{"type": "update_settings", "password": "secret1"})
	hw.WaitFor("password-only keeps settings", 3*time.Second, func(st map[string]any) bool {
		if st["room"] == nil {
			return false
		}
		r := st["room"].(map[string]any)
		s := r["settings"].(map[string]any)
		return r["has_password"] == true && s["mordred"] == true && s["lady"] == true && s["oberon"] == false
	})

	// 全字段发送仍兼容
	hw.send(map[string]any{"type": "update_settings", "mordred": false, "oberon": true, "lady": false, "password": ""})
	hw.WaitFor("full update works", 3*time.Second, func(st map[string]any) bool {
		if st["room"] == nil {
			return false
		}
		r := st["room"].(map[string]any)
		s := r["settings"].(map[string]any)
		return r["has_password"] == false && s["mordred"] == false && s["oberon"] == true && s["lady"] == false
	})
}

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"avalon/internal/store"
	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5/pgxpool"
)

var testPool *pgxpool.Pool

func TestMain(m *testing.M) {
	ctx := context.Background()
	baseURL := os.Getenv("TEST_DATABASE_URL")
	if baseURL == "" {
		baseURL = "postgres://avalon:avalon_local_password@localhost:5432/postgres?sslmode=disable"
	}
	admin, err := pgxpool.New(ctx, baseURL)
	if err != nil {
		fmt.Println("invalid test database url:", err)
		os.Exit(1)
	}
	if err := admin.Ping(ctx); err != nil {
		if os.Getenv("SKIP_DB_TESTS") == "1" {
			fmt.Println("skip server tests (SKIP_DB_TESTS=1):", err)
			os.Exit(0)
		}
		fmt.Println("server tests need PostgreSQL (docker compose up -d postgres), or set SKIP_DB_TESTS=1:", err)
		os.Exit(1)
	}
	_, _ = admin.Exec(ctx, `CREATE DATABASE avalon_test`)
	admin.Close()

	u, _ := url.Parse(baseURL)
	u.Path = "/avalon_test"
	pool, err := store.Connect(ctx, u.String())
	if err != nil {
		fmt.Println("connect avalon_test failed:", err)
		os.Exit(1)
	}
	if err := store.Migrate(ctx, pool); err != nil {
		fmt.Println("migrate avalon_test failed:", err)
		os.Exit(1)
	}
	testPool = pool
	code := m.Run()
	pool.Close()
	os.Exit(code)
}

type tcUser struct {
	t      *testing.T
	raw    string
	id     string
	client *http.Client
	base   string
}

func newTestUser(t *testing.T, base, nick string) *tcUser {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	hc := &http.Client{Jar: jar}
	u := &tcUser{t: t, client: hc, base: base}
	resp := u.post("/api/session", fmt.Sprintf(`{"nickname":%q,"avatar":"🦊"}`, nick))
	var body struct {
		User AuthUser `json:"user"`
	}
	decodeBody(t, resp, &body)
	u.id = body.User.ID
	// 取出原始 Cookie 供 WebSocket 握手使用
	for _, ck := range jar.Cookies(mustParseURL(base)) {
		if ck.Name == SessionCookie {
			u.raw = ck.Value
		}
	}
	if u.raw == "" {
		t.Fatal("session cookie not set")
	}
	return u
}

func mustParseURL(s string) *url.URL {
	u, _ := url.Parse(s)
	return u
}

func (u *tcUser) post(path, body string) *http.Response {
	resp, err := u.client.Post(u.base+path, "application/json", strings.NewReader(body))
	if err != nil {
		u.t.Fatalf("POST %s: %v", path, err)
	}
	return resp
}

func decodeBody(t *testing.T, resp *http.Response, v any) {
	t.Helper()
	defer resp.Body.Close()
	if err := json.NewDecoder(resp.Body).Decode(v); err != nil {
		t.Fatalf("decode response (status %d): %v", resp.StatusCode, err)
	}
}

func (u *tcUser) wsDial(t *testing.T, base string) *wsTestConn {
	t.Helper()
	conn := u.wsDialNoRead(t, base)
	wc := &wsTestConn{t: t, conn: conn, states: make(chan map[string]any, 64), errs: make(chan string, 32), done: make(chan struct{})}
	go wc.pump()
	return wc
}

func (u *tcUser) wsDialNoRead(t *testing.T, base string) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(base, "http") + "/ws"
	hdr := http.Header{}
	hdr.Set("Cookie", SessionCookie+"="+u.raw)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: hdr})
	if err != nil {
		t.Fatalf("ws dial for %s: %v", u.id, err)
	}
	return conn
}

type wsTestConn struct {
	t      *testing.T
	conn   *websocket.Conn
	states chan map[string]any
	errs   chan string
	done   chan struct{}
	mu     sync.Mutex
	last   map[string]any
}

func (w *wsTestConn) pump() {
	defer close(w.done)
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		_, b, err := w.conn.Read(ctx)
		cancel()
		if err != nil {
			return
		}
		var msg struct {
			Type    string         `json:"type"`
			Data    map[string]any `json:"data"`
			Message string         `json:"message"`
		}
		if json.Unmarshal(b, &msg) != nil {
			continue
		}
		if msg.Type == "state" {
			w.mu.Lock()
			w.last = msg.Data
			w.mu.Unlock()
			select {
			case w.states <- msg.Data:
			default:
			}
		} else if msg.Type == "error" {
			select {
			case w.errs <- msg.Message:
			default:
			}
		}
	}
}

func (w *wsTestConn) close() {
	_ = w.conn.Close(websocket.StatusNormalClosure, "test done")
	<-w.done
}

func (w *wsTestConn) send(v any) {
	b, _ := json.Marshal(v)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := w.conn.Write(ctx, websocket.MessageText, b); err != nil {
		w.t.Fatalf("ws write: %v", err)
	}
}

func (w *wsTestConn) Latest() map[string]any {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.last
}

// WaitFor 只看最新状态：队列里可能还留着上一局的旧状态，拿来匹配会误以为新操作已生效。
func (w *wsTestConn) WaitFor(desc string, timeout time.Duration, pred func(map[string]any) bool) map[string]any {
	deadline := time.After(timeout)
	for {
		if cur := w.Latest(); cur != nil && pred(cur) {
			return cur
		}
		select {
		case <-deadline:
			w.t.Fatalf("timeout waiting for %s (last=%v)", desc, summarizeState(w.Latest()))
		default:
		}
		select {
		case <-w.states: // 只当作“有新状态”的唤醒信号，回到循环开头检查最新状态
		case <-time.After(30 * time.Millisecond):
		}
	}
}

func summarizeState(s map[string]any) string {
	if s == nil {
		return "nil"
	}
	b, _ := json.Marshal(s)
	if len(b) > 500 {
		b = b[:500]
	}
	return string(b)
}

func gameMap(s map[string]any) map[string]any {
	if s == nil || s["game"] == nil {
		return nil
	}
	return s["game"].(map[string]any)
}

func TestSessionCookieSecurityAndHashOnly(t *testing.T) {
	srv := New(testPool, Config{})
	ts := httptest.NewServer(srv.Router())
	defer ts.Close()

	resp, err := http.Post(ts.URL+"/api/session", "application/json", strings.NewReader(`{"nickname":"阿福","avatar":"🦉"}`))
	if err != nil {
		t.Fatal(err)
	}
	var setCookie string
	for _, ck := range resp.Header.Values("Set-Cookie") {
		if strings.Contains(ck, SessionCookie+"=") {
			setCookie = ck
		}
	}
	resp.Body.Close()
	if !strings.Contains(strings.ToLower(setCookie), "httponly") {
		t.Fatalf("session cookie must be HttpOnly, got %s", setCookie)
	}
	parts := strings.Split(strings.Split(setCookie, ";")[0], "=")
	rawCookie := parts[1]

	var dbHash string
	if err := testPool.QueryRow(context.Background(), `SELECT secret_hash FROM users WHERE id=(SELECT id FROM users WHERE secret_hash=$1)`, hashSecret(rawCookie)).Scan(&dbHash); err != nil {
		t.Fatalf("query secret_hash: %v", err)
	}
	if dbHash != hashSecret(rawCookie) || len(dbHash) != 64 || strings.Contains(dbHash, rawCookie) {
		t.Fatalf("database must store hash only, got %q raw %q", dbHash, rawCookie)
	}
}

func TestRoomPasswordRateLimitAndRejoin(t *testing.T) {
	srv := New(testPool, Config{HostTimeout: time.Hour})
	ts := httptest.NewServer(srv.Router())
	defer ts.Close()

	host := newTestUser(t, ts.URL, "房主")
	g1, err := host.createRoomHTTP("pw123")
	if err != nil || len(g1) != 4 {
		t.Fatalf("create room code=%s err=%v", g1, err)
	}
	attacker := newTestUser(t, ts.URL, "试错者")
	// 前 5 次密码错误应 403
	for i := 0; i < 5; i++ {
		r := attacker.post("/api/rooms/"+g1+"/join", `{"password":"wrong"}`)
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("attempt %d expected 403, got %d", i+1, r.StatusCode)
		}
		r.Body.Close()
	}
	// 第 6 次触发短暂限制 429，即使密码正确也先拒绝
	r := attacker.post("/api/rooms/"+g1+"/join", `{"password":"pw123"}`)
	if r.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after repeated wrong passwords, got %d", r.StatusCode)
	}
	r.Body.Close()

	bob := newTestUser(t, ts.URL, "阿宝")
	r2 := bob.post("/api/rooms/"+g1+"/join", `{"password":"wrong"}`)
	if r2.StatusCode != http.StatusForbidden {
		t.Fatalf("bob wrong password expected 403, got %d", r2.StatusCode)
	}
	r2.Body.Close()
	r3 := bob.post("/api/rooms/"+g1+"/join", `{"password":"pw123"}`)
	if r3.StatusCode != 200 {
		t.Fatalf("bob correct password expected 200, got %d", r3.StatusCode)
	}
	r3.Body.Close()

	// Bob 建立 WS 后断开重连，GET /api/me 与座位保持一致
	w1 := bob.wsDial(t, ts.URL)
	st1 := w1.WaitFor("bob in room", 3*time.Second, func(s map[string]any) bool { return s["room"] != nil })
	seat1 := selfSeat(st1, bob.id)
	w1.close()

	// 模拟换连接（刷新）后还是同一玩家同一座位
	w2 := bob.wsDial(t, ts.URL)
	st2 := w2.WaitFor("bob back in room", 3*time.Second, func(s map[string]any) bool { return s["room"] != nil })
	if selfSeat(st2, bob.id) != seat1 {
		t.Fatalf("seat changed after reconnect: %v -> %v", seat1, selfSeat(st2, bob.id))
	}
	w2.close()

	meResp, _ := bob.client.Get(ts.URL + "/api/me")
	var meBody struct {
		User     AuthUser `json:"user"`
		RoomCode string   `json:"room_code"`
	}
	decodeBody(t, meResp, &meBody)
	if meBody.User.ID != bob.id || meBody.RoomCode != g1 {
		t.Fatalf("/api/me auto return mismatch: %+v", meBody)
	}
}

func (u *tcUser) createRoomHTTP(pw string) (string, error) {
	b, _ := json.Marshal(map[string]string{"password": pw})
	r, err := u.client.Post(u.base+"/api/rooms", "application/json", strings.NewReader(string(b)))
	if err != nil {
		return "", err
	}
	defer r.Body.Close()
	var out struct {
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	_ = json.NewDecoder(r.Body).Decode(&out)
	if out.Code == "" {
		return "", fmt.Errorf("create room failed: %s", out.Error)
	}
	return out.Code, nil
}

func selfSeat(s map[string]any, uid string) int {
	room := s["room"].(map[string]any)
	for _, p := range room["players"].([]any) {
		pm := p.(map[string]any)
		if pm["id"] == uid {
			return int(pm["seat"].(float64))
		}
	}
	return -1
}

func TestDefaultHostTimeoutIs30Seconds(t *testing.T) {
	s := New(testPool, Config{})
	if s.cfg.HostTimeout != 30*time.Second {
		t.Fatalf("default host timeout must be 30s, got %v", s.cfg.HostTimeout)
	}
}

func TestHostOfflineTimeoutTransferAndAbort(t *testing.T) {
	// 机制验证用缩短的超时，默认 30s 由上方测试断言，E2E 再做真实 30 秒验证
	srv := New(testPool, Config{HostTimeout: 500 * time.Millisecond})
	ts := httptest.NewServer(srv.Router())
	defer ts.Close()

	host := newTestUser(t, ts.URL, "老王")
	code, err := host.createRoomHTTP("")
	if err != nil {
		t.Fatal(err)
	}
	b1 := newTestUser(t, ts.URL, "小一")
	b2 := newTestUser(t, ts.URL, "小二")
	for _, u := range []*tcUser{b1, b2} {
		r := u.post("/api/rooms/"+code+"/join", `{}`)
		if r.StatusCode != 200 {
			t.Fatalf("join failed status %d", r.StatusCode)
		}
		r.Body.Close()
	}

	hw := host.wsDial(t, ts.URL)
	b1w := b1.wsDial(t, ts.URL)
	b2w := b2.wsDial(t, ts.URL)
	defer b1w.close()
	defer b2w.close()

	b1w.WaitFor("3 players in lobby", 3*time.Second, func(s map[string]any) bool {
		if s["room"] == nil {
			return false
		}
		return len(s["room"].(map[string]any)["players"].([]any)) == 3
	})

	// 调顺序：把座位改成 [b2, host, b1] -> 验证房主排座与顺时针顺序
	b2ID, b1ID := b2.id, b1.id
	hw.send(map[string]any{"type": "reorder_seats", "user_ids": []string{b2ID, host.id, b1ID}})
	b1w.WaitFor("reordered", 3*time.Second, func(s map[string]any) bool {
		if s["room"] == nil {
			return false
		}
		return selfSeat(s, b2.id) == 1
	})

	hw.close() // 房主掉线
	// 超时前不能转移
	time.Sleep(150 * time.Millisecond)
	early := b1w.Latest()["room"].(map[string]any)
	if early["host_id"] != host.id {
		t.Fatalf("host should not transfer before timeout, got %v", early["host_id"])
	}
	// 超时后转给顺时针下一个在线玩家（座位顺序 [b2(1), host(2), b1(3)]，host 顺时针下一个是座位3 的 b1）
	st := b1w.WaitFor("host transferred after timeout", 3*time.Second, func(s map[string]any) bool {
		if s["room"] == nil {
			return false
		}
		return s["room"].(map[string]any)["host_id"] == b1.id
	})
	_ = st

	// 原房主回来后仍在房间，但不拿回房主
	hw2 := host.wsDial(t, ts.URL)
	defer hw2.close()
	hw2.WaitFor("old host rejoined without reclaim", 3*time.Second, func(s map[string]any) bool {
		if s["room"] == nil {
			return false
		}
		rm := s["room"].(map[string]any)
		return rm["host_id"] == b1.id && selfSeat(s, host.id) == 2
	})
}

func TestTenConcurrentVotesRestartContinuationAndIsolation(t *testing.T) {
	srv1 := New(testPool, Config{HostTimeout: 30 * time.Second})
	ts1 := httptest.NewServer(srv1.Router())

	users := make([]*tcUser, 10)
	for i := 0; i < 10; i++ {
		users[i] = newTestUser(t, ts1.URL, fmt.Sprintf("玩家%d", i+1))
	}
	code, err := users[0].createRoomHTTP("")
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i < 10; i++ {
		r := users[i].post("/api/rooms/"+code+"/join", `{}`)
		if r.StatusCode != 200 {
			t.Fatalf("player %d join failed: %d", i, r.StatusCode)
		}
		r.Body.Close()
	}

	// 满 10 人且未开局 -> 第 11 人不能进
	extra := newTestUser(t, ts1.URL, "第11人")
	rExtra := extra.post("/api/rooms/"+code+"/join", `{}`)
	if rExtra.StatusCode == 200 {
		t.Fatal("11th player must be rejected")
	}
	rExtra.Body.Close()

	wsConns := make([]*wsTestConn, 10)
	for i := 0; i < 10; i++ {
		wsConns[i] = users[i].wsDial(t, ts1.URL)
	}

	// 开启湖中仙女 + 莫德雷德
	wsConns[0].send(map[string]any{"type": "update_settings", "mordred": true, "lady": true})
	wsConns[0].WaitFor("settings synced", 3*time.Second, func(s map[string]any) bool {
		if s["room"] == nil {
			return false
		}
		st := s["room"].(map[string]any)["settings"].(map[string]any)
		return st["mordred"] == true && st["lady"] == true
	})
	wsConns[0].send(map[string]any{"type": "start_game"})
	for i := 0; i < 10; i++ {
		wsConns[i].WaitFor("role_reveal phase", 5*time.Second, func(s map[string]any) bool {
			g := gameMap(s)
			return g != nil && g["phase"] == "role_reveal"
		})
	}

	// 给所有玩家发 confirm_role
	for i := 0; i < 10; i++ {
		wsConns[i].send(map[string]any{"type": "confirm_role"})
	}
	// 校验好人忠臣/梅林视野下 WS 原始 JSON 不泄露他人身份字段
	for i := 0; i < 10; i++ {
		st := wsConns[i].WaitFor("propose phase after all confirm", 5*time.Second, func(s map[string]any) bool {
			g := gameMap(s)
			return g != nil && g["phase"] == "propose"
		})
		raw, _ := json.Marshal(st)
		// 只应出现 1 次 '"role":'（即自己的 my_role），不能出现在 players 或其他位置
		if cnt := strings.Count(string(raw), `"role":`); cnt != 1 {
			t.Fatalf("state leaked extra role fields (count=%d) for viewer %d", cnt, i)
		}
	}

	// 由当前队长组队
	leaderID := gameMap(wsConns[0].Latest())["leader_id"].(string)
	leaderIdx := -1
	teamIDs := []string{}
	for i := 0; i < 10; i++ {
		if users[i].id == leaderID {
			leaderIdx = i
		}
	}
	// 取前 team_size 个座位成员
	teamSize := int(gameMap(wsConns[0].Latest())["team_size"].(float64))
	playersList := gameMap(wsConns[0].Latest())["players"].([]any)
	for j := 0; j < teamSize; j++ {
		teamIDs = append(teamIDs, playersList[j].(map[string]any)["id"].(string))
	}
	wsConns[leaderIdx].send(map[string]any{"type": "propose_team", "member_ids": teamIDs})
	for i := 0; i < 10; i++ {
		wsConns[i].WaitFor("vote phase", 5*time.Second, func(s map[string]any) bool {
			g := gameMap(s)
			return g != nil && g["phase"] == "vote"
		})
	}

	// 10 个连接同时并发投赞成票，并各多发 1 次重复投票测试幂等与主键保护
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			wsConns[idx].send(map[string]any{"type": "vote_team", "approve": true})
			wsConns[idx].send(map[string]any{"type": "vote_team", "approve": false})
		}(i)
	}
	wg.Wait()

	for i := 0; i < 10; i++ {
		wsConns[i].WaitFor("quest phase after concurrent votes", 8*time.Second, func(s map[string]any) bool {
			g := gameMap(s)
			return g != nil && g["phase"] == "quest"
		})
	}
	// DB 里 team_votes 必须恰好 10 行（联合主键 + 事务行锁防重复）
	var voteRows int
	if err := testPool.QueryRow(context.Background(), `SELECT COUNT(*) FROM team_votes tv
		JOIN proposals p ON p.id=tv.proposal_id
		JOIN games g ON g.id=p.game_id
		JOIN rooms r ON r.current_game_id=g.id
		WHERE r.code=$1`, code).Scan(&voteRows); err != nil {
		t.Fatal(err)
	}
	if voteRows != 10 {
		t.Fatalf("expected exactly 10 team_votes rows despite concurrent duplicate clicks, got %d", voteRows)
	}

	// 模拟服务器重启：关掉旧 httptest 服务（所有 WS 断开），用同一个 DB 新建 Server 实例继续
	for i := 0; i < 10; i++ {
		_ = wsConns[i].conn.CloseNow() // 模拟进程重启导致的强制断连
	}
	ts1.Close()
	srv2 := New(testPool, Config{HostTimeout: 30 * time.Second})
	ts2 := httptest.NewServer(srv2.Router())
	defer ts2.Close()

	for i := 0; i < 10; i++ {
		wsConns[i] = users[i].wsDial(t, ts2.URL)
	}
	for i := 0; i < 10; i++ {
		st := wsConns[i].WaitFor("state restored after server restart", 5*time.Second, func(s map[string]any) bool {
			g := gameMap(s)
			return g != nil && g["phase"] == "quest"
		})
		g := gameMap(st)
		if int(g["round"].(float64)) != 1 {
			t.Fatalf("round changed after restart: %v", g["round"])
		}
	}

	// 重启后继续出任务牌直至本轮结算
	teamMembers := map[string]bool{}
	for _, id := range teamIDs {
		teamMembers[id] = true
	}
	for i := 0; i < 10; i++ {
		if teamMembers[users[i].id] {
			wsConns[i].send(map[string]any{"type": "play_quest_card", "success": true})
		}
	}
	for i := 0; i < 10; i++ {
		wsConns[i].WaitFor("round 2 after restart continuation", 8*time.Second, func(s map[string]any) bool {
			g := gameMap(s)
			return g != nil && g["round"] == float64(2) || (g != nil && g["phase"] == "game_over")
		})
	}

	// 房主作废本局回到大厅（新服务器实例上继续生效）
	wsConns[0].send(map[string]any{"type": "abort_game"})
	wsConns[5].WaitFor("back to lobby after abort", 5*time.Second, func(s map[string]any) bool {
		return s["room"] != nil && s["room"].(map[string]any)["status"] == "lobby"
	})
	for i := 0; i < 10; i++ {
		wsConns[i].close()
	}
}

package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func newTestServer(t *testing.T, cfg Config) (*Server, *httptest.Server) {
	t.Helper()
	s := New(testPool, cfg)
	ts := httptest.NewServer(s.Router())
	t.Cleanup(ts.Close)
	return s, ts
}

func TestAPIOnlyDomainDoesNotServeHTML(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html>web</html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	router := New(nil, Config{StaticDir: dir}).Router()

	for _, host := range []string{"api.nightdeal.kaiwen.dev", "api.nightdeal.kaiwen.dev:443"} {
		for _, path := range []string{"/", "/index.html", "/assets/app.js", "/some/page"} {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.Host = host
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)
			if w.Code != http.StatusNotFound {
				t.Fatalf("host=%s path=%s: got status %d, want 404", host, path, w.Code)
			}
		}
	}

	for _, host := range []string{"nightdeal.kaiwen.dev", "127.0.0.1:8080"} {
		req := httptest.NewRequest(http.MethodGet, "/some/page", nil)
		req.Host = host
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "<html>web</html>") {
			t.Fatalf("web host %s should still serve SPA, got %d %s", host, w.Code, w.Body.String())
		}
	}
}

func (u *tcUser) mustCreate(pw string) string {
	u.t.Helper()
	code, err := u.createRoomHTTP(pw)
	if err != nil {
		u.t.Fatal(err)
	}
	return code
}

func (u *tcUser) joinStatus(code, pw string) int {
	r := u.post("/api/rooms/"+code+"/join", fmt.Sprintf(`{"password":%q}`, pw))
	r.Body.Close()
	return r.StatusCode
}

func hostIs(id string) func(map[string]any) bool {
	return func(s map[string]any) bool {
		room, ok := s["room"].(map[string]any)
		return ok && room["host_id"] == id
	}
}

func TestHostTransferAfterServerRestart(t *testing.T) {
	_, ts1 := newTestServer(t, Config{HostTimeout: time.Hour})
	host, guest := newTestUser(t, ts1.URL, "房主"), newTestUser(t, ts1.URL, "客人")
	code := host.mustCreate("")
	guest.joinStatus(code, "")
	ts1.Close()

	_, ts2 := newTestServer(t, Config{HostTimeout: 300 * time.Millisecond})
	w := guest.wsDial(t, ts2.URL)
	defer w.close()
	w.WaitFor("still original host", time.Second, hostIs(host.id))
	w.WaitFor("transfer after restart", 3*time.Second, hostIs(guest.id))
}

func TestHostTransferWhenNobodyWasOnlineAtTimeout(t *testing.T) {
	_, ts := newTestServer(t, Config{HostTimeout: 200 * time.Millisecond})
	host, guest := newTestUser(t, ts.URL, "房主"), newTestUser(t, ts.URL, "客人")
	code := host.mustCreate("")
	guest.joinStatus(code, "")
	hw, gw := host.wsDial(t, ts.URL), guest.wsDial(t, ts.URL)
	gw.close()
	hw.close()
	time.Sleep(600 * time.Millisecond)

	gw = guest.wsDial(t, ts.URL)
	defer gw.close()
	gw.WaitFor("transfer when guest returns", 3*time.Second, hostIs(guest.id))
}

// 不读取数据的客户端不会回应 pong，等价于手机断网后的半开连接。
func TestHalfOpenConnectionBecomesOffline(t *testing.T) {
	s, ts := newTestServer(t, Config{HostTimeout: time.Hour, PingInterval: 100 * time.Millisecond, PingTimeout: 200 * time.Millisecond})
	dead, alive := newTestUser(t, ts.URL, "断网"), newTestUser(t, ts.URL, "正常")
	dead.mustCreate("")
	aw := alive.wsDial(t, ts.URL)
	defer aw.close()
	conn := dead.wsDialNoRead(t, ts.URL)
	defer conn.CloseNow()
	if !s.isUserOnline(dead.id) {
		t.Fatal("should be online right after connecting")
	}
	deadline := time.Now().Add(3 * time.Second)
	for s.isUserOnline(dead.id) {
		if time.Now().After(deadline) {
			t.Fatal("half-open connection still considered online")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !s.isUserOnline(alive.id) {
		t.Fatal("responsive client must stay online")
	}
}

func TestConcurrentJoinsKeepSingleRoom(t *testing.T) {
	_, ts := newTestServer(t, Config{})
	c1, c2 := newTestUser(t, ts.URL, "甲").mustCreate(""), newTestUser(t, ts.URL, "乙").mustCreate("")
	for i := 0; i < 15; i++ {
		u := newTestUser(t, ts.URL, "串门")
		var wg sync.WaitGroup
		for _, c := range []string{c1, c2} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				u.joinStatus(c, "")
			}()
		}
		wg.Wait()
		var n int
		if err := testPool.QueryRow(context.Background(), `SELECT count(*) FROM room_players rp
			JOIN rooms r ON r.id=rp.room_id WHERE rp.user_id=$1 AND r.status<>'closed'`, u.id).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 1 {
			t.Fatalf("user must be in exactly 1 room, got %d", n)
		}
		newTestUserLeave(t, u.id)
	}
}

func newTestUserLeave(t *testing.T, id string) {
	t.Helper()
	if _, err := testPool.Exec(context.Background(), `DELETE FROM room_players WHERE user_id=$1`, id); err != nil {
		t.Fatal(err)
	}
}

func TestPasswordLimitBurstAndNewSessions(t *testing.T) {
	_, ts := newTestServer(t, Config{})
	code := newTestUser(t, ts.URL, "房主").mustCreate("pw")

	u := newTestUser(t, ts.URL, "并发")
	var mu sync.Mutex
	evaluated := 0
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if u.joinStatus(code, "bad") == http.StatusForbidden {
				mu.Lock()
				evaluated++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if evaluated != pwMaxPerUser {
		t.Fatalf("burst evaluated %d guesses, want %d", evaluated, pwMaxPerUser)
	}
	for i := 0; i < 6; i++ {
		v := newTestUser(t, ts.URL, "换号")
		for j := 0; j < 4; j++ {
			if v.joinStatus(code, "bad") == http.StatusForbidden {
				evaluated++
			}
		}
	}
	if evaluated != pwMaxPerIP {
		t.Fatalf("one IP evaluated %d guesses, want %d", evaluated, pwMaxPerIP)
	}
}

func TestSwitchingRoomNotifiesOldRoom(t *testing.T) {
	_, ts := newTestServer(t, Config{})
	host, mover := newTestUser(t, ts.URL, "房主"), newTestUser(t, ts.URL, "换房")
	code := host.mustCreate("")
	mover.joinStatus(code, "")
	w := host.wsDial(t, ts.URL)
	defer w.close()
	count := func(n int) func(map[string]any) bool {
		return func(s map[string]any) bool {
			room, ok := s["room"].(map[string]any)
			return ok && len(room["players"].([]any)) == n
		}
	}
	w.WaitFor("two players", 2*time.Second, count(2))
	mover.mustCreate("")
	w.WaitFor("old room notified", 2*time.Second, count(1))
}

func TestAvatarLengthLimited(t *testing.T) {
	_, ts := newTestServer(t, Config{})
	u := newTestUser(t, ts.URL, "头像")
	u.post("/api/session", `{"avatar":"`+strings.Repeat("A", 5000)+`"}`).Body.Close()
	var n int
	if err := testPool.QueryRow(context.Background(), `SELECT length(avatar) FROM users WHERE id=$1`, u.id).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 8 {
		t.Fatalf("avatar length = %d, want 8", n)
	}
}

func TestHealthAndProxyHeaders(t *testing.T) {
	// 默认不信任转发头；配置可信代理后 HTTPS 请求的 Cookie 带 Secure，且按真实客户端 IP 限流
	for _, trusted := range []bool{false, true} {
		cfg := Config{}
		if trusted {
			cfg.TrustedProxies = []string{"127.0.0.0/8", "::1/128"}
		}
		_, ts := newTestServer(t, cfg)
		r, err := http.Get(ts.URL + "/api/health")
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("health = %d", r.StatusCode)
		}

		req, _ := http.NewRequest("POST", ts.URL+"/api/session", strings.NewReader(`{"nickname":"代理"}`))
		req.Header.Set("X-Forwarded-Proto", "https")
		r, err = http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if got := r.Cookies()[0].Secure; got != trusted {
			t.Fatalf("trusted=%v: cookie Secure=%v", trusted, got)
		}

		code := newTestUser(t, ts.URL, "房主").mustCreate("pw")
		limited := false
		for i := 0; i < pwMaxPerIP+1; i++ {
			u := newTestUser(t, ts.URL, "客人")
			req, _ := http.NewRequest("POST", ts.URL+"/api/rooms/"+code+"/join", strings.NewReader(`{"password":"bad"}`))
			req.Header.Set("X-Forwarded-For", fmt.Sprintf("203.0.113.%d", i+1))
			r, err := u.client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			r.Body.Close()
			limited = limited || r.StatusCode == http.StatusTooManyRequests
		}
		if limited == trusted {
			t.Fatalf("trusted=%v: IP limited=%v", trusted, limited)
		}
	}
}

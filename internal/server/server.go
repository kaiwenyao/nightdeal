package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	SessionCookie = "avalon_session"
	// apiOnlyHost 是小程序专用的接口域名，只提供 /api 与 /ws，不返回网页静态文件或 SPA 页面。
	apiOnlyHost = "api.nightdeal.kaiwen.dev"
)

type Config struct {
	HostTimeout    time.Duration // 房主离线多久转移，默认 30s
	StaticDir      string        // 前端构建产物目录，默认 web/dist
	PingInterval   time.Duration // 服务端心跳间隔，默认 10s
	PingTimeout    time.Duration // 心跳无响应多久判定断线，默认 5s
	TrustedProxies []string      // 可信反向代理网段；为空表示直连，不信任任何转发头
}

type AuthUser struct {
	ID       string `json:"id"`
	Nickname string `json:"nickname"`
	Avatar   string `json:"avatar"`
}

type Server struct {
	pool       *pgxpool.Pool
	cfg        Config
	mu         sync.Mutex
	conns      map[string]map[*wsClient]bool // userID -> connections
	hostTimers map[string]*hostTimer         // roomID -> 房主离线计时
	pwFails    map[string][]time.Time        // 玩家或 IP -> 最近密码失败时间
	httpServer *http.Server
}

func New(pool *pgxpool.Pool, cfg Config) *Server {
	if cfg.HostTimeout <= 0 {
		cfg.HostTimeout = 30 * time.Second
	}
	if cfg.PingInterval <= 0 {
		cfg.PingInterval = 10 * time.Second
	}
	if cfg.PingTimeout <= 0 {
		cfg.PingTimeout = 5 * time.Second
	}
	if cfg.StaticDir == "" {
		cfg.StaticDir = "web/dist"
	}
	return &Server{
		pool:       pool,
		cfg:        cfg,
		conns:      map[string]map[*wsClient]bool{},
		hostTimers: map[string]*hostTimer{},
		pwFails:    map[string][]time.Time{},
	}
}

func (s *Server) Pool() *pgxpool.Pool { return s.pool }

func newID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return hex.EncodeToString(b[0:4]) + "-" + hex.EncodeToString(b[4:6]) + "-" + hex.EncodeToString(b[6:8]) + "-" + hex.EncodeToString(b[8:10]) + "-" + hex.EncodeToString(b[10:16])
}

func newRawSecret() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func hashSecret(raw string) string {
	h := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(h[:])
}

func (s *Server) setSessionCookie(c *gin.Context, raw string) {
	secure := c.Request.TLS != nil ||
		(len(s.cfg.TrustedProxies) > 0 && c.GetHeader("X-Forwarded-Proto") == "https")
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(SessionCookie, raw, 30*24*3600, "/", "", secure, true)
}

func jsonError(c *gin.Context, status int, msg string) {
	c.JSON(status, gin.H{"error": msg})
}

func (s *Server) userFromRequest(c *gin.Context) (*AuthUser, error) {
	raw, err := c.Cookie(SessionCookie)
	if err != nil || raw == "" {
		return nil, errors.New("未登录")
	}
	var u AuthUser
	err = s.pool.QueryRow(c.Request.Context(), `SELECT id, nickname, avatar FROM users WHERE secret_hash=$1`, hashSecret(raw)).
		Scan(&u.ID, &u.Nickname, &u.Avatar)
	if err != nil {
		return nil, errors.New("会话无效")
	}
	return &u, nil
}

func cleanNickname(s string) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) > 20 {
		r = r[:20]
	}
	return string(r)
}

func cleanAvatar(s string) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) > 8 {
		r = r[:8]
	}
	return string(r)
}

func (s *Server) roomCodeOfUser(ctx context.Context, userID string) (string, error) {
	var code string
	err := s.pool.QueryRow(ctx, `SELECT r.code FROM room_players rp
		JOIN rooms r ON r.id = rp.room_id
		WHERE rp.user_id=$1 AND r.status <> 'closed'`, userID).Scan(&code)
	if err != nil {
		return "", nil
	}
	return code, nil
}

var defaultAvatars = []string{"🦉", "🦊", "🦁", "🐺", "🦅", "🐉", "🦄", "🐯", "🐸", "🐼", "🦌", "🐺"}

func (s *Server) Router() *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	// 默认不信任 X-Forwarded-For，避免伪造 IP 绕过密码限流；放在反向代理后面时需配置可信网段
	if err := r.SetTrustedProxies(s.cfg.TrustedProxies); err != nil {
		log.Printf("invalid trusted proxies, ignoring: %v", err)
		s.cfg.TrustedProxies = nil
		_ = r.SetTrustedProxies(nil)
	}
	r.Use(gin.Recovery())
	r.Use(func(c *gin.Context) {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
	})

	r.GET("/api/health", s.handleHealth)
	r.POST("/api/session", s.handleCreateSession)
	r.GET("/api/me", s.handleGetMe)
	r.PATCH("/api/me", s.handlePatchMe)
	r.POST("/api/rooms", s.handleCreateRoom)
	r.POST("/api/rooms/:code/join", s.handleJoinRoom)
	r.GET("/ws", s.handleWS)

	r.NoRoute(func(c *gin.Context) {
		p := c.Request.URL.Path
		if strings.HasPrefix(p, "/api/") || p == "/ws" {
			c.Status(http.StatusNotFound)
			return
		}
		if host, _, _ := strings.Cut(c.Request.Host, ":"); strings.EqualFold(host, apiOnlyHost) {
			c.Status(http.StatusNotFound)
			return
		}
		clean := filepath.Clean(strings.TrimPrefix(p, "/"))
		if clean != "." && !strings.HasPrefix(clean, "..") {
			full := filepath.Join(s.cfg.StaticDir, clean)
			if st, err := os.Stat(full); err == nil && !st.IsDir() {
				c.File(full)
				return
			}
		}
		index := filepath.Join(s.cfg.StaticDir, "index.html")
		if _, err := os.Stat(index); err != nil {
			c.Data(http.StatusOK, "text/plain; charset=utf-8", []byte("Avalon server running. Frontend build not found at "+s.cfg.StaticDir))
			return
		}
		c.File(index)
	})
	return r
}

// handleHealth 供容器与 K8s 就绪探针使用，数据库不可用时返回 503。
func (s *Server) handleHealth(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), 3*time.Second)
	defer cancel()
	if err := s.pool.Ping(ctx); err != nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"status": "error"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok"})
}

func (s *Server) handleCreateSession(c *gin.Context) {
	var req struct {
		Nickname string `json:"nickname"`
		Avatar   string `json:"avatar"`
	}
	_ = c.ShouldBindJSON(&req)
	ctx := c.Request.Context()

	// 已有有效 Cookie：更新资料并复用原玩家，避免刷新重复建号
	if raw, err := c.Cookie(SessionCookie); err == nil && raw != "" {
		var uid string
		err = s.pool.QueryRow(ctx, `SELECT id FROM users WHERE secret_hash=$1`, hashSecret(raw)).Scan(&uid)
		if err == nil {
			nick := cleanNickname(req.Nickname)
			av := cleanAvatar(req.Avatar)
			if nick != "" || av != "" {
				_, err = s.pool.Exec(ctx, `UPDATE users SET
					nickname = CASE WHEN $2='' THEN nickname ELSE $2 END,
					avatar = CASE WHEN $3='' THEN avatar ELSE $3 END
					WHERE id=$1`, uid, nick, av)
				if err != nil {
					jsonError(c, 500, "更新资料失败")
					return
				}
			}
			u := &AuthUser{ID: uid}
			_ = s.pool.QueryRow(ctx, `SELECT nickname, avatar FROM users WHERE id=$1`, uid).Scan(&u.Nickname, &u.Avatar)
			code, _ := s.roomCodeOfUser(ctx, uid)
			s.broadcastUserIfInRoom(ctx, uid)
			c.JSON(200, gin.H{"user": u, "room_code": code})
			return
		}
	}

	nick := cleanNickname(req.Nickname)
	if nick == "" {
		nick = "旅人" + strings.ToUpper(newID()[:4])
	}
	av := cleanAvatar(req.Avatar)
	if av == "" {
		av = defaultAvatars[0]
	}
	raw := newRawSecret()
	u := &AuthUser{ID: newID(), Nickname: nick, Avatar: av}
	if _, err := s.pool.Exec(ctx, `INSERT INTO users (id, secret_hash, nickname, avatar) VALUES ($1,$2,$3,$4)`,
		u.ID, hashSecret(raw), u.Nickname, u.Avatar); err != nil {
		log.Printf("create user: %v", err)
		jsonError(c, 500, "创建玩家失败")
		return
	}
	s.setSessionCookie(c, raw)
	c.JSON(200, gin.H{"user": u, "room_code": ""})
}

func (s *Server) handleGetMe(c *gin.Context) {
	u, err := s.userFromRequest(c)
	if err != nil {
		jsonError(c, http.StatusUnauthorized, "尚未进入")
		return
	}
	_, _ = s.pool.Exec(c.Request.Context(), `UPDATE users SET last_seen_at=now() WHERE id=$1`, u.ID)
	code, _ := s.roomCodeOfUser(c.Request.Context(), u.ID)
	c.JSON(200, gin.H{"user": u, "room_code": code})
}

func (s *Server) handlePatchMe(c *gin.Context) {
	u, err := s.userFromRequest(c)
	if err != nil {
		jsonError(c, http.StatusUnauthorized, "尚未进入")
		return
	}
	var req struct {
		Nickname string `json:"nickname"`
		Avatar   string `json:"avatar"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		jsonError(c, 400, "请求格式错误")
		return
	}
	nick := cleanNickname(req.Nickname)
	av := cleanAvatar(req.Avatar)
	if nick == "" && av == "" {
		c.JSON(200, gin.H{"user": u})
		return
	}
	_, err = s.pool.Exec(c.Request.Context(), `UPDATE users SET
		nickname = CASE WHEN $2='' THEN nickname ELSE $2 END,
		avatar = CASE WHEN $3='' THEN avatar ELSE $3 END
		WHERE id=$1`, u.ID, nick, av)
	if err != nil {
		jsonError(c, 500, "保存失败")
		return
	}
	_ = s.pool.QueryRow(c.Request.Context(), `SELECT nickname, avatar FROM users WHERE id=$1`, u.ID).Scan(&u.Nickname, &u.Avatar)
	s.broadcastUserIfInRoom(c.Request.Context(), u.ID)
	c.JSON(200, gin.H{"user": u})
}

// originAllowed 校验 WebSocket 同源或本机开发来源。
func originAllowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	host := u.Hostname()
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	return false
}

// 供房间/WS 代码使用的查询辅助

func (s *Server) getUserRoomTx(ctx context.Context, tx pgx.Tx, userID string) (roomID string, err error) {
	err = tx.QueryRow(ctx, `SELECT r.id FROM rooms r
		JOIN room_players rp ON rp.room_id = r.id
		WHERE rp.user_id=$1 AND r.status <> 'closed'`, userID).Scan(&roomID)
	return roomID, err
}

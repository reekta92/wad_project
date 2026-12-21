package api

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/reekta92/wad_project/backend/internal/config"
)

func findCookie(resp *http.Response, name string) *http.Cookie {
	for _, cookie := range resp.Cookies() {
		if cookie.Name == name {
			return cookie
		}
	}
	return nil
}

func TestSessionRequiresVerifiedIdentityAndRejectsHTML(t *testing.T) {
	app := New(config.Config{Issuer: "https://identity.example/realms/exams", StaticDir: t.TempDir()}, nil)
	post := httptest.NewRequest("POST", sessionCookiePath, strings.NewReader(`{"refresh_token":"refresh-1"}`))
	post.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(post)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 401 || findCookie(resp, sessionCookieName) != nil {
		t.Fatalf("unauthenticated session save was not rejected: %d", resp.StatusCode)
	}

	guest, err := app.Test(httptest.NewRequest("GET", sessionCookiePath, nil))
	if err != nil {
		t.Fatal(err)
	}
	guest.Body.Close()
	if guest.StatusCode != 204 || guest.Header.Get("Cache-Control") != "no-store" || findCookie(guest, sessionCookieName) != nil {
		t.Fatalf("unexpected guest session response: %d", guest.StatusCode)
	}

	badAccept := httptest.NewRequest("GET", sessionCookiePath, nil)
	badAccept.Header.Set("Accept", "text/html")
	notAcceptable, err := app.Test(badAccept)
	if err != nil {
		t.Fatal(err)
	}
	notAcceptable.Body.Close()
	if notAcceptable.StatusCode != 406 {
		t.Fatalf("expected 406 for text/html, got %d", notAcceptable.StatusCode)
	}
}

func TestSessionCookieLifecycleRotationExpiryAndClear(t *testing.T) {
	app := fiber.New(fiber.Config{ErrorHandler: respondError})
	now := time.Date(2026, 11, 2, 9, 0, 0, 0, time.UTC)
	sessions := newSessionStore()
	sessions.now = func() time.Time { return now }
	verify := func(c *fiber.Ctx) error {
		c.Set("Cache-Control", "no-store")
		if !strings.HasPrefix(c.Get("Authorization"), "Bearer ") {
			return fiber.NewError(401, "Sign in to access this resource.")
		}
		return c.Next()
	}
	registerSessionRoutes(app, verify, sessions)

	save := func(token, body string, cookie *http.Cookie) *http.Response {
		req := httptest.NewRequest("POST", sessionCookiePath, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		resp, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	resp := save("access-1", `{"refresh_token":"refresh-1","id_token":"id-1"}`, nil)
	resp.Body.Close()
	if resp.StatusCode != 204 || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("session save failed: %d", resp.StatusCode)
	}
	first := findCookie(resp, sessionCookieName)
	if first == nil || first.Value == "" || first.Path != sessionCookiePath || !first.HttpOnly || !first.Secure || first.SameSite != http.SameSiteStrictMode || first.MaxAge != int(sessionIdleTTL.Seconds()) {
		t.Fatalf("unexpected session cookie attributes: %+v", first)
	}

	restore := httptest.NewRequest("GET", sessionCookiePath, nil)
	restore.AddCookie(first)
	got, err := app.Test(restore)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]string
	if err := json.NewDecoder(got.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	got.Body.Close()
	if got.StatusCode != 200 || got.Header.Get("Cache-Control") != "no-store" || payload["token"] != "access-1" || payload["refresh_token"] != "refresh-1" || payload["id_token"] != "id-1" {
		t.Fatalf("unexpected restored session: %d %+v", got.StatusCode, payload)
	}

	rotatedResp := save("access-2", `{"refresh_token":"refresh-2","id_token":"id-2"}`, first)
	rotatedResp.Body.Close()
	second := findCookie(rotatedResp, sessionCookieName)
	if rotatedResp.StatusCode != 204 || second == nil || second.Value == "" || second.Value == first.Value {
		t.Fatalf("expected rotated session cookie, got %+v", second)
	}

	staleReq := httptest.NewRequest("GET", sessionCookiePath, nil)
	staleReq.AddCookie(first)
	staleResp, err := app.Test(staleReq)
	if err != nil {
		t.Fatal(err)
	}
	staleResp.Body.Close()
	cleared := findCookie(staleResp, sessionCookieName)
	if staleResp.StatusCode != 204 || cleared == nil || cleared.Value != "" {
		t.Fatalf("stale session should be cleared: %d %+v", staleResp.StatusCode, cleared)
	}

	now = now.Add(sessionIdleTTL + time.Second)
	expiredReq := httptest.NewRequest("GET", sessionCookiePath, nil)
	expiredReq.AddCookie(second)
	expiredResp, err := app.Test(expiredReq)
	if err != nil {
		t.Fatal(err)
	}
	expiredResp.Body.Close()
	if expiredResp.StatusCode != 204 || findCookie(expiredResp, sessionCookieName) == nil {
		t.Fatalf("expired session was not cleared: %d", expiredResp.StatusCode)
	}

	activeResp := save("access-3", `{"refresh_token":"refresh-3"}`, nil)
	activeResp.Body.Close()
	third := findCookie(activeResp, sessionCookieName)

	delReq := httptest.NewRequest("DELETE", sessionCookiePath, nil)
	delReq.AddCookie(third)
	delResp, err := app.Test(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delResp.Body.Close()
	deleted := findCookie(delResp, sessionCookieName)
	if delResp.StatusCode != 204 || delResp.Header.Get("Cache-Control") != "no-store" || deleted == nil || deleted.Value != "" || !deleted.HttpOnly || !deleted.Secure || deleted.SameSite != http.SameSiteStrictMode {
		t.Fatalf("delete did not clear secure cookie: %d %+v", delResp.StatusCode, deleted)
	}

	afterDel := httptest.NewRequest("GET", sessionCookiePath, nil)
	afterDel.AddCookie(third)
	afterResp, err := app.Test(afterDel)
	if err != nil {
		t.Fatal(err)
	}
	afterResp.Body.Close()
	if afterResp.StatusCode != 204 {
		t.Fatalf("deleted session remained readable: %d", afterResp.StatusCode)
	}
}

func TestSessionValidationCapacityAndConcurrency(t *testing.T) {
	app := fiber.New(fiber.Config{ErrorHandler: respondError})
	sessions := newSessionStore()
	sessions.limit = 2
	verify := func(c *fiber.Ctx) error {
		c.Set("Cache-Control", "no-store")
		return c.Next()
	}
	registerSessionRoutes(app, verify, sessions)

	for _, tc := range []struct {
		contentType string
		body        string
		status      int
	}{
		{"text/plain", `{"refresh_token":"ok"}`, 415},
		{"application/json", `{}`, 400},
		{"application/json", `{"refresh_token":"has space"}`, 400},
		{"application/json", `{"refresh_token":"ok","id_token":"bad\nline"}`, 400},
		{"application/json", `{"refresh_token":"ok","extra":"nope"}`, 400},
	} {
		req := httptest.NewRequest("POST", sessionCookiePath, strings.NewReader(tc.body))
		req.Header.Set("Authorization", "Bearer token")
		req.Header.Set("Content-Type", tc.contentType)
		resp, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != tc.status {
			t.Errorf("%s %s: got %d, want %d", tc.contentType, tc.body, resp.StatusCode, tc.status)
		}
	}

	now := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	sessions.now = func() time.Time { return now }
	first, err := sessions.put("", authSession{token: "t1", refreshToken: "r1"})
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	second, err := sessions.put("", authSession{token: "t2", refreshToken: "r2"})
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	third, err := sessions.put("", authSession{token: "t3", refreshToken: "r3"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := sessions.get(first); ok {
		t.Fatal("oldest session was not evicted at capacity")
	}
	if _, ok := sessions.get(second); !ok {
		t.Fatal("second session should remain")
	}
	if _, ok := sessions.get(third); !ok {
		t.Fatal("third session should remain")
	}

	concurrent := newSessionStore()
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id, putErr := concurrent.put("", authSession{token: "tok", refreshToken: "ref"})
			if putErr != nil {
				t.Errorf("concurrent put failed: %v", putErr)
				return
			}
			if _, ok := concurrent.get(id); !ok {
				t.Error("concurrent get missed stored session")
			}
			concurrent.delete(id)
		}()
	}
	wg.Wait()
}

func TestSessionTokenSurvivesKeepAliveBufferReuse(t *testing.T) {
	app := fiber.New(fiber.Config{DisableStartupMessage: true, ErrorHandler: respondError})
	sessions := newSessionStore()
	verify := func(c *fiber.Ctx) error {
		c.Set("Cache-Control", "no-store")
		return c.Next()
	}
	registerSessionRoutes(app, verify, sessions)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- app.Listener(ln) }()
	transport := &http.Transport{MaxConnsPerHost: 1, MaxIdleConnsPerHost: 1}
	client := &http.Client{Transport: transport, Timeout: 5 * time.Second}
	defer func() {
		transport.CloseIdleConnections()
		_ = app.Shutdown()
		<-done
	}()

	base := "http://" + ln.Addr().String() + sessionCookiePath
	token := "eyJhbGciOiJSUzI1NiJ9.access-token-must-survive-buffer-reuse.signature"
	saveReq, err := http.NewRequest("POST", base, strings.NewReader(`{"refresh_token":"refresh-keepalive","id_token":"id-keepalive"}`))
	if err != nil {
		t.Fatal(err)
	}
	saveReq.Header.Set("Authorization", "Bearer "+token)
	saveReq.Header.Set("Content-Type", "application/json")
	saveResp, err := client.Do(saveReq)
	if err != nil {
		t.Fatal(err)
	}
	saveResp.Body.Close()
	cookie := findCookie(saveResp, sessionCookieName)
	if saveResp.StatusCode != 204 || cookie == nil {
		t.Fatalf("unexpected keep-alive save response: %d %+v", saveResp.StatusCode, cookie)
	}

	restoreReq, err := http.NewRequest("GET", base, nil)
	if err != nil {
		t.Fatal(err)
	}
	restoreReq.Header.Set("Accept", "application/json")
	restoreReq.Header.Set("Cookie", sessionCookieName+"="+cookie.Value)
	restoreResp, err := client.Do(restoreReq)
	if err != nil {
		t.Fatal(err)
	}
	defer restoreResp.Body.Close()
	var payload map[string]string
	if err := json.NewDecoder(restoreResp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if restoreResp.StatusCode != 200 || payload["token"] != token || payload["refresh_token"] != "refresh-keepalive" || payload["id_token"] != "id-keepalive" {
		t.Fatalf("restored session was corrupted across keep-alive requests: %d %+v", restoreResp.StatusCode, payload)
	}
}

package api

import (
	"crypto/rand"
	"encoding/base64"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"
)

const (
	sessionCookieName = "exams_session"
	sessionCookiePath = "/api/v1/auth/session"
	sessionIdleTTL    = 30 * time.Minute
	maxSessions       = 4096
)

type sessionInput struct {
	RefreshToken string `json:"refresh_token"`
	IDToken      string `json:"id_token"`
}

type authSession struct {
	token        string
	refreshToken string
	idToken      string
	expiresAt    time.Time
}

// shortcut: sessions live in process memory and reset on server restart; move to PostgreSQL or Redis for multi-instance or restart persistence.
type sessionStore struct {
	mu      sync.Mutex
	entries map[string]authSession
	now     func() time.Time
	limit   int
}

func newSessionStore() *sessionStore {
	return &sessionStore{entries: make(map[string]authSession), now: time.Now, limit: maxSessions}
}

func (s *sessionStore) put(previous string, entry authSession) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	id := base64.RawURLEncoding.EncodeToString(raw)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if previous != "" {
		delete(s.entries, previous)
	}
	for key, existing := range s.entries {
		if !now.Before(existing.expiresAt) {
			delete(s.entries, key)
		}
	}
	limit := s.limit
	if limit < 1 {
		limit = maxSessions
	}
	for len(s.entries) >= limit {
		oldestKey, oldestTime := "", time.Time{}
		for key, existing := range s.entries {
			if oldestKey == "" || existing.expiresAt.Before(oldestTime) {
				oldestKey, oldestTime = key, existing.expiresAt
			}
		}
		delete(s.entries, oldestKey)
	}
	// Copy strings so pooled HTTP request buffers cannot overwrite stored session tokens.
	entry.token = strings.Clone(entry.token)
	entry.refreshToken = strings.Clone(entry.refreshToken)
	entry.idToken = strings.Clone(entry.idToken)
	entry.expiresAt = now.Add(sessionIdleTTL)
	s.entries[id] = entry
	return id, nil
}

func (s *sessionStore) get(id string) (authSession, bool) {
	if id == "" {
		return authSession{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[id]
	if !ok {
		return authSession{}, false
	}
	if !s.now().Before(entry.expiresAt) {
		delete(s.entries, id)
		return authSession{}, false
	}
	return entry, true
}

func (s *sessionStore) delete(id string) {
	if id == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.entries, id)
}

func setSessionCookie(c *fiber.Ctx, id string) {
	c.Cookie(&fiber.Cookie{
		Name:     sessionCookieName,
		Value:    id,
		Path:     sessionCookiePath,
		MaxAge:   int(sessionIdleTTL.Seconds()),
		Secure:   true,
		HTTPOnly: true,
		SameSite: "Strict",
	})
}

func clearSessionCookie(c *fiber.Ctx) {
	c.Cookie(&fiber.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     sessionCookiePath,
		MaxAge:   -1,
		Secure:   true,
		HTTPOnly: true,
		SameSite: "Strict",
	})
}

func validSessionToken(value string, required bool) bool {
	if value == "" {
		return !required
	}
	if len(value) > 16384 {
		return false
	}
	for i := 0; i < len(value); i++ {
		if value[i] <= 0x20 || value[i] >= 0x7f {
			return false
		}
	}
	return true
}

func sessionRoutes(app *fiber.App, verify fiber.Handler) {
	registerSessionRoutes(app, verify, newSessionStore())
}

func registerSessionRoutes(app *fiber.App, verify fiber.Handler, sessions *sessionStore) {
	app.Post(sessionCookiePath, verify, func(c *fiber.Ctx) error {
		var input sessionInput
		if err := decodeInput(c, &input, "refresh_token"); err != nil {
			return err
		}
		fields := validationError{}
		if !validSessionToken(input.RefreshToken, true) {
			fields["refresh_token"] = "Enter a valid refresh token."
		}
		if !validSessionToken(input.IDToken, false) {
			fields["id_token"] = "Enter a valid ID token."
		}
		if len(fields) != 0 {
			return fields
		}
		parts := strings.Fields(c.Get("Authorization"))
		if len(parts) != 2 {
			return fiber.NewError(401, "Sign in to access this resource.")
		}
		id, err := sessions.put(c.Cookies(sessionCookieName), authSession{
			token:        parts[1],
			refreshToken: input.RefreshToken,
			idToken:      input.IDToken,
		})
		if err != nil {
			return fiber.NewError(503, "Session storage is temporarily unavailable.")
		}
		setSessionCookie(c, id)
		return c.SendStatus(204)
	})
	app.Get(sessionCookiePath, func(c *fiber.Ctx) error {
		c.Set("Cache-Control", "no-store")
		if err := requireJSON(c); err != nil {
			return err
		}
		id := c.Cookies(sessionCookieName)
		if id == "" {
			return c.SendStatus(204)
		}
		entry, ok := sessions.get(id)
		if !ok {
			clearSessionCookie(c)
			return c.SendStatus(204)
		}
		return c.JSON(fiber.Map{
			"token":         entry.token,
			"refresh_token": entry.refreshToken,
			"id_token":      entry.idToken,
		})
	})
	app.Delete(sessionCookiePath, func(c *fiber.Ctx) error {
		c.Set("Cache-Control", "no-store")
		sessions.delete(c.Cookies(sessionCookieName))
		clearSessionCookie(c)
		return c.SendStatus(204)
	})
}

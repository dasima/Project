package main

import (
	"crypto/pbkdf2"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const passwordIterations = 600000

var usernamePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,39}$`)

func validUsername(value string) bool { return usernamePattern.MatchString(value) }

func hashPassword(password string) string {
	salt := randomID()
	digest, err := pbkdf2.Key(sha256.New, password, []byte(salt), passwordIterations, 32)
	if err != nil {
		panic(err)
	}
	return fmt.Sprintf("%s:%x", salt, digest)
}

func verifyPassword(password, encoded string) bool {
	salt, value, ok := strings.Cut(encoded, ":")
	if !ok {
		return false
	}
	digest, err := pbkdf2.Key(sha256.New, password, []byte(salt), passwordIterations, 32)
	if err != nil {
		return false
	}
	expected, err := hex.DecodeString(value)
	return err == nil && subtle.ConstantTimeCompare(expected, digest) == 1
}

type session struct {
	Account string
	Expiry  time.Time
}

func manages(actor account, target account) bool {
	return actor.Role == adminRole || actor.ID == target.ID ||
		(actor.Role == channelRole && target.Parent == actor.ID)
}

func (s *server) authorize(token string) (account, error) {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	current, found := s.sessions[token]
	user, exists := s.store.data.Accounts[current.Account]
	if !found || time.Now().After(current.Expiry) || !exists || user.Disabled {
		delete(s.sessions, token)
		return account{}, apiError{401, "请重新登录"}
	}
	return user.account, nil
}

// Caller holds the store lock. Recheck mutable account state before a write.
func (s *server) active(actor account) error {
	current, exists := s.store.data.Accounts[actor.ID]
	if !exists || current.Disabled {
		return apiError{401, "该账号已停用"}
	}
	return nil
}

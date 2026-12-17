package control

import (
	"crypto"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
)

func TestOIDCIdentity(t *testing.T) {
	const issuer = "https://issuer.example"
	pub, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	keys := &oidc.StaticKeySet{PublicKeys: []crypto.PublicKey{pub}}
	s := Server{verifier: oidc.NewVerifier(issuer, keys, &oidc.Config{
		ClientID: "chy-console", SupportedSigningAlgs: []string{oidc.EdDSA},
	})}
	fixture := func(aud, tenant string, ttl time.Duration) string {
		payload, err := json.Marshal(object{"iss": issuer, "sub": "member", "aud": aud, "tenant_id": tenant, "exp": time.Now().Add(ttl).Unix()})
		if err != nil {
			t.Fatal(err)
		}
		encode := base64.RawURLEncoding.EncodeToString
		message := encode([]byte(`{"alg":"EdDSA"}`)) + "." + encode(payload)
		return message + "." + encode(ed25519.Sign(private, []byte(message)))
	}
	tenant, sub, err := s.identity(t.Context(), fixture("chy-console", strings.ToUpper(sampleID), time.Minute))
	if err != nil || tenant != sampleID || sub != issuer+"|member" {
		t.Fatalf("unexpected principal %q %q %v", tenant, sub, err)
	}
	for _, tc := range []struct {
		token string
		err   error
	}{
		{fixture("unrelated", sampleID, time.Minute), unauth},
		{fixture("chy-console", sampleID, -time.Minute), unauth},
		{fixture("chy-console", "", time.Minute), denied},
		{fixture("chy-console", "not-a-uuid", time.Minute), denied},
	} {
		_, _, err := s.identity(t.Context(), tc.token)
		if !errors.Is(err, tc.err) {
			t.Errorf("identity error=%v want %v", err, tc.err)
		}
	}
}

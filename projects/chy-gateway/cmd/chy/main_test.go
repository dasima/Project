package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"log"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"chy/gateway/internal/store"
)

const testFinanceURI = "spiffe://test.example/finance/credit-confirmation"

type fixtureCA struct {
	cert *x509.Certificate
	key  ed25519.PrivateKey
}

func newFixtureCA(t *testing.T, name string) fixtureCA {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return fixtureCA{cert, key}
}

func (ca fixtureCA) client(t *testing.T, identity string) tls.Certificate {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	// Even a matching common name must never substitute for the URI SAN.
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: testFinanceURI},
		NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(30 * time.Minute),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	if identity != "" {
		uri, err := url.Parse(identity)
		if err != nil {
			t.Fatal(err)
		}
		leaf.URIs = []*url.URL{uri}
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, ca.cert, pub, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func TestFinanceTLS(t *testing.T) {
	ca := newFixtureCA(t, "test finance CA")
	path := filepath.Join(t.TempDir(), "client-ca.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.cert.Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := financeTLS(path, testFinanceURI)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.MinVersion < tls.VersionTLS12 || cfg.ClientAuth != tls.RequireAndVerifyClientCert {
		t.Fatal("insecure client certificate policy")
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil || len(r.TLS.VerifiedChains) == 0 {
			t.Error("handler reached without client chain verification")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	srv.TLS = cfg
	srv.StartTLS()
	defer srv.Close()
	for _, tc := range []struct {
		name string
		cert tls.Certificate
		ok   bool
	}{
		{"approved URI", ca.client(t, testFinanceURI), true},
		{"another workload", ca.client(t, testFinanceURI+"-other"), false},
		{"no URI SAN", ca.client(t, ""), false},
		{"untrusted issuer", newFixtureCA(t, "other CA").client(t, testFinanceURI), false},
		{"no certificate", tls.Certificate{}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Clone the server's test client to retain its pinned root certificate.
			// Each case performs a fresh TLS handshake, including the untrusted chain.
			transport := srv.Client().Transport.(*http.Transport).Clone()
			defer transport.CloseIdleConnections()
			transport.TLSClientConfig.GetClientCertificate = func(*tls.CertificateRequestInfo) (*tls.Certificate, error) { return &tc.cert, nil }
			client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
			response, err := client.Get(srv.URL)
			if err != nil {
				if tc.ok {
					t.Fatal(err)
				}
				return
			}
			defer response.Body.Close()
			if !tc.ok || response.StatusCode != http.StatusNoContent {
				t.Fatalf("unexpected HTTP response %d", response.StatusCode)
			}
		})
	}
}

func TestFinanceTLSConfiguration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bad-ca.pem")
	if err := os.WriteFile(path, []byte("not a CA"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, identity := range []string{"", "relative", testFinanceURI + "?tenant=other", testFinanceURI + "#extra", "spiffe://user@test.example/service"} {
		if _, err := financeTLS(path, identity); err == nil || !strings.Contains(err.Error(), "CHY_FINANCE_CLIENT_URI") {
			t.Errorf("unexpected URI validation result for %q: %v", identity, err)
		}
	}
	for _, file := range []string{path, path + ".missing"} {
		if _, err := financeTLS(file, testFinanceURI); err == nil || !strings.Contains(err.Error(), "CHY_CLIENT_CA") {
			t.Errorf("invalid CA accepted: %v", err)
		}
	}
}

func TestRunConfiguration(t *testing.T) {
	const (
		dbRequired = "configuration: CHY_DATABASE_URL required"
		badHMAC    = "configuration: invalid CHY_HMAC_KEY"
		devOnly    = "configuration: development mode required for seed"
	)
	// Never use inherited database credentials. Empty or malformed DSNs stop
	// these configuration checks before any external connection is attempted.
	for _, tc := range []struct{ name, role, dev, key, dsn, want string }{
		{"unknown command", "other", "", "", "", "configuration: invalid role"},
		{"invalid dev flag", "worker", "yes", "", "", "configuration: invalid CHY_DEV"},
		{"default production", "seed", "", store.DevHMACKey, "", devOnly},
		{"production seed", "seed", "false", store.DevHMACKey, "", devOnly},
		{"local seed", "seed", "true", store.DevHMACKey, "", dbRequired},
		{"weak local key", "api", "true", "short", "", badHMAC},
		{"production API rejects demo key", "api", "false", store.DevHMACKey, "", badHMAC},
		{"production admin rejects demo key", "admin", "", store.DevHMACKey, "", badHMAC},
		{"development admin", "admin", "true", store.DevHMACKey, "", dbRequired},
		{"valid production key", "api", "false", strings.Repeat("a", 32), "", dbRequired},
		{"migration needs database", "migrate", "", "", "", dbRequired},
		{"catalog needs database", "sync", "", "", "", dbRequired},
		{"worker needs database", "worker", "", "", "", dbRequired},
		{"finance needs database", "finance", "", "", "", dbRequired},
		{"malformed database URI", "worker", "", "", "postgres://%", "configuration: invalid CHY_DATABASE_URL"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CHY_DEV", tc.dev)
			t.Setenv("CHY_HMAC_KEY", tc.key)
			t.Setenv("CHY_DATABASE_URL", tc.dsn)
			err := run(t.Context(), tc.role)
			if err == nil || err.Error() != tc.want {
				t.Fatalf("got %v, expected %s", err, tc.want)
			}
		})
	}
}

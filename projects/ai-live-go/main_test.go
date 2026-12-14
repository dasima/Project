package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestChannelToCustomerPlayback(t *testing.T) {
	t.Setenv("LIVE_DEFAULT_VOICE", "alloy")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/chat/completions":
			if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer fixture-key" {
				t.Errorf("unexpected LLM request")
			}
			w.Write([]byte(`{"choices":[{"message":{"content":"这是一款测试用水杯。"}}]}`))
		case "/audio/speech":
			var input map[string]string
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil ||
				input["voice"] != "alloy" || input["input"] != "这是一款测试用水杯。" {
				t.Errorf("unexpected TTS inputs: %v, %v", input, err)
			}
			w.Write([]byte("ID3audio-fixture"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	const password = "fixture-password-123"
	dir := t.TempDir()
	st, err := openStore(dir, "admin", password)
	if err != nil {
		t.Fatal(err)
	}
	provider := &apiProvider{
		chat:   providerEndpoint{upstream.URL, "fixture-key", "text-test"},
		speech: providerEndpoint{upstream.URL, "fixture-key", "audio-test"},
		client: upstream.Client(),
	}
	app := httptest.NewServer(newServer(st, provider, false, 4, false).routes())
	defer app.Close()
	newClient := func() *http.Client {
		jar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		return &http.Client{Jar: jar, Timeout: 15 * time.Second}
	}
	call := func(client *http.Client, method, path string, input, output any, status int) {
		t.Helper()
		var body io.Reader
		if input != nil {
			payload, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			body = bytes.NewReader(payload)
		}
		req, err := http.NewRequest(method, app.URL+"/api"+path, body)
		if err != nil {
			t.Fatal(err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != status {
			message, _ := io.ReadAll(res.Body)
			t.Fatalf("%s %s returned %d, want %d: %s", method, path, res.StatusCode, status, message)
		}
		if value, raw := output.(*string); raw {
			content, err := io.ReadAll(res.Body)
			if err != nil {
				t.Fatal(err)
			}
			*value = string(content)
		} else if output != nil {
			if err := json.NewDecoder(res.Body).Decode(output); err != nil {
				t.Fatal(err)
			}
		}
	}
	login := func(client *http.Client, username string) {
		call(client, "POST", "/login", map[string]string{"username": username, "password": password}, nil, 200)
	}
	create := func(client *http.Client, username, role string) account {
		var user account
		call(client, "POST", "/accounts", map[string]string{
			"username": username, "name": username, "password": password, "role": role,
		}, &user, 201)
		return user
	}
	admin, channel, client, outsider := newClient(), newClient(), newClient(), newClient()
	login(admin, "admin")
	agency := create(admin, "agency", channelRole)
	create(admin, "outsider", clientRole)
	login(outsider, "outsider")
	call(admin, "POST", "/credits", map[string]any{"to": agency.ID, "amount": 3, "key": "grant-key"}, nil, 201)
	login(channel, "agency")
	customer := create(channel, "customer", clientRole)
	if customer.Parent != agency.ID {
		t.Fatalf("customer parent = %q, want %q", customer.Parent, agency.ID)
	}
	grant := map[string]any{"to": customer.ID, "amount": 2, "key": "transfer-key"}
	call(channel, "POST", "/credits", grant, nil, 201)
	call(channel, "POST", "/credits", grant, nil, 200)
	login(client, "customer")
	var live room
	call(client, "POST", "/rooms", roomInput{Name: "测试间", Product: "水杯", Mode: "speech", Interval: 5}, &live, 201)
	path := "/rooms/" + live.ID
	call(outsider, "GET", path, nil, nil, 404)
	call(client, "POST", path+"/commands", map[string]string{"action": "start"}, nil, 200)
	var view roomView
	for deadline := time.Now().Add(3 * time.Second); ; {
		call(client, "GET", path, nil, &view, 200)
		if len(view.Segments) == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no segment published: %+v", view)
		}
		time.Sleep(15 * time.Millisecond)
	}
	if view.Balance != 1 || !view.Segments[0].Audio {
		t.Fatalf("unexpected balance or segment: %+v", view)
	}
	call(outsider, "GET", path+"/audio/1", nil, nil, 404)
	var audio string
	call(client, "GET", path+"/audio/1", nil, &audio, 200)
	if !strings.HasPrefix(audio, "ID3") {
		t.Fatalf("unexpected audio content: %q", audio)
	}
	call(client, "POST", path+"/commands", map[string]string{"action": "pause"}, nil, 200)
	call(client, "GET", path, nil, &view, 200)
	if view.Status != "paused" {
		t.Fatalf("room status = %q", view.Status)
	}
	call(client, "POST", path+"/commands", map[string]string{"action": "stop"}, nil, 200)
	var stats map[string]int
	call(admin, "GET", "/stats", nil, &stats, 200)
	if stats["creditsUsed"] != 1 || stats["liveRooms"] != 0 || stats["segments"] != 1 || stats["sessions"] != 1 {
		t.Fatalf("invalid stats: %v", stats)
	}
	persisted, err := openStore(dir, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if persisted.data.Accounts[agency.ID].Balance != 1 || persisted.data.Accounts[customer.ID].Balance != 1 ||
		len(persisted.data.Ledger) != 3 || persisted.data.Rooms[live.ID].Status != "stopped" {
		t.Fatal("invalid persisted balances, ledger or room state")
	}
}

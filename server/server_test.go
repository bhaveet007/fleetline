package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"fleetline/fleet"
)

func setup(t *testing.T, dir string) (*backend, *httptest.Server) {
	t.Helper()
	raw, err := os.ReadFile("../shared/city.json")
	if err != nil {
		t.Fatal(err)
	}
	c, err := fleet.ParseCity(raw)
	if err != nil {
		t.Fatal(err)
	}
	var st *store
	if dir != "" {
		if st, err = openStore(dir); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { st.close() })
	}
	b, err := newBackend(c, st, []byte("test-secret-test-secret-test-sec"))
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(b.routes(raw, t.TempDir()))
	t.Cleanup(s.Close)
	return b, s
}

func call(t *testing.T, s *httptest.Server, method, path, token string, body any) (int, map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(body)
	r, _ := http.NewRequest(method, s.URL+path, bytes.NewReader(raw))
	r.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func login(t *testing.T, s *httptest.Server, role string) string {
	_, out := call(t, s, "POST", "/api/session", "", map[string]string{"role": role})
	return out["token"].(string)
}

func cmd(id string, c fleet.Command) any { return map[string]any{"id": id, "cmd": c} }

func TestRolesOverHTTP(t *testing.T) {
	b, s := setup(t, "")
	b.speed = 0 // commands run at once
	desk, ops, cust := login(t, s, "dispatcher"), login(t, s, "ops"), login(t, s, "customer")
	for _, x := range []struct {
		name, token string
		cmd         fleet.Command
		want        int
	}{
		{"desk rain", desk, fleet.Command{Type: "rain.set", Zone: 1, On: true}, 200},
		{"ops order", ops, fleet.Command{Type: "order.place", X: 40000, Y: 30000}, 403},
		{"customer closes road", cust, fleet.Command{Type: "road.set", Edge: 3}, 403},
		{"desk stops worker", desk, fleet.Command{Type: "worker.set", Worker: 1}, 403},
		{"ops stops worker", ops, fleet.Command{Type: "worker.set", Worker: 1}, 200},
		{"off map", desk, fleet.Command{Type: "order.place", X: -5}, 409},
	} {
		if got, body := call(t, s, "POST", "/api/commands", x.token, cmd(x.name, x.cmd)); got != x.want {
			t.Errorf("%s: %d %v, want %d", x.name, got, body, x.want)
		}
	}
	for path, want := range map[string]int{"/api/metrics": 403, "/api/orders/1001": 403, "/api/replay/index": 403} {
		if got, _ := call(t, s, "GET", path, cust, nil); got != want {
			t.Errorf("customer %s: %d, want %d", path, got, want)
		}
	}
	if got, _ := call(t, s, "GET", "/api/metrics", desk[:len(desk)-1]+"0", nil); got != 401 && !strings.HasSuffix(desk, "0") {
		t.Errorf("forged token accepted: %d", got)
	}
	_, placed := call(t, s, "POST", "/api/commands", cust, cmd("mine", fleet.Command{Type: "order.place", X: 52000, Y: 40000}))
	if got, tr := call(t, s, "GET", "/api/track/"+placed["code"].(string), "", nil); got != 200 || tr["id"] != placed["order"] {
		t.Errorf("tracking link: %d %v", got, tr)
	}
	if got, _ := call(t, s, "GET", "/api/track/"+strconv.Itoa(int(placed["order"].(float64)))+"-0000000000", "", nil); got != 404 {
		t.Errorf("guessed tracking code: %d", got)
	}
}

func TestRateLimit(t *testing.T) {
	b, s := setup(t, "")
	b.speed = 0
	desk, limited := login(t, s, "dispatcher"), 0
	for i := range 80 {
		if got, _ := call(t, s, "POST", "/api/commands", desk, cmd("r"+strconv.Itoa(i), fleet.Command{Type: "order.release"})); got == 429 {
			limited++
		}
	}
	if limited == 0 {
		t.Fatal("80 commands in a row were all accepted")
	}
}

// A client that drops its connection resumes with only what it missed and ends up equal to the server.
func TestStreamResume(t *testing.T) {
	b, s := setup(t, "")
	b.speed = 0
	token := login(t, s, "ops")
	var view fleet.LiveView
	epoch := ""
	listen := func(until int) (mode string, frames int) {
		r, _ := http.NewRequest("GET", s.URL+"/api/stream?since="+strconv.Itoa(view.V)+"&epoch="+epoch, nil)
		r.Header.Set("Authorization", "Bearer "+token)
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		sc := bufio.NewScanner(res.Body)
		sc.Buffer(nil, 8<<20)
		for sc.Scan() {
			line, ok := strings.CutPrefix(sc.Text(), "data: ")
			if !ok {
				continue
			}
			var f struct {
				Type, Epoch, Mode string
				Snapshot          *fleet.Snapshot
				Deltas            []*fleet.Delta
				D                 *fleet.Delta
			}
			if err := json.Unmarshal([]byte(line), &f); err != nil {
				t.Fatal(err)
			}
			if f.Type == "hello" {
				epoch, mode, frames = f.Epoch, f.Mode, len(f.Deltas)
				if f.Snapshot != nil {
					view.Load(*f.Snapshot)
				}
			}
			for _, d := range append(f.Deltas, f.D) {
				if d != nil && !view.Apply(d) {
					t.Fatalf("gap or mismatch at %d", d.V)
				}
			}
			if view.V >= until {
				return
			}
		}
		return
	}
	run := func(n int) {
		for range n {
			b.mu.Lock()
			b.advance()
			b.mu.Unlock()
		}
	}
	same := func() {
		t.Helper()
		if view.Digest() != b.feed.Live.Digest() {
			t.Fatal("client and server differ")
		}
	}
	if mode, _ := listen(b.feed.Live.V); mode != "snapshot" {
		t.Fatalf("first connection: %s", mode)
	}
	same()
	run(120)
	if mode, n := listen(b.feed.Live.V); mode != "resume" || n != 120 {
		t.Fatalf("short gap: %s with %d deltas", mode, n)
	}
	same()
	run(500)
	if mode, _ := listen(b.feed.Live.V); mode != "snapshot" {
		t.Fatalf("long gap: %s", mode)
	}
	same()
}

func TestSlowClientIsDropped(t *testing.T) {
	b, _ := setup(t, "")
	s := b.subscribe(fleet.Session{Role: "ops", Sub: "o1"}, 0, "")
	done := make(chan struct{})
	go func() {
		for range 200 {
			b.mu.Lock()
			b.advance()
			b.mu.Unlock()
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("a slow client blocked the engine")
	}
	if b.streams[s] {
		t.Fatal("slow client still attached")
	}
}

// Kill the process (no clean shutdown) after acknowledged commands: they must all come back.
func TestCrashRecovery(t *testing.T) {
	dir := t.TempDir()
	b, _ := setup(t, dir)
	desk := fleet.Session{Role: "dispatcher", Sub: "d1"}
	b.speed = 0
	for i := range 20 {
		b.mu.Lock()
		for range 7 {
			b.advance()
		}
		b.mu.Unlock()
		if i == 10 {
			b.persist()
		}
		if r := b.command(desk, "c"+strconv.Itoa(i), fleet.Command{Type: "road.set", Edge: 50 * i}); !r.OK {
			t.Fatal(r)
		}
	}
	want := b.feed.Live.Digest()
	b.store.journal.WriteString(`{"tick":99999,"cmds":[{"id":"torn`) // a write cut off by the crash
	again, _ := setup(t, dir)
	if again.engine.S.Tick != b.engine.S.Tick || again.feed.Live.Digest() != want || len(again.engine.S.Closed) != 20 {
		t.Fatalf("recovered second %d with %d closures; want %d with 20", again.engine.S.Tick, len(again.engine.S.Closed), b.engine.S.Tick)
	}
	// The torn line must not swallow what is written after it.
	again.speed = 0
	again.command(desk, "after", fleet.Command{Type: "road.set", Edge: 4000})
	if third, _ := setup(t, dir); len(third.engine.S.Closed) != 21 {
		t.Fatalf("a command after recovery was lost: %d closures", len(third.engine.S.Closed))
	}
}

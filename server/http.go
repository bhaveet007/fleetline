package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"fleetline/fleet"
)

type apiError struct {
	status        int
	code, message string
}

func (b *backend) routes(cityRaw []byte, web string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintln(w, "ok") })
	mux.HandleFunc("GET /api/city", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write(cityRaw)
	})
	mux.HandleFunc("POST /api/session", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Role string }
		if !read(w, r, &in) {
			return
		}
		if !validRole(in.Role) {
			fail(w, apiError{400, "invalid", "Choose a role."})
			return
		}
		t, err := b.newToken(in.Role)
		if err != nil {
			fail(w, apiError{500, "unavailable", "Couldn't start a session. Try again."})
			return
		}
		reply(w, map[string]string{"token": t, "role": in.Role})
	})
	// Anonymous dots for the sign-in screen: no names, orders or ids.
	mux.HandleFunc("GET /api/preview", func(w http.ResponseWriter, _ *http.Request) {
		b.mu.Lock()
		out := make([]int, 0, 2*len(b.engine.S.Couriers))
		for _, c := range b.engine.S.Couriers {
			out = append(out, c.X, c.Y)
		}
		b.mu.Unlock()
		reply(w, out)
	})
	mux.HandleFunc("GET /api/track/{code}", func(w http.ResponseWriter, r *http.Request) {
		code := r.PathValue("code") // the code itself is the permission
		id, _ := strconv.Atoi(strings.SplitN(code, "-", 2)[0])
		b.mu.Lock()
		o := b.engine.Order(id)
		if o == nil || code != b.code(id) {
			b.mu.Unlock()
			fail(w, apiError{404, "not_found", "That tracking link has expired."})
			return
		}
		t := b.track(o)
		b.mu.Unlock()
		reply(w, t)
	})
	mux.HandleFunc("GET /api/stream", b.auth(true, b.serveStream))
	mux.HandleFunc("POST /api/commands", b.auth(true, func(w http.ResponseWriter, r *http.Request, by fleet.Session) {
		var in struct {
			ID  string
			Cmd fleet.Command
		}
		if !read(w, r, &in) {
			return
		}
		if in.ID == "" || len(in.ID) > 64 || in.Cmd.Type == "" {
			fail(w, apiError{400, "invalid", "That request wasn't complete."})
			return
		}
		if !b.allow(by.Sub) {
			fail(w, apiError{429, "slow_down", "Too many changes at once. Wait a moment."})
			return
		}
		res := b.command(by, in.ID, in.Cmd)
		switch {
		case res.Code == "forbidden":
			fail(w, apiError{403, res.Code, res.Message})
		case !res.OK:
			fail(w, apiError{409, res.Code, res.Message})
		default:
			out := map[string]any{"ok": true, "affected": res.Affected}
			if res.Order != 0 {
				out["order"], out["code"] = res.Order, b.code(res.Order)
			}
			reply(w, out)
		}
	}))
	mux.HandleFunc("POST /api/speed", b.auth(false, func(w http.ResponseWriter, r *http.Request, _ fleet.Session) {
		var in struct{ Speed int }
		if !read(w, r, &in) {
			return
		}
		if in.Speed != 0 && in.Speed != 1 && in.Speed != 4 && in.Speed != 8 && in.Speed != 16 {
			fail(w, apiError{400, "invalid", "That speed isn't available."})
			return
		}
		b.mu.Lock()
		b.speed = in.Speed
		b.publish(func(s *stream) any { return map[string]any{"type": "speed", "speed": in.Speed} })
		b.mu.Unlock()
		reply(w, in)
	}))
	locked := func(f func(r *http.Request) (any, *apiError)) http.HandlerFunc {
		return b.auth(false, func(w http.ResponseWriter, r *http.Request, _ fleet.Session) {
			b.mu.Lock()
			v, bad := f(r)
			var raw []byte
			if bad == nil {
				raw, _ = json.Marshal(v)
			}
			b.mu.Unlock()
			if bad != nil {
				fail(w, *bad)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Write(raw)
		})
	}
	order := func(r *http.Request) (*fleet.Order, *apiError) {
		id, _ := strconv.Atoi(r.PathValue("id"))
		if o := b.engine.Order(id); o != nil {
			return o, nil
		}
		return nil, &apiError{404, "not_found", "That order is no longer on file."}
	}
	mux.HandleFunc("GET /api/orders/{id}", locked(func(r *http.Request) (any, *apiError) {
		o, bad := order(r)
		if bad != nil {
			return nil, bad
		}
		return map[string]any{"order": o.View(), "code": b.code(o.ID), "decisions": b.engine.DecisionsFor(o.ID), "trail": b.engine.TrailOf(o.ID), "done": o.Done}, nil
	}))
	mux.HandleFunc("GET /api/orders/{id}/candidates", locked(func(r *http.Request) (any, *apiError) {
		o, bad := order(r)
		if bad != nil {
			return nil, bad
		}
		return b.engine.Candidates(o, 8), nil
	}))
	mux.HandleFunc("GET /api/couriers/{id}", locked(func(r *http.Request) (any, *apiError) {
		id, _ := strconv.Atoi(r.PathValue("id"))
		c := b.engine.Courier(id)
		if c == nil {
			return nil, &apiError{404, "not_found", "That rider doesn't exist."}
		}
		p := []int{}
		if !c.Lost {
			p = b.engine.PathOf(id)
		}
		return map[string]any{"id": id, "name": b.city.Couriers[id-1], "seen": c.Seen, "lost": c.Lost, "stage": c.Stage, "carry": c.Carry, "next": c.Next, "etaAt": c.EtaAt, "path": p}, nil
	}))
	mux.HandleFunc("GET /api/replay/index", locked(func(*http.Request) (any, *apiError) { return b.feed.Index(), nil }))
	mux.HandleFunc("GET /api/replay", locked(func(r *http.Request) (any, *apiError) {
		from, _ := strconv.Atoi(r.URL.Query().Get("from"))
		n, _ := strconv.Atoi(r.URL.Query().Get("count"))
		if n <= 0 {
			n = 120
		}
		return b.feed.Replay(from, min(n, 240)), nil
	}))
	mux.HandleFunc("GET /api/metrics", locked(func(*http.Request) (any, *apiError) { return b.metrics(), nil }))
	mux.HandleFunc("/api/", func(w http.ResponseWriter, _ *http.Request) { fail(w, apiError{404, "not_found", "Nothing here."}) })
	mux.Handle("/", static(web))
	return headers(mux)
}

// auth resolves the session. Endpoints that show the whole fleet are closed to customers.
func (b *backend) auth(customers bool, next func(http.ResponseWriter, *http.Request, fleet.Session)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		by, ok := b.session(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if !ok {
			fail(w, apiError{401, "signed_out", "Sign in again."})
			return
		}
		if by.Role == "customer" && !customers {
			fail(w, apiError{403, "forbidden", "Your role can't see that."})
			return
		}
		next(w, r, by)
	}
}

func (b *backend) serveStream(w http.ResponseWriter, r *http.Request, by fleet.Session) {
	since, _ := strconv.Atoi(r.URL.Query().Get("since"))
	s := b.subscribe(by, since, r.URL.Query().Get("epoch"))
	defer b.unsubscribe(s)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	rc := http.NewResponseController(w)
	beat := time.NewTicker(15 * time.Second)
	defer beat.Stop()
	for {
		var err error
		rc.SetWriteDeadline(time.Now().Add(20 * time.Second))
		select {
		case <-r.Context().Done():
			return
		case raw, open := <-s.out:
			if !open {
				return // too slow; the client reconnects and resumes
			}
			_, err = fmt.Fprintf(w, "data: %s\n\n", raw)
		case <-beat.C:
			_, err = fmt.Fprint(w, ": still here\n\n")
		}
		if err != nil || rc.Flush() != nil {
			return
		}
	}
}

func read(w http.ResponseWriter, r *http.Request, v any) bool {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(v); err != nil {
		fail(w, apiError{400, "invalid", "That request couldn't be read."})
		return false
	}
	return true
}

func reply(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, e apiError) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(e.status)
	json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": e.code, "message": e.message}})
}

func headers(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}

// static serves the built app. index.html is marked so the page talks to this server instead of starting its in-browser backend.
func static(dir string) http.Handler {
	files := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := path.Clean(r.URL.Path)
		if st, err := os.Stat(filepath.Join(dir, filepath.FromSlash(p))); err == nil && !st.IsDir() && p != "/index.html" {
			if strings.HasPrefix(p, "/assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			files.ServeHTTP(w, r)
			return
		}
		raw, err := os.ReadFile(filepath.Join(dir, "index.html"))
		if err != nil {
			http.Error(w, "The web app isn't built yet. Run: npm run build", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write([]byte(strings.Replace(string(raw), `name="fleetline-backend" content="worker"`, `name="fleetline-backend" content="http"`, 1)))
	})
}

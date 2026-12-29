// Command fleetline serves the dispatch engine over HTTP and server-sent events.
package main

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"time"

	"fleetline/fleet"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:8087", "address to listen on")
	web := flag.String("web", "../web/dist", "built web app")
	cityFile := flag.String("city", "../shared/city.json", "city map")
	data := flag.String("data", "data", "folder for the saved city; empty keeps it in memory only")
	flag.Parse()
	if err := serve(*addr, *web, *cityFile, *data); err != nil {
		slog.Error("stopped", "err", err)
		os.Exit(1)
	}
}

func serve(addr, web, cityFile, data string) error {
	raw, err := os.ReadFile(cityFile)
	if err != nil {
		return err
	}
	city, err := fleet.ParseCity(raw)
	if err != nil {
		return err
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return err
	}
	var st *store
	if data != "" {
		if st, err = openStore(data); err != nil {
			return err
		}
		defer st.close()
		if secret, err = keep(filepath.Join(data, "secret"), secret); err != nil {
			return err
		}
	}
	b, err := newBackend(city, st, secret)
	if err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	go b.run(ctx.Done())
	srv := &http.Server{Addr: addr, Handler: b.routes(raw, web), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: time.Minute}
	go func() {
		<-ctx.Done()
		end, done := context.WithTimeout(context.Background(), 3*time.Second)
		defer done()
		if srv.Shutdown(end) != nil {
			srv.Close() // open streams don't end by themselves
		}
	}()
	slog.Info("listening", "url", "http://"+addr)
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	b.persist()
	return nil
}

// keep returns the secret saved in file, saving fresh the first time, so sessions survive a restart.
func keep(file string, fresh []byte) ([]byte, error) {
	old, err := os.ReadFile(file)
	if err == nil && len(old) >= 32 {
		return old, nil
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	return fresh, os.WriteFile(file, fresh, 0o600)
}

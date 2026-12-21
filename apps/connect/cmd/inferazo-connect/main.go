// Command inferazo-connect: run it on your own computer and your bots' computer browses through your internet
// connection, so websites see your own address (the one your logins were made from) instead of a datacenter's.
//
//	inferazo-connect pair <code>   the command Settings → Permissions → Network → Connect this computer shows
//	inferazo-connect               connect and keep connected (Ctrl-C to stop)
//	inferazo-connect status        what is saved here
//	inferazo-connect forget        remove this computer's saved token (also remove it in Settings)
//
// Options: --name "My laptop" (pair), --no-local (never open your allowed local addresses from here), --verbose
// (print each host opened), --events (one JSON line per event on stdout, messages on stderr). Nothing listens on
// this computer: it only connects out. All the work is in package connect, which a desktop app can embed.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/inferazo/inferazo/apps/connect/connect"
)

func flag(args []string, name string) (string, bool) {
	for i, a := range args {
		if a == name {
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "--") {
				return args[i+1], true
			}
			return "", true
		}
	}
	return "", false
}

func has(args []string, name string) bool {
	_, ok := flag(args, name)
	return ok
}

func main() {
	if err := cli(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err.Error())
		if errors.Is(err, connect.ErrTokenInvalid) || errors.Is(err, connect.ErrRemoved) {
			os.Exit(2)
		}
		os.Exit(1)
	}
}

func cli(argv []string) error {
	cmd := "run"
	rest := argv
	if len(argv) > 0 {
		cmd, rest = argv[0], argv[1:]
	}
	switch {
	case cmd == "pair":
		return pair(rest)
	case cmd == "run":
		return run(rest)
	case strings.HasPrefix(cmd, "--") && cmd != "--version" && cmd != "--help":
		return run(argv)
	case cmd == "status":
		if c := connect.LoadConfig(); c != nil {
			fmt.Printf("Paired as %q with %s (device %s).\n", c.Name, c.App, c.Device)
		} else {
			fmt.Println("Not paired.")
		}
		fmt.Printf("Saved in %s\n", connect.ConfigPath())
		return nil
	case cmd == "forget":
		if err := connect.ForgetConfig(); err != nil {
			return err
		}
		fmt.Println("Forgotten here. Also remove the device in Settings → Permissions → Network.")
		return nil
	case cmd == "version" || cmd == "--version":
		fmt.Println(connect.Version)
		return nil
	}
	fmt.Println("Usage: inferazo-connect [pair <code> | run | status | forget | version] [--name N] [--no-local] [--verbose] [--events]")
	return nil
}

func pair(args []string) error {
	code := ""
	for _, a := range args {
		if strings.HasPrefix(a, "izp1.") {
			code = a
		}
	}
	if code == "" {
		return errors.New("Usage: inferazo-connect pair <code from Settings → Permissions → Network>")
	}
	name, _ := flag(args, "--name")
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	c, err := connect.Pair(ctx, code, name)
	if err != nil {
		return err
	}
	if err := connect.SaveConfig(c); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "Paired as %q with %s. Starting…\n", c.Name, strings.TrimPrefix(strings.TrimPrefix(c.App, "https://"), "http://"))
	return run(args)
}

func run(args []string) error {
	c := connect.LoadConfig()
	if c == nil {
		return errors.New("This computer is not paired yet: run the command from Settings → Permissions → Network.")
	}
	verbose, events := has(args, "--verbose"), has(args, "--events")
	say := func(f string, a ...any) {
		if events {
			fmt.Fprintf(os.Stderr, f+"\n", a...)
		} else {
			fmt.Printf(f+"\n", a...)
		}
	}
	enc := json.NewEncoder(os.Stdout)
	routed := 0
	r := &connect.Runner{
		Config:  *c,
		NoLocal: has(args, "--no-local"),
		Hooks:   testHooks(),
		OnEvent: func(e connect.Event) {
			if events {
				_ = enc.Encode(e)
			}
			switch e.Kind {
			case "online":
				say("Online now: bots' browsing goes out through this computer (%s).", c.Name)
			case "opened":
				routed = e.Routed
				if verbose {
					say("opened %s:%d", e.Host, e.Port)
				} else if routed%25 == 0 {
					say("%d connections routed this session", routed)
				}
			case "refused":
				say("refused %s:%d (%s)", e.Host, e.Port, e.Reason)
			case "unreachable":
				fmt.Fprintf(os.Stderr, "Cannot reach %s: %s. Retrying…\n", e.Host, e.Why)
			case "closed":
				if e.Why == "ticket" {
					fmt.Fprintln(os.Stderr, "The server refused this computer's ticket.")
				}
				if e.Why != "removed" && e.Why != "stopped" {
					w := ""
					if e.Why != "" {
						w = " (" + e.Why + ")"
					}
					say("Disconnected%s. %d connections routed. Reconnecting…", w, routed)
				}
			}
		},
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return r.Run(ctx)
}

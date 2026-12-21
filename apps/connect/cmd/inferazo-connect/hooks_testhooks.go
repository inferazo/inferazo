//go:build testhooks

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strconv"

	"github.com/inferazo/inferazo/apps/connect/connect"
)

// testHooks, only in a binary built with -tags testhooks (packages/desk/test/connect-client.test.ts builds one):
// INFERAZO_CONNECT_TEST_HOOKS = {"resolve": {"host": ["ip", ...]}, "dial": {"ip": "127.0.0.1:port", "*": "..."}}
// so the end-to-end test can stand in a "website" and a "NAS" on this machine. Release builds never read it.
func testHooks() *connect.Hooks {
	raw := os.Getenv("INFERAZO_CONNECT_TEST_HOOKS")
	if raw == "" {
		return nil
	}
	var h struct {
		Resolve map[string][]string `json:"resolve"`
		Dial    map[string]string   `json:"dial"`
	}
	if err := json.Unmarshal([]byte(raw), &h); err != nil {
		fmt.Fprintln(os.Stderr, "bad INFERAZO_CONNECT_TEST_HOOKS:", err)
		os.Exit(1)
	}
	return &connect.Hooks{
		Resolve: func(_ context.Context, host string) ([]string, error) {
			if a, ok := h.Resolve[host]; ok {
				return a, nil
			}
			if a, ok := h.Resolve["*"]; ok {
				return a, nil
			}
			return nil, fmt.Errorf("no such host")
		},
		Dial: func(addr string, port int) string {
			if to, ok := h.Dial[addr]; ok {
				return to
			}
			if to, ok := h.Dial["*"]; ok {
				return to
			}
			return net.JoinHostPort(addr, strconv.Itoa(port))
		},
	}
}

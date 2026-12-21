//go:build !testhooks

package main

import "github.com/inferazo/inferazo/apps/connect/connect"

// testHooks: none in a normal build (see hooks_testhooks.go, built only with -tags testhooks).
func testHooks() *connect.Hooks { return nil }

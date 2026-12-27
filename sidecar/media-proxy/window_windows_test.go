//go:build windows

package main

import "testing"

func TestRepeatedWindowSearch(t *testing.T) {
	// More attempts than the Windows Go runtime's callback table can hold.
	for i := 0; i < 2500; i++ {
		if hwnd := findProcessWindow(^uint32(0)); hwnd != 0 {
			t.Fatalf("unexpected window %d for nonexistent process", hwnd)
		}
	}
}

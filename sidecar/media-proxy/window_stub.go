//go:build !windows

package main

func displayColors() map[string][8]uint16 { return map[string][8]uint16{} }

func syncOverlayWindow(_ uintptr, _ uint32, _ uintptr, _, _, _, _ int32, _ bool) (uintptr, bool) {
	return 0, false
}

//go:build windows

package main

import (
	"testing"
	"unsafe"
)

func TestDisplayLayout(t *testing.T) {
	if unsafe.Sizeof(displayPath{}) != 72 || unsafe.Offsetof(displayPath{}.Target) != 20 || unsafe.Sizeof(displayHeader{}) != 20 {
		t.Fatal("DISPLAYCONFIG ABI mismatch")
	}
}

func TestEDIDColor(t *testing.T) {
	block := make([]byte, 128)
	copy(block, []byte{0, 255, 255, 255, 255, 255, 255, 0})
	block[18], block[20], block[23] = 1, 128, 120
	copy(block[25:], []byte{0x65, 0x85, 174, 81, 56, 185, 36, 10, 80, 84})
	checksum := func(b []byte) {
		b[127] = 0
		for _, v := range b[:127] {
			b[127] -= v
		}
	}
	checksum(block)
	want := [8]uint16{697, 326, 225, 741, 146, 40, 321, 337}
	if xy, ok := edidColor(block); !ok || xy != want {
		t.Fatalf("got %v, ok %t", xy, ok)
	}
	if _, ok := edidColor(block[:127]); ok {
		t.Fatal("accepted truncated EDID")
	}
	for i, invalid := range map[int]byte{0: 1, 18: 2, 20: 0, 23: 255, 24: 4} {
		b := append([]byte(nil), block...)
		b[i] = invalid
		checksum(b)
		if _, ok := edidColor(b); ok {
			t.Errorf("accepted invalid byte %d", i)
		}
	}
	block[35]++
	if _, ok := edidColor(block); ok {
		t.Fatal("accepted bad checksum")
	}
}

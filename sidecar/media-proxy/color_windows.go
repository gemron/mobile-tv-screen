//go:build windows

package main

import (
	"bytes"
	"strings"
	"syscall"
	"unsafe"
)

var (
	displayBufferSizes = user32.NewProc("GetDisplayConfigBufferSizes")
	queryDisplayConfig = user32.NewProc("QueryDisplayConfig")
	displayDeviceInfo  = user32.NewProc("DisplayConfigGetDeviceInfo")
)

// DISPLAYCONFIG structures use 4-byte alignment for the two halves of a LUID.
type displayID struct {
	Adapter [2]uint32
	ID      uint32
}

type displayPath struct {
	Source                  displayID
	SourceMode, SourceFlags uint32
	Target                  displayID
	TargetInfo              [9]uint32 // mode, technology, rotation, scaling, rate, scan, availability, flags
	Flags                   uint32
}

type displayHeader struct {
	Kind, Size uint32
	Device     displayID
}

func unmanagedSDR(target displayID) bool {
	// Windows 11 24H2 distinguishes advanced SDR (WCG) from HDR.
	var info struct {
		displayHeader
		Flags, Encoding, Bits, Mode uint32
	}
	info.displayHeader = displayHeader{15, uint32(unsafe.Sizeof(info)), target}
	result, _, _ := displayDeviceInfo.Call(uintptr(unsafe.Pointer(&info)))
	if result == 0 {
		return info.Mode == 0 && info.Flags&2 == 0
	}
	// Older versions expose just the advancedColorEnabled bit.
	info.displayHeader = displayHeader{9, uint32(unsafe.Offsetof(info.Mode)), target}
	result, _, _ = displayDeviceInfo.Call(uintptr(unsafe.Pointer(&info)))
	return result == 0 && info.Flags&2 == 0
}

// Resolve the active device instance, not just its model or the monitor order.
// Only the RGB and white xy coordinates leave this process, never serial numbers.
func monitorColor(target displayID) ([8]uint16, bool) {
	var name struct {
		displayHeader
		Flags, Technology, ManufacturerProduct, Connector uint32
		Friendly                                          [64]uint16
		Path                                              [128]uint16
	}
	name.displayHeader = displayHeader{2, uint32(unsafe.Sizeof(name)), target}
	result, _, _ := displayDeviceInfo.Call(uintptr(unsafe.Pointer(&name)))
	if result != 0 || !unmanagedSDR(target) {
		return [8]uint16{}, false
	}
	parts := strings.Split(syscall.UTF16ToString(name.Path[:]), "#")
	if len(parts) != 4 || !strings.EqualFold(parts[0], "\\\\?\\DISPLAY") || strings.ContainsAny(parts[1]+parts[2], "\\/") {
		return [8]uint16{}, false
	}
	path, err := syscall.UTF16PtrFromString("SYSTEM\\CurrentControlSet\\Enum\\DISPLAY\\" + parts[1] + "\\" + parts[2] + "\\Device Parameters")
	var key syscall.Handle
	if err != nil || syscall.RegOpenKeyEx(syscall.HKEY_LOCAL_MACHINE, path, 0, syscall.KEY_QUERY_VALUE, &key) != nil {
		return [8]uint16{}, false
	}
	defer syscall.RegCloseKey(key)
	value, _ := syscall.UTF16PtrFromString("EDID")
	var data [4096]byte
	var kind uint32
	size := uint32(len(data))
	if syscall.RegQueryValueEx(key, value, nil, &kind, &data[0], &size) != nil || kind != syscall.REG_BINARY || size < 128 {
		return [8]uint16{}, false
	}
	return edidColor(data[:128])
}

func edidColor(block []byte) ([8]uint16, bool) {
	var xy [8]uint16
	// This transform assumes a digital, gamma 2.2 SDR panel. Do not guess for
	// unspecified curves, explicitly sRGB displays, or corrupt EDID base blocks.
	if len(block) != 128 || !bytes.Equal(block[:8], []byte{0, 255, 255, 255, 255, 255, 255, 0}) ||
		block[18] != 1 || block[20]&0x80 == 0 || block[23] != 120 || block[24]&4 != 0 {
		return xy, false
	}
	var checksum byte
	for _, b := range block {
		checksum += b
	}
	if checksum != 0 {
		return xy, false
	}
	for i := range xy {
		low := (block[25+i/4] >> (6 - 2*(i%4))) & 3
		xy[i] = uint16(block[27+i])<<2 | uint16(low)
	}
	return xy, true
}

func displayColors() map[string][8]uint16 {
	colors := make(map[string][8]uint16)
	const onlyActive = 2
	var n, m uint32
	for retry := 0; retry < 3; retry++ {
		rc, _, _ := displayBufferSizes.Call(onlyActive, uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&m)))
		if rc != 0 || n == 0 || m == 0 {
			return colors
		}
		paths := make([]displayPath, n)
		modes := make([][8]uint64, m) // DISPLAYCONFIG_MODE_INFO
		rc, _, _ = queryDisplayConfig.Call(onlyActive, uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&paths[0])),
			uintptr(unsafe.Pointer(&m)), uintptr(unsafe.Pointer(&modes[0])), 0)
		if rc == uintptr(syscall.ERROR_INSUFFICIENT_BUFFER) {
			continue
		}
		if rc != 0 {
			return colors
		}
		// Mirrored displays share a source. One transform cannot serve both panels.
		count := make(map[displayID]int)
		for _, p := range paths[:n] {
			count[p.Source]++
		}
		for _, p := range paths[:n] {
			if count[p.Source] != 1 {
				continue
			}
			var source struct {
				displayHeader
				Name [32]uint16
			}
			source.displayHeader = displayHeader{1, uint32(unsafe.Sizeof(source)), p.Source}
			rc, _, _ := displayDeviceInfo.Call(uintptr(unsafe.Pointer(&source)))
			if rc != 0 {
				continue
			}
			if xy, ok := monitorColor(p.Target); ok {
				colors[syscall.UTF16ToString(source.Name[:])] = xy
			}
		}
		break
	}
	return colors
}
